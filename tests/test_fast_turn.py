"""Tests for Klanker's in-process fast turn path and local worktree fetch skip."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from klanker import fast_turn
from klanker import remote_dispatch as rd


class _FakeSink:
    def __init__(self) -> None:
        self.tokens: list[str] = []
        self.events: list[tuple[str, dict[str, Any]]] = []
        self.completed: dict[str, Any] | None = None
        self.failed: tuple[str, str, dict[str, Any]] | None = None
        self.was_cancelled = False

    def token(self, text: str) -> None:
        self.tokens.append(text)

    def event(self, kind: str, data: dict[str, Any]) -> None:
        self.events.append((kind, dict(data)))

    def complete(self, result: dict[str, Any]) -> None:
        self.completed = dict(result)

    def fail(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        self.failed = (code, message, dict(details or {}))

    def cancelled(self) -> None:
        self.was_cancelled = True


class _FakeProvider:
    kind = "openai_compat"
    name = "fake.fast"

    def __init__(self, handler) -> None:
        self.manifest = {
            "name": "fake.fast",
            "kind": "openai_compat",
            "url": "http://127.0.0.1:9999/v1",
            "model": "fake-fast-model",
        }
        self._handler = handler
        self.requests: list[Any] = []

    def complete(self, req: Any) -> Any:
        self.requests.append(req)
        return self._handler(req)


def _setup_host(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ws_id: str = "ws_fast123456"):
    host_dir = tmp_path / "host"
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.setenv("KLANKER_INPROC_FAST", "1")
    fast_turn.clear_caches()
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create(ws_id)
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "USER.md").write_text(
        "## Who\n- Name: Felix\n- Work: Systems\n## Style\n- Direkt und knapp.\n",
        encoding="utf-8",
    )
    ws.rules.mkdir(parents=True, exist_ok=True)
    (ws.rules / "HARD.md").write_text("- Never lie about tool runs.\n", encoding="utf-8")
    return host, ws


def _make_config(loop_cmd: list[str] | None = None):
    return SimpleNamespace(
        loop_cmd=loop_cmd if loop_cmd is not None else [sys.executable, "-m", "klanker.turn"],
        loop_provider="fake.fast",
    )


def _make_params(**overrides):
    from agents_relay.turn import TurnParams

    base = dict(
        channel="web",
        user="felix",
        message="Hallöle",
        session="ses_fast_001",
        workspace="ws_fast123456",
        turn_mode="auto",
        reasoning="auto",
        provider="fake.fast",
        model="fake-fast-model",
    )
    base.update(overrides)
    return TurnParams(**base)


def test_pure_conversational_runs_inproc_with_zero_tools_and_records_trace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from runner.providers import CompletionResult

    host, ws = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()

    def _forbid_popen(*_a, **_kw):
        raise AssertionError("fast turn must not spawn a subprocess")

    monkeypatch.setattr(subprocess, "Popen", _forbid_popen)

    def _reply(req):
        if req.on_delta:
            req.on_delta("Moin ")
            req.on_delta("Felix!")
        return CompletionResult(
            text="Moin Felix!",
            usage={"tokens_in": 42, "tokens_out": 5, "model": req.model, "est_cost_usd": 0.0001},
        )

    prov = _FakeProvider(_reply)
    sink = _FakeSink()
    cancel = threading.Event()

    handled = fast_turn.try_fast_turn(
        _make_params(message="Hallöle", actor={"uid": owner.id}),
        _make_config(),
        cancel,
        sink,
        host=host,
        provider_override=prov,
    )
    assert handled is True
    assert sink.failed is None
    assert sink.tokens == ["Moin ", "Felix!"]
    assert sink.completed is not None
    assert sink.completed["text"] == "Moin Felix!"
    assert sink.completed["session"] == "ses_fast_001"
    assert sink.completed["returncode"] == 0

    # Verify request shape: zero tools, reasoning off, USER.md & HARD.md included, no per-second clock.
    assert len(prov.requests) == 1
    req = prov.requests[0]
    assert req.tools is None
    assert req.extra == {"reasoning": {"enabled": False}}
    sys_msg = req.messages[0]["content"]
    assert "Felix" in sys_msg
    assert "Never lie about tool runs." in sys_msg
    assert "<clock>" not in sys_msg

    # Verify tier + usage events were emitted.
    event_kinds = [k for k, _ in sink.events]
    assert "tier" in event_kinds
    assert "usage" in event_kinds
    tier_data = dict(sink.events)[("tier")]
    assert tier_data["tier"] == "fast"
    assert tier_data["inproc"] is True

    # Verify traces persisted user + llm_call + assistant events.
    from agents_traces.store import TraceStore

    events = list(TraceStore(traces_dir=ws.traces).get_events_for_session("ses_fast_001"))
    types = [e.type for e in events]
    assert types == ["memory_context", "message", "llm_call", "message"]
    assert events[0].type == "memory_context"
    assert events[1].metadata["role"] == "user"
    assert events[1].metadata["content"] == "Hallöle"
    assert events[3].metadata["role"] == "assistant"
    assert events[3].metadata["content"] == "Moin Felix!"

    # Turn 2 reuses identical static messages[0] prefix and cached turn 1 history.
    sink2 = _FakeSink()
    handled2 = fast_turn.try_fast_turn(
        _make_params(message="Danke!", actor={"uid": owner.id}),
        _make_config(),
        cancel,
        sink2,
        host=host,
        provider_override=prov,
    )
    assert handled2 is True
    assert len(prov.requests) == 2
    req2 = prov.requests[1]
    assert req2.messages[0]["content"] == req.messages[0]["content"]
    assert [m["role"] for m in req2.messages] == ["system", "user", "assistant", "user"]
    assert req2.messages[1]["content"] == "Hallöle"
    assert req2.messages[2]["content"] == "Moin Felix!"
    assert req2.messages[3]["content"] == "Danke!"


def test_ambiguous_fast_prompt_attaches_escalate_sentinel_and_hands_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from runner.providers import CompletionResult

    host, ws = _setup_host(tmp_path, monkeypatch)

    def _escalate(req):
        assert req.tools is not None
        assert len(req.tools) == 1
        assert req.tools[0]["function"]["name"] == fast_turn.ESCALATE_TOOL_NAME
        return CompletionResult(
            text="",
            tool_calls=[
                {
                    "id": "esc_1",
                    "type": "function",
                    "function": {
                        "name": fast_turn.ESCALATE_TOOL_NAME,
                        "arguments": json.dumps({"reason": "needs terminal check"}),
                    },
                }
            ],
        )

    prov = _FakeProvider(_escalate)
    sink = _FakeSink()
    escalate_out: dict[str, Any] = {}

    handled = fast_turn.try_fast_turn(
        _make_params(message="What is the difference between TCP and UDP?"),
        _make_config(),
        threading.Event(),
        sink,
        host=host,
        provider_override=prov,
        escalate_out=escalate_out,
    )
    assert handled is False
    assert escalate_out["escalated"] is True
    assert escalate_out["reason"] == "needs terminal check"
    assert sink.completed is None
    assert sink.tokens == []
    assert any(k == "status" and d.get("stage") == "escalate" for k, d in sink.events)

    # Escalated turn must NOT have written half-baked trace events.
    from agents_traces.store import TraceStore

    assert list(TraceStore(traces_dir=ws.traces).get_events_for_session("ses_fast_001")) == []


def test_bypass_gates_decline_ineligible_turns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    host, ws = _setup_host(tmp_path, monkeypatch)
    prov = _FakeProvider(lambda _req: (_ for _ in ()).throw(AssertionError("provider should not run")))

    # Explicit agent / deep mode
    assert not fast_turn.try_fast_turn(
        _make_params(turn_mode="agent"), _make_config(), threading.Event(), _FakeSink(),
        host=host, provider_override=prov,
    )
    assert not fast_turn.try_fast_turn(
        _make_params(turn_mode="deep"), _make_config(), threading.Event(), _FakeSink(),
        host=host, provider_override=prov,
    )
    # Attachments
    assert not fast_turn.try_fast_turn(
        _make_params(attachments=("/tmp/screenshot.png",)), _make_config(), threading.Event(), _FakeSink(),
        host=host, provider_override=prov,
    )
    # Slash command
    assert not fast_turn.try_fast_turn(
        _make_params(message="/undo"), _make_config(), threading.Event(), _FakeSink(),
        host=host, provider_override=prov,
    )
    # Custom LOOP_CMD wrapper
    assert not fast_turn.try_fast_turn(
        _make_params(message="Hallöle"),
        _make_config(loop_cmd=["/usr/local/bin/custom-wrapper"]),
        threading.Event(),
        _FakeSink(),
        host=host,
        provider_override=prov,
    )
    # Action / coding prompt routes to agent
    assert not fast_turn.try_fast_turn(
        _make_params(message="Run pytest and fix the failing test in src/app.py"),
        _make_config(),
        threading.Event(),
        _FakeSink(),
        host=host,
        provider_override=prov,
    )
    # Container isolation workspace
    monkeypatch.setattr(fast_turn, "_is_container_workspace", lambda _ws: True)
    assert not fast_turn.try_fast_turn(
        _make_params(message="Hallöle"), _make_config(), threading.Event(), _FakeSink(),
        host=host, provider_override=prov,
    )


def test_concurrent_fast_turns_across_workspaces_do_not_mutate_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from runner.providers import CompletionResult

    host, ws_a = _setup_host(tmp_path, monkeypatch, ws_id="ws_alpha00001")
    owner = host.ensure_owner_user()
    ws_b = host.create("ws_beta000002")
    ws_b.memory.mkdir(parents=True, exist_ok=True)
    (ws_b.memory / "USER.md").write_text("## Who\n- Name: Clara\n", encoding="utf-8")

    env_before = dict(os.environ)
    seen_sys: dict[str, str] = {}

    def _run(ws_id: str, session_id: str, reply_text: str) -> None:
        def _handler(req):
            seen_sys[ws_id] = req.messages[0]["content"]
            time.sleep(0.02)
            if req.on_delta:
                req.on_delta(reply_text)
            return CompletionResult(text=reply_text)

        sink = _FakeSink()
        ok = fast_turn.try_fast_turn(
            _make_params(workspace=ws_id, session=session_id, message="Moin!", actor={"uid": owner.id}),
            _make_config(),
            threading.Event(),
            sink,
            host=host,
            provider_override=_FakeProvider(_handler),
        )
        assert ok is True
        assert sink.completed is not None
        assert sink.completed["text"] == reply_text

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(_run, ws_a.id, "ses_a", "Hi Felix")
        f2 = pool.submit(_run, ws_b.id, "ses_b", "Hi Clara")
        f1.result()
        f2.result()

    assert dict(os.environ) == env_before
    assert "Felix" in seen_sys[ws_a.id] and "Clara" not in seen_sys[ws_a.id]
    assert "Clara" in seen_sys[ws_b.id] and "Felix" not in seen_sys[ws_b.id]


def test_cancel_aborts_inproc_fast_turn_cleanly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from runner.providers import CompletionResult

    host, _ws = _setup_host(tmp_path, monkeypatch)
    cancel = threading.Event()

    def _slow_stream(req):
        if req.on_delta:
            req.on_delta("first ")
            cancel.set()
            req.on_delta("should-not-emit")
        return CompletionResult(text="first should-not-emit")

    sink = _FakeSink()
    handled = fast_turn.try_fast_turn(
        _make_params(message="Hallöle"),
        _make_config(),
        cancel,
        sink,
        host=host,
        provider_override=_FakeProvider(_slow_stream),
    )
    assert handled is True
    assert sink.was_cancelled is True
    assert sink.completed is None
    assert sink.tokens == ["first "]


def test_inject_workdir_skips_git_fetch_when_worktree_already_exists(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Once a session's worktree is already materialized locally, subsequent
    turns must skip the blocking 30s network `git fetch`."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("KLANKER_WORKTREE_DIR", str(tmp_path / "wts"))
    from agents_store.db import connect
    from agents_workspace import Host
    from klanker import session as session_mod
    from klanker.session import bind_session, session_branch

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1")
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "-C", str(repo), "init", "-b", "main"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@t"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "t"], check=True, capture_output=True)
    (repo / "f.txt").write_text("v1", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-m", "init"], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", str(repo), "remote", "add", "origin", str(tmp_path / "remote.git")],
        check=True,
        capture_output=True,
    )
    rd.write_host_path("w1", "repo", str(repo))
    conn = connect(ws.dir / "store.db")
    bind_session(conn, "sess_local_wt", "dev-me", branch=session_branch("sess_local_wt"), repo="repo")
    conn.close()

    # Pre-materialize the session worktree locally.
    wt = session_mod.ensure_worktree(repo, "sess_local_wt")
    assert wt.is_dir()

    fetch_calls: list[tuple[Any, ...]] = []
    real_git_ok = session_mod._git_ok

    def spy_git_ok(repo_path, *args, **kw):
        if args and args[0] == "fetch":
            fetch_calls.append(args)
            return True
        return real_git_ok(repo_path, *args, **kw)

    monkeypatch.setattr(session_mod, "_git_ok", spy_git_ok)
    body = {"session": "sess_local_wt", "workspace": "w1"}
    assert rd._inject_workdir(body, ws, "sess_local_wt") is None
    assert fetch_calls == []
    assert Path(body["workdir"]).resolve() == wt.resolve()


@pytest.mark.parametrize("message", ["What is TCP?", "thanks"])
def test_a_quick_answer_without_words_goes_to_the_full_turn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, message: str
) -> None:
    from runner.providers import CompletionResult

    host, _ws = _setup_host(tmp_path, monkeypatch)
    call = {"id": "c1", "type": "function", "function": {"name": "call_job", "arguments": "{}"}}
    sink = _FakeSink()
    escalate_out: dict[str, Any] = {}
    handled = fast_turn.try_fast_turn(
        _make_params(message=message),
        _make_config(),
        threading.Event(),
        sink,
        host=host,
        provider_override=_FakeProvider(lambda req: CompletionResult(text="", tool_calls=[call])),
        escalate_out=escalate_out,
    )
    assert handled is False
    assert escalate_out["escalated"] is True
    assert sink.completed is None


def test_text_tool_call_escalate_sentinel_buffers_cleanly_without_leaking(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from runner.providers import CompletionResult

    host, _ws = _setup_host(tmp_path, monkeypatch)

    def _xml_escalate(req):
        raw = '<tool_call>{"name": "escalate_to_agent", "arguments": {"reason": "check files"}}</tool_call>'
        if req.on_delta:
            for ch in (raw[:11], raw[11:40], raw[40:]):
                req.on_delta(ch)
        return CompletionResult(text=raw)

    sink = _FakeSink()
    escalate_out: dict[str, Any] = {}
    handled = fast_turn.try_fast_turn(
        _make_params(message="What is TCP?"),
        _make_config(),
        threading.Event(),
        sink,
        host=host,
        provider_override=_FakeProvider(_xml_escalate),
        escalate_out=escalate_out,
    )
    assert handled is False
    assert escalate_out["escalated"] is True
    assert sink.tokens == []
    assert sink.completed is None


def test_real_openai_compat_sse_inproc_fast_turn_end_to_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import http.server
    from runner.providers import _HTTP_POOL

    host, ws = _setup_host(tmp_path, monkeypatch)

    received_bodies: list[dict[str, Any]] = []

    class _SSEHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_a):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            received_bodies.append(body)
            chunks = [
                'data: {"choices":[{"delta":{"content":"Hallo "}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"Felix!"}}],"usage":{"prompt_tokens":30,"completion_tokens":4}}\n\n',
                "data: [DONE]\n\n",
            ]
            payload = "".join(chunks).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _SSEHandler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()

    try:
        host.providers.mkdir(parents=True, exist_ok=True)
        (host.providers / "local.fast.json").write_text(
            json.dumps(
                {
                    "name": "local.fast",
                    "verb": "chat.completions",
                    "cadence": "on_request",
                    "when": "on_request",
                    "rests_on": "local test sse server",
                    "expected_exit": 0,
                    "kind": "openai_compat",
                    "url": f"http://127.0.0.1:{port}/v1",
                    "model": "test-fast-llm",
                }
            ),
            encoding="utf-8",
        )
        sink = _FakeSink()
        handled = fast_turn.try_fast_turn(
            _make_params(
                message="Hallöle",
                provider="local.fast",
                model="test-fast-llm",
                session="ses_e2e_sse",
            ),
            _make_config(),
            threading.Event(),
            sink,
            host=host,
        )
        assert handled is True
        assert sink.tokens == ["Hallo ", "Felix!"]
        assert sink.completed is not None
        assert sink.completed["text"] == "Hallo Felix!"
        assert len(received_bodies) == 1
        assert "tools" not in received_bodies[0]
        assert received_bodies[0]["reasoning"] == {"enabled": False}
    finally:
        _HTTP_POOL.close_all()
        srv.shutdown()
        srv.server_close()


def test_hard_rules_layer_user_then_workspace_for_solo_workspace(tmp_path, monkeypatch):
    host, ws = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.rules.mkdir(parents=True, exist_ok=True)
    (owner.rules / "HARD.md").write_text(
        "# owner rules\n- user rule\n- shared duplicate\n",
        encoding="utf-8")
    (ws.rules / "HARD.md").write_text(
        "- shared duplicate\n- workspace rule\n",
        encoding="utf-8")
    env_before = dict(os.environ)
    fast_turn.clear_caches()
    text = fast_turn._extract_hard_rules(ws, "", actor={"uid": owner.id})
    assert "- user rule" in text
    assert "- workspace rule" in text
    assert text.index("- user rule") < text.index("- workspace rule")
    assert text.count("- shared duplicate") == 1
    assert "# owner rules" not in text
    assert dict(os.environ) == env_before


def test_hard_rules_and_user_context_no_actor_are_planeless_even_solo(tmp_path, monkeypatch):
    host, ws = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.rules.mkdir(parents=True, exist_ok=True)
    (owner.rules / "HARD.md").write_text("- owner private rule\n", encoding="utf-8")
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("## Who\n- Name: PlaneUser\n", encoding="utf-8")
    (ws.rules / "HARD.md").write_text("- workspace rule\n", encoding="utf-8")
    fast_turn.clear_caches()
    rules = fast_turn._extract_hard_rules(ws, "", actor=None)
    assert "workspace rule" in rules
    assert "owner private rule" not in rules
    assert fast_turn._extract_user_context(ws, host, actor=None) == ""


def test_hard_rules_ignore_inherited_user_env_across_workspaces(tmp_path, monkeypatch):
    """Fast serve is one process for many workspaces. A foreign inherited
    AGENTS_USER_DIR must not decide which private rules a workspace sees;
    ws.env() is evaluated as a value and recomputes the active owner."""
    host, ws = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.rules.mkdir(parents=True, exist_ok=True)
    (owner.rules / "HARD.md").write_text("- correct owner rule\n", encoding="utf-8")
    foreign = tmp_path / "foreign-user"
    (foreign / "rules").mkdir(parents=True)
    (foreign / "user.json").write_text("{}", encoding="utf-8")
    (foreign / "rules" / "HARD.md").write_text("- foreign leak\n", encoding="utf-8")
    monkeypatch.setenv("AGENTS_USER_DIR", str(foreign))
    monkeypatch.setenv("AGENTS_USER", "foreign-user")
    fast_turn.clear_caches()
    text = fast_turn._extract_hard_rules(ws, "", actor={"uid": owner.id})
    assert "correct owner rule" in text
    assert "foreign leak" not in text


def test_hard_rules_shared_workspace_reads_workspace_only(tmp_path, monkeypatch):
    host, _solo = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.rules.mkdir(parents=True, exist_ok=True)
    (owner.rules / "HARD.md").write_text("- owner private rule\n", encoding="utf-8")
    shared = host.create("ws_shared_rules", sync_policy="shared", sync_hosts=["dev-a"])
    shared.rules.mkdir(parents=True, exist_ok=True)
    (shared.rules / "HARD.md").write_text("- room rule\n", encoding="utf-8")
    fast_turn.clear_caches()
    text = fast_turn._extract_hard_rules(shared, "")
    assert "room rule" in text
    assert "owner private rule" not in text


def test_hard_rules_container_workspace_reads_workspace_only(tmp_path, monkeypatch):
    host, _solo = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.rules.mkdir(parents=True, exist_ok=True)
    (owner.rules / "HARD.md").write_text("- owner private rule\n", encoding="utf-8")
    container = host.create("ws_container_rules", isolation="container")
    container.rules.mkdir(parents=True, exist_ok=True)
    (container.rules / "HARD.md").write_text("- sandbox rule\n", encoding="utf-8")
    fast_turn.clear_caches()
    text = fast_turn._extract_hard_rules(container, "")
    assert "sandbox rule" in text
    assert "owner private rule" not in text


def test_hard_rules_empty_split_plane_matches_canonical_legacy_fallback(
        tmp_path, monkeypatch):
    """Exact agents-memory parity in the migration-era corner: once a split
    user plane exists, the legacy mirror is the user-plane memory mirror —
    not migration residue under the workspace. If both canonical files are
    empty/missing, that user-plane legacy mirror is still the one-release
    fallback; the workspace mirror stays inert."""
    _host, ws = _setup_host(tmp_path, monkeypatch)
    owner = _host.ensure_owner_user()
    (ws.rules / "HARD.md").unlink()
    ws_legacy = ws.memory / "rules"
    ws_legacy.mkdir(parents=True, exist_ok=True)
    (ws_legacy / "HARD.md").write_text(
        "- workspace migration residue\n", encoding="utf-8")
    fast_turn.clear_caches()
    assert fast_turn._extract_hard_rules(ws, "", actor={"uid": owner.id}) == ""

    user_legacy = owner.memory / "rules"
    user_legacy.mkdir(parents=True, exist_ok=True)
    (user_legacy / "HARD.md").write_text(
        "- user-plane legacy rule\n", encoding="utf-8")
    fast_turn.clear_caches()
    text = fast_turn._extract_hard_rules(ws, "", actor={"uid": owner.id})
    assert "user-plane legacy rule" in text
    assert "workspace migration residue" not in text


def test_extract_user_context_prefers_user_plane_for_solo_workspace(tmp_path, monkeypatch):
    host, ws = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text(
        "## Who\n- Name: PlaneUser\n- Work: Private\n",
        encoding="utf-8",
    )
    fast_turn.clear_caches()
    text = fast_turn._extract_user_context(ws, host, actor={"uid": owner.id})
    assert "PlaneUser" in text
    assert "Felix" not in text  # legacy workspace mirror loses precedence


def test_extract_user_context_is_empty_for_shared_workspace(tmp_path, monkeypatch):
    host, _solo = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("## Who\n- Name: PlaneUser\n", encoding="utf-8")
    shared = host.create("ws_shared123", sync_policy="shared", sync_hosts=["dev-a"])
    shared.memory.mkdir(parents=True, exist_ok=True)
    (shared.memory / "USER.md").write_text("## Who\n- Name: Leaked\n", encoding="utf-8")
    fast_turn.clear_caches()
    assert fast_turn._extract_user_context(shared, host) == ""


def test_fast_context_shared_workspace_uses_exact_actor_plane(tmp_path, monkeypatch):
    host, _solo = _setup_host(tmp_path, monkeypatch)
    shared = host.create("ws_shared_actor", sync_policy="shared", sync_hosts=["dev-a"])
    guest = host.user("u_guest0000001").init()
    guest.memory.mkdir(parents=True, exist_ok=True)
    (guest.memory / "USER.md").write_text("## Who\n- Name: GuestPlane\n", encoding="utf-8")
    guest.rules.mkdir(parents=True, exist_ok=True)
    (guest.rules / "HARD.md").write_text("- guest private rule\n", encoding="utf-8")
    fast_turn.clear_caches()
    actor = {"member_id": "dev-guest", "uid": guest.id}
    assert "GuestPlane" in fast_turn._extract_user_context(shared, host, actor=actor)
    assert "guest private rule" in fast_turn._extract_hard_rules(shared, "", actor=actor)
    assert fast_turn._extract_user_context(shared, host, actor=None) == ""
    assert "guest private rule" not in fast_turn._extract_hard_rules(shared, "", actor=None)


def test_fast_rules_nonlocal_actor_plane_never_reads_workspace_residue(tmp_path, monkeypatch):
    host, _solo = _setup_host(tmp_path, monkeypatch)
    shared = host.create("ws_shared_missing_plane", sync_policy="shared", sync_hosts=["dev-a"])
    legacy = shared.memory / "rules"
    legacy.mkdir(parents=True, exist_ok=True)
    (legacy / "HARD.md").write_text("- owner migration residue\n", encoding="utf-8")
    fast_turn.clear_caches()

    actor = {"member_id": "dev-guest", "uid": "u_missing000"}
    assert fast_turn._extract_hard_rules(shared, "", actor=actor) == ""


def test_fast_prompt_shared_workspace_contains_only_bounded_speaker_card(tmp_path, monkeypatch):
    from agents_workspace.members import add_member, set_member_profile

    host, _solo = _setup_host(tmp_path, monkeypatch)
    shared = host.create("ws_shared_card", sync_policy="shared", sync_hosts=["dev-a"])
    add_member(shared, "dev-guest", role="member")
    set_member_profile(shared, "dev-guest", {
        "display_name": "Guest",
        "language": "en",
        "tone": "concise",
        "style_note": "direct",
    })
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("## Who\n- Name: PlaneUser\n", encoding="utf-8")
    fast_turn.clear_caches()
    text = fast_turn._build_fast_system_prompt(
        ws=shared,
        host=host,
        persona_id="",
        use_escalate_sentinel=False,
        speaker_user="dev-guest",
    )
    assert "display_name: Guest" in text
    assert "tone: concise" in text
    assert "PlaneUser" not in text
    assert "<user_profile>" not in text


def test_extract_user_context_empty_user_plane_still_falls_back_solo_legacy(tmp_path, monkeypatch):
    host, ws = _setup_host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()  # initialized but empty user plane must not shadow legacy memory
    fast_turn.clear_caches()
    assert "Felix" in fast_turn._extract_user_context(ws, host, actor={"uid": owner.id})


def _run_marker_turn(tmp_path, monkeypatch, pieces, final_text=None):
    from runner.providers import CompletionResult

    host, ws = _setup_host(tmp_path, monkeypatch)
    joined = "".join(pieces)

    def _reply(req):
        if req.on_delta:
            for piece in pieces:
                req.on_delta(piece)
        return CompletionResult(text=final_text if final_text is not None else joined)

    sink = _FakeSink()
    handled = fast_turn.try_fast_turn(
        _make_params(message="Hallöle"),
        _make_config(),
        threading.Event(),
        sink,
        host=host,
        provider_override=_FakeProvider(_reply),
    )
    assert handled is True
    assert sink.failed is None
    return sink, ws


def _trace_assistant_text(ws, session="ses_fast_001"):
    from agents_traces.store import TraceStore

    events = list(TraceStore(traces_dir=ws.traces).get_events_for_session(session))
    assistants = [e for e in events if e.type == "message" and e.metadata.get("role") == "assistant"]
    assert assistants
    return assistants[-1].metadata["content"]


def test_ts_marker_split_across_deltas_at_start_is_removed(tmp_path, monkeypatch):
    sink, ws = _run_marker_turn(
        tmp_path,
        monkeypatch,
        ["<t", "s>2026-12-27T10:00:00Z<", "/ts>", "\nMoin ", "Felix!"],
    )
    visible = "".join(sink.tokens)
    assert visible == "Moin Felix!"
    assert "<ts" not in visible
    assert _trace_assistant_text(ws) == "Moin Felix!"


def test_ts_marker_split_in_middle_is_removed_with_one_newline(tmp_path, monkeypatch):
    sink, ws = _run_marker_turn(
        tmp_path,
        monkeypatch,
        ["Hallo ", "<ts", ">2026-12-27T10:00:00Z</t", "s>", "\nWelt"],
    )
    visible = "".join(sink.tokens)
    assert visible == "Hallo Welt"
    assert _trace_assistant_text(ws) == "Hallo Welt"


def test_ts_marker_without_following_newline_removed_cleanly(tmp_path, monkeypatch):
    sink, ws = _run_marker_turn(
        tmp_path,
        monkeypatch,
        ["<ts>2026-12-27T10:00:00Z</ts>Moin"],
    )
    assert "".join(sink.tokens) == "Moin"
    assert _trace_assistant_text(ws) == "Moin"


def test_angle_bracket_non_markers_pass_unchanged(tmp_path, monkeypatch):
    sink, ws = _run_marker_turn(
        tmp_path,
        monkeypatch,
        ["a < b and ", "<table>", " stays"],
    )
    assert "".join(sink.tokens) == "a < b and <table> stays"
    assert _trace_assistant_text(ws) == "a < b and <table> stays"


def test_unterminated_ts_prefix_at_end_is_flushed_as_text(tmp_path, monkeypatch):
    sink, ws = _run_marker_turn(
        tmp_path,
        monkeypatch,
        ["Hallo <t", "s"],
    )
    assert "".join(sink.tokens) == "Hallo <ts"
    assert _trace_assistant_text(ws) == "Hallo <ts"


def test_normal_text_streams_without_ts_filter_delay(tmp_path, monkeypatch):
    sink, _ws = _run_marker_turn(
        tmp_path,
        monkeypatch,
        ["Moin ", "Felix!"],
    )
    assert sink.tokens == ["Moin ", "Felix!"]
