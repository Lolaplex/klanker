"""Real-entrypoint integration tests for plugin-board-live presence reporting.

Exercises ``abi_http.kernel_for_host`` -> ``turn.submit`` -> ``BoardPresenceBridge``
-> ``board.board_call`` (real ``LPB_TOKEN`` mediation + revocation) ->
real Streamable-HTTP ``POST /mcp`` -> board ``GET /views?view=live`` JSON,
verifying:
- claim (working) -> activity pulse (deduped) -> disclose (idle) roundtrip,
- stalled turn stops pulsing and flips to ``wedged`` server-side by TTL with
  zero agent posts and zero ``wedged``/``dark`` payloads ever emitted,
- honest absence when ``BOARD_URL`` is unconfigured.
"""
from __future__ import annotations

import http.server
import json
import socketserver
import threading
import time
import urllib.request
from types import SimpleNamespace
from typing import Any

import pytest
from agents_keys.store import load as load_key, mint
from agents_relay.devicekeys import DEVICE_KEY_SLUG
from agents_workspace import Host

from klanker.abi_http import kernel_for_host, reset_kernel_cache

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _MockBoard:
    """Minimal Streamable-HTTP MCP + /views?view=live server matching the
    board presence contract (422 on wedged/dark, TTL-derived wedged state)."""

    def __init__(self, *, expected_token: str, wedged_after_s: float = 120.0) -> None:
        self.expected_token = expected_token
        self.wedged_after_s = float(wedged_after_s)
        self.now = 1_700_000_000.0
        self.lock = threading.Lock()
        self.events: list[dict[str, Any]] = []
        self.rows: dict[tuple[str, str], dict[str, Any]] = {}
        self.auth_headers: list[str] = []
        self._srv: _ThreadingHTTPServer | None = None
        self.port: int = 0

    delay_s = 0.0

    def advance(self, seconds: float) -> None:
        with self.lock:
            self.now += float(seconds)

    def start(self) -> "_MockBoard":
        board = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def _send(self, code: int, body: dict[str, Any] | None = None) -> None:
                data = json.dumps(body).encode("utf-8") if body is not None else b""
                self.send_response(code)
                if body is not None:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if data:
                    self.wfile.write(data)

            def do_GET(self):
                if self.path.startswith("/views") and "view=live" in self.path:
                    with board.lock:
                        now = board.now
                        sessions = []
                        for row in board.rows.values():
                            derived = row["state"]
                            if derived == "working" and (now - row["last_seen"]) >= board.wedged_after_s:
                                derived = "wedged"
                            sessions.append({
                                "actor_did": row["actor_did"],
                                "session_id": row["session_id"],
                                "workspace_id": row["workspace_id"],
                                "state": derived,
                                "reported_state": row["state"],
                                "summary": row["summary"],
                                "last_seen": row["last_seen"],
                            })
                    self._send(200, {"sessions": sessions})
                    return
                self._send(404, {"error": "not_found"})

            def do_POST(self):
                if self.path != "/mcp":
                    self._send(404, {"error": "not_found"})
                    return
                auth = str(self.headers.get("Authorization") or "")
                with board.lock:
                    board.auth_headers.append(auth)
                if auth != f"Bearer {board.expected_token}":
                    self._send(401, {"error": "unauthorized"})
                    return
                time.sleep(board.delay_s)
                length = int(self.headers.get("Content-Length") or 0)
                msg = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                method = str(msg.get("method") or "")
                req_id = msg.get("id")
                if method == "initialize":
                    self._send(200, {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "mock-board", "version": "1.0"},
                        },
                    })
                    return
                if method.startswith("notifications/"):
                    self._send(202, None)
                    return
                if method == "tools/call":
                    params = msg.get("params") or {}
                    tool = str(params.get("name") or "")
                    args = params.get("arguments") or {}
                    if tool == "presence":
                        state = str(args.get("state") or "")
                        if state in ("wedged", "dark"):
                            self._send(422, {"error": "derived states cannot be posted"})
                            return
                        with board.lock:
                            ts = board.now
                            board.events.append(dict(args))
                            key = (str(args.get("actor_did") or ""), str(args.get("session_id") or ""))
                            board.rows[key] = {
                                "actor_did": key[0],
                                "session_id": key[1],
                                "workspace_id": str(args.get("workspace_id") or ""),
                                "state": state,
                                "summary": str(args.get("summary") or ""),
                                "last_seen": ts,
                            }
                        self._send(200, {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {"content": [{"type": "text", "text": json.dumps({"ok": True})}]},
                        })
                        return
                    if tool == "presence_list":
                        with board.lock:
                            rows = list(board.rows.values())
                        self._send(200, {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {"content": [{"type": "text", "text": json.dumps({"rows": rows})}]},
                        })
                        return
                self._send(400, {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": method}})

        self._srv = _ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._srv.server_address[1]
        threading.Thread(target=self._srv.serve_forever, daemon=True).start()
        return self

    def live_sessions(self) -> list[dict[str, Any]]:
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/views?view=live",
            headers={"Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status == 200
            return json.loads(resp.read().decode("utf-8"))["sessions"]

    def stop(self) -> None:
        if self._srv is not None:
            self._srv.shutdown()
            self._srv.server_close()
            self._srv = None


def _wait_until(pred, *, timeout: float = 5.0, desc: str = "condition") -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        val = pred()
        if val:
            return val
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for {desc}")


@pytest.fixture
def env(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    monkeypatch.setenv("LPB_TOKEN", "lpb_test_secret_token")
    host = Host.from_env()
    host.create("w1", label="w1")
    mint(DEVICE_KEY_SLUG)
    _key, host_did, _path = load_key(DEVICE_KEY_SLUG)
    board = _MockBoard(expected_token="lpb_test_secret_token", wedged_after_s=120.0).start()
    reset_kernel_cache()
    try:
        yield {"host": host, "host_did": str(host_did), "board": board}
    finally:
        reset_kernel_cache()
        board.stop()


def test_turn_submit_claims_pulses_and_discloses_on_board_live_view(env):
    board: _MockBoard = env["board"]
    host_did: str = env["host_did"]
    cfg = SimpleNamespace(board_url=f"http://127.0.0.1:{board.port}", board_project="")
    kernel = kernel_for_host(env["host"], relay_config=cfg)
    assert kernel.board_presence is not None
    # Speed up pulse dedupe window for deterministic test cadence.
    kernel.board_presence.reporter._min_interval_s = 0.05

    finish_gate = threading.Event()
    pulse_gate = threading.Event()

    class ScriptedProvider:
        def start(self, request, sink):
            def _run():
                pulse_gate.wait(timeout=5.0)
                # Two tokens inside 50ms -> deduped; third after 80ms -> pulse.
                sink.token("a")
                sink.token("b")
                time.sleep(0.08)
                sink.token("c")
                finish_gate.wait(timeout=5.0)
                sink.complete(result={"reply": "done"})

            threading.Thread(target=_run, daemon=True).start()
            return SimpleNamespace(cancel=lambda: finish_gate.set())

    kernel.turns.register_provider(ScriptedProvider())

    res = kernel.invoke(
        {
            "schema": "abi/v1",
            "verb": "turn.submit",
            "scope": {"workspace_id": "w1"},
            "params": {"session_id": "ses_live_1", "input": {"text": "run check"}},
            "caller": OPERATOR,
        },
        transport="inproc",
    )
    assert res["ok"], res

    # 1. Claim (working) appears on board view=live under the host DID.
    row = _wait_until(
        lambda: next(
            (r for r in board.live_sessions() if r["session_id"] == "ses_live_1" and r["state"] == "working"),
            None,
        ),
        desc="initial working claim on board view=live",
    )
    assert row["actor_did"] == host_did
    assert row["workspace_id"] == "w1"
    assert any(h == "Bearer lpb_test_secret_token" for h in board.auth_headers)

    # 2. Activity burst -> at least one deduped pulse after min_interval_s.
    pulse_gate.set()
    _wait_until(
        lambda: sum(1 for e in board.events if e["session_id"] == "ses_live_1" and e["state"] == "working") >= 2,
        desc="working pulse after interval",
    )

    # 3. Turn settles -> disclose (idle) appears on board view=live.
    finish_gate.set()
    idle_row = _wait_until(
        lambda: next(
            (r for r in board.live_sessions() if r["session_id"] == "ses_live_1" and r["state"] == "idle"),
            None,
        ),
        desc="idle disclose on board view=live",
    )
    assert idle_row["actor_did"] == host_did
    _wait_until(
        lambda: all(t.get("revoked") for t in kernel.mediations.pending()),
        desc="all mediation tickets revoked",
    )
    assert all(e["state"] not in ("wedged", "dark") for e in board.events)


def test_stalled_turn_flips_wedged_without_agent_posting(env):
    board: _MockBoard = env["board"]
    host_did: str = env["host_did"]
    cfg = SimpleNamespace(board_url=f"http://127.0.0.1:{board.port}", board_project="")
    kernel = kernel_for_host(env["host"], relay_config=cfg)
    assert kernel.board_presence is not None
    kernel.board_presence.reporter._min_interval_s = 0.05

    class StalledProvider:
        def start(self, request, sink):
            # Starts and hangs — emits zero tokens and never settles.
            return SimpleNamespace(cancel=lambda: None)

    kernel.turns.register_provider(StalledProvider())

    res = kernel.invoke(
        {
            "schema": "abi/v1",
            "verb": "turn.submit",
            "scope": {"workspace_id": "w1"},
            "params": {"session_id": "ses_stall_2", "input": {"text": "hang"}},
            "caller": OPERATOR,
        },
        transport="inproc",
    )
    assert res["ok"], res

    # Claim lands immediately on turn.start even before any token is emitted.
    row = _wait_until(
        lambda: next(
            (r for r in board.live_sessions() if r["session_id"] == "ses_stall_2" and r["state"] == "working"),
            None,
        ),
        desc="stalled session initial claim",
    )
    assert row["actor_did"] == host_did
    count_before = len(board.events)

    # While stalled, zero synthetic heartbeats may leave the host.
    time.sleep(0.2)
    assert len(board.events) == count_before

    # Advance board clock past TTL (120s) -> board derives wedged automatically.
    board.advance(150.0)
    live = board.live_sessions()
    wedged = next(r for r in live if r["session_id"] == "ses_stall_2")
    assert wedged["actor_did"] == host_did
    assert wedged["state"] == "wedged"
    assert len(board.events) == count_before
    assert all(e["state"] not in ("wedged", "dark") for e in board.events)


def test_unconfigured_board_url_stays_honestly_absent(env):
    cfg = SimpleNamespace(board_url="", board_project="")
    kernel = kernel_for_host(env["host"], relay_config=cfg)
    assert kernel.board_presence is None


def _submit(kernel, session_id: str) -> None:
    res = kernel.invoke(
        {
            "schema": "abi/v1",
            "verb": "turn.submit",
            "scope": {"workspace_id": "w1"},
            "params": {"session_id": session_id, "input": {"text": "go"}},
            "caller": OPERATOR,
        },
        transport="inproc",
    )
    assert res["ok"], res


def test_slow_board_does_not_hold_up_a_turn(env):
    board: _MockBoard = env["board"]
    board.delay_s = 1.0
    kernel = kernel_for_host(
        env["host"], relay_config=SimpleNamespace(board_url=f"http://127.0.0.1:{board.port}", board_project=""))

    class StalledProvider:
        def start(self, request, sink):
            return SimpleNamespace(cancel=lambda: None)

    kernel.turns.register_provider(StalledProvider())
    began = time.monotonic()
    _submit(kernel, "ses_slow_board")
    assert time.monotonic() - began < 0.8
    _wait_until(
        lambda: any(e["session_id"] == "ses_slow_board" for e in board.events),
        timeout=10.0, desc="claim in the background",
    )


def test_turn_that_ends_at_once_does_not_stay_working(env):
    board: _MockBoard = env["board"]
    kernel = kernel_for_host(
        env["host"], relay_config=SimpleNamespace(board_url=f"http://127.0.0.1:{board.port}", board_project=""))

    class InstantProvider:
        def start(self, request, sink):
            sink.complete(result={"reply": "done"})
            time.sleep(0.4)
            return SimpleNamespace(cancel=lambda: None)

    kernel.turns.register_provider(InstantProvider())
    _submit(kernel, "ses_instant")
    _wait_until(lambda: any(e["session_id"] == "ses_instant" for e in board.events), desc="report of the turn")
    time.sleep(0.6)
    assert [e["state"] for e in board.events if e["session_id"] == "ses_instant"][-1] == "idle"
