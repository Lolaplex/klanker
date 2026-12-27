"""Wave P1a integration proofs: legacy wire adapters over the kernel registry."""
from __future__ import annotations

import http.client
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest
from pathlib import Path
from agents_relay.config import RelayConfig
from agents_relay.turn import StreamEvent
from agents_workspace import Host

import agents_relay.http_adapter as adapter
import agents_relay.turn as turn_mod
import agents_relay.web as web_mod
from klanker import mgmt
from klanker.abi_http import kernel_for_host, reset_kernel_cache

TOKEN = "legacy-kernel-token"


def _config() -> RelayConfig:
    return RelayConfig(
        loop_cmd=(),
        loop_provider="test",
        relay_secret=TOKEN,
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=0,
        telegram_poll_timeout=0,
        web_token="tok",
        web_user="web",
    )


@pytest.fixture
def kernel_server(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.delenv("KLANKER_ABI_TURNS", raising=False)
    host = Host.from_env()
    host.create("ws-test", label="legacy kernel integration")
    monkeypatch.setattr(adapter, "TurnHandler", mgmt.handler_class(adapter.TurnHandler))
    server = adapter.serve_http(_config())
    thread = threading.Thread(target=server.serve_forever, name="legacy-kernel-http", daemon=True)
    thread.start()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        yield {"server": server, "base_url": base_url, "opener": opener, "host": host, "port": server.server_address[1]}
    finally:
        server.shutdown()
        thread.join(timeout=3)
        server.server_close()
        reset_kernel_cache()


def _open(server, method: str, path: str, *, obj=None, headers: dict | None = None):
    extra_headers = dict(headers or {})
    out_headers = {"Authorization": f"Bearer {TOKEN}"}
    out_headers.update(extra_headers)
    body = None
    if obj is not None:
        body = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        out_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(server["base_url"] + path, data=body, headers=out_headers, method=method)
    try:
        return server["opener"].open(req, timeout=5)
    except urllib.error.HTTPError as exc:
        return exc


def _json(server, method: str, path: str, *, obj=None):
    response = _open(server, method, path, obj=obj)
    return response.status, json.loads(response.read().decode("utf-8"))


def _sse_frames(body: str) -> list[dict]:
    return [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]


def _abi_envelope(verb: str, params: dict, *, session_id: str = ""):
    scope = {"workspace_id": "ws-test"}
    if session_id:
        scope["session_id"] = session_id
    return {"schema": "abi/v1", "verb": verb, "scope": scope, "params": params}


def _wait_for(predicate, timeout=5.0, message="condition not met"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.02)
    raise AssertionError(message)


def test_chat_stream_projects_exact_legacy_frames_from_kernel(kernel_server, monkeypatch):
    seen = {}

    def fake_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        seen.update({
            "channel": params.channel,
            "user": params.user,
            "session": params.session,
            "provider": params.provider,
            "model": params.model,
            "workdir": params.workdir,
            "turn_mode": params.turn_mode,
            "run_id": run_id,
        })
        yield StreamEvent(type="status", text="[*] Running shell")
        yield StreamEvent(type="delta", text="hello ")
        yield StreamEvent(type="delta", text="world")
        yield StreamEvent(type="trailer", session="ses-wire", user_id="u1", alias="", returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_stream)
    response = _open(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={
            "text": "hi",
            "run": "r-kernel",
            "session": "ses-wire",
            "workspace": "ws-test",
            "provider": "test-provider",
            "model": "test-model",
            "workdir": "C:/work",
            "turn_mode": "auto",
        },
    )
    assert response.status == 200
    frames = _sse_frames(response.read().decode("utf-8"))
    assert [frame["type"] for frame in frames] == ["start", "status", "delta", "delta", "trailer"]
    assert frames[0]["run"] == "r-kernel"
    assert frames[2]["text"] == "hello "
    assert frames[3]["text"] == "world"
    assert frames[-1]["session"] == "ses-wire"
    assert frames[-1]["returncode"] == 0
    assert seen["channel"] == "web"
    assert seen["user"] == "web"
    assert seen["session"] == "ses-wire"
    assert seen["provider"] == "test-provider"
    assert seen["model"] == "test-model"
    assert seen["workdir"] == "C:/work"
    assert seen["turn_mode"] == "auto"
    # Approval/run binding keeps the legacy client run id even though kernel
    # identity is an operation id.
    assert seen["run_id"] == "r-kernel"

    # The same execution is visible in the one kernel registry, keyed by the
    # kernel operation id rather than a second relay-local execution object.
    kernel = kernel_for_host(kernel_server["host"])
    rows = kernel.turns.list()
    assert len(rows) == 1
    assert rows[0]["session_id"] == "ses-wire"
    assert rows[0]["status"] == "settled"
    assert rows[0]["operation_id"].startswith("op-turn-")
    assert rows[0]["operation_id"] != seen["run_id"]


def test_legacy_chat_stop_cancels_abi_submitted_kernel_turn(kernel_server, monkeypatch):
    started = threading.Event()

    def fake_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        started.set()
        while not (cancel is not None and cancel.wait(0.01)):
            pass
        if False:
            yield StreamEvent(type="delta", text="unreachable")

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_stream)
    submit = _abi_envelope(
        "turn.submit",
        {"session_id": "s-abi-stop", "input": {"text": "hold"}},
        session_id="s-abi-stop",
    )
    status, submitted = _json(kernel_server, "POST", "/v1/abi/call", obj=submit)
    assert status == 200
    operation_id = submitted["result"]["operation_id"]
    assert started.wait(3)

    status, stopped = _json(
        kernel_server,
        "POST",
        "/v1/chat/stop",
        obj={"run": operation_id, "workspace": "ws-test"},
    )
    assert status == 200
    assert stopped == {"ok": True, "stopped": [operation_id]}

    kernel = kernel_for_host(kernel_server["host"])
    row = _wait_for(
        lambda: kernel.turns.peek(submitted["result"]["turn_id"]),
        message="turn row missing",
    )
    _wait_for(
        lambda: kernel.turns.peek(row["turn_id"]).get("status") == "cancelled",
        message="ABI turn did not settle cancelled",
    )


def test_abi_cancel_cancels_legacy_chat_submitted_turn(kernel_server, monkeypatch):
    started = threading.Event()

    def fake_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        started.set()
        while not (cancel is not None and cancel.wait(0.01)):
            pass
        if False:
            yield StreamEvent(type="delta", text="unreachable")

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_stream)
    result = {}

    def consume_stream():
        response = _open(
            kernel_server,
            "POST",
            "/v1/chat/stream",
            obj={"text": "hold", "run": "r-legacy-cancel", "session": "s-legacy-stop", "workspace": "ws-test"},
        )
        result["status"] = response.status
        result["body"] = response.read().decode("utf-8")

    worker = threading.Thread(target=consume_stream, daemon=True)
    worker.start()
    assert started.wait(3)

    kernel = kernel_for_host(kernel_server["host"])
    record = _wait_for(
        lambda: next((row for row in kernel.turns.list(running_only=True) if row["session_id"] == "s-legacy-stop"), None),
        message="legacy chat turn missing from kernel registry",
    )
    status, cancelled = _json(
        kernel_server,
        "POST",
        "/v1/abi/call",
        obj=_abi_envelope("turn.cancel", {"turn_id": record["turn_id"]}),
    )
    assert status == 200
    assert cancelled["result"]["cancelled"] is True
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert result["status"] == 200
    frames = _sse_frames(result["body"])
    # The end frame tells the browser this was a stop, not a lost connection.
    assert frames == [
        {"type": "start", "run": "r-legacy-cancel"},
        {"type": "run_canceled", "run": "r-legacy-cancel"},
    ]
    _wait_for(
        lambda: kernel.turns.peek(record["turn_id"]).get("status") == "cancelled",
        message="legacy turn did not settle cancelled",
    )


def test_inject_steers_abi_turn_and_abi_steer_reaches_legacy_turn(kernel_server, monkeypatch):
    # Legacy -> ABI steering.  The fake engine observes the real harness steer
    # file rather than a test-only flag, so this proves the shared mechanism.
    first_file = {}
    first_done = threading.Event()

    def fake_abi_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        first_file["path"] = params.steer_file
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            try:
                if params.steer_file and Path(params.steer_file).read_text(encoding="utf-8").strip():
                    first_done.set()
                    yield StreamEvent(type="delta", text="steered")
                    yield StreamEvent(type="trailer", session=params.session, returncode=0)
                    return
            except OSError:
                pass
            time.sleep(0.02)
        yield StreamEvent(type="error", text="steer was not delivered")

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_abi_stream)
    submit = _abi_envelope(
        "turn.submit",
        {"session_id": "s-abi-steer", "input": {"text": "hold"}},
        session_id="s-abi-steer",
    )
    status, submitted = _json(kernel_server, "POST", "/v1/abi/call", obj=submit)
    assert status == 200
    status, steered = _json(
        kernel_server,
        "POST",
        "/v1/inject",
        obj={"session": "s-abi-steer", "workspace": "ws-test", "text": "legacy steer"},
    )
    assert status == 200
    assert steered == {"ok": True, "steered": True, "session": "s-abi-steer", "active": True}
    assert first_done.wait(4)

    # ABI -> legacy steering.  Start a second fake engine instance and steer it
    # through turn.steer using only the kernel turn id.
    second_done = threading.Event()
    second_file = {}

    def fake_legacy_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        second_file["path"] = params.steer_file
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            try:
                if params.steer_file:
                    row_text = Path(params.steer_file).read_text(encoding="utf-8").strip()
                    if row_text:
                        second_file["row"] = row_text
                        second_done.set()
                        yield StreamEvent(type="trailer", session=params.session, returncode=0)
                        return
            except OSError:
                pass
            time.sleep(0.02)
        yield StreamEvent(type="error", text="steer was not delivered")

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_legacy_stream)
    stream_result = {}

    def consume_stream():
        response = _open(
            kernel_server,
            "POST",
            "/v1/chat/stream",
            obj={"text": "hold", "run": "r-legacy-steer", "session": "s-legacy-steer", "workspace": "ws-test"},
        )
        stream_result["body"] = response.read().decode("utf-8")

    worker = threading.Thread(target=consume_stream, daemon=True)
    worker.start()
    kernel = kernel_for_host(kernel_server["host"])
    record = _wait_for(
        lambda: next((row for row in kernel.turns.list(running_only=True) if row["session_id"] == "s-legacy-steer"), None),
        message="legacy turn missing from kernel registry",
    )
    status, accepted = _json(
        kernel_server,
        "POST",
        "/v1/abi/call",
        obj=_abi_envelope(
            "turn.steer",
            {"turn_id": record["turn_id"], "operation_id": record["operation_id"], "input": {"text": "abi steer"}},
        ),
    )
    assert status == 200
    assert accepted["result"]["accepted"] is True
    assert second_done.wait(4)
    worker.join(timeout=5)
    assert not worker.is_alive()
    frames = _sse_frames(stream_result["body"])
    assert any(frame.get("type") == "steer" and frame.get("text") == "abi steer" for frame in frames)
    steer_row = json.loads(second_file["row"].splitlines()[0])
    assert steer_row["actor_display"] == "web"
    assert steer_row["actor"]["provider"] == "web"
    assert steer_row["actor"]["subject"] == "web"


def test_ws_member_allowed_turn_reaches_kernel_with_scoped_caller(kernel_server, monkeypatch):
    from agents_relay.devices import mint_device

    host = kernel_server["host"]
    ws = host.create("wmember", "wmember", execution={
        "owner": "", "failover": "none", "lease_sec": 45,
        "allow_guest_local": True,
    })
    ws.config.write_text(json.dumps({"approval": {"mode": "strict"}}), encoding="utf-8")
    device = mint_device(label="guest", role="ws_member", allowlist=["wmember"])
    from agents_workspace.members import write_members

    guest = host.user("u_guest123456").init()
    write_members(ws, [{"id": device["device_id"], "role": "member", "user_id": guest.id}])
    import klanker.abi_http as abi_http

    original_caller = abi_http._caller_from_transport
    seen_callers: list[dict] = []

    def capture_caller(handler):
        row = original_caller(handler)
        seen_callers.append(dict(row))
        return row

    monkeypatch.setattr(abi_http, "_caller_from_transport", capture_caller)

    def fake_iter(params, config=None, **kwargs):
        yield StreamEvent(type="delta", text="guest answer")
        yield StreamEvent(type="trailer", session=params.session, returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_iter)
    response = _open(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={
            "text": "guest hello",
            "workspace": "wmember",
            "session": "ses-member",
            "run": "r-member",
        },
        headers={
            "Authorization": f"Bearer {device['device_token']}",
            "X-Device-Id": device["device_id"],
        },
    )
    body = response.read().decode("utf-8")
    assert response.status == 200, body
    assert '"text": "guest answer"' in body
    rows = kernel_for_host(host).turns.list()
    assert len(rows) == 1
    assert rows[0]["workspace_id"] == "wmember"
    assert seen_callers and seen_callers[0]["class"] == "remote-device"
    assert "ws:wmember" in seen_callers[0]["grants"]
    assert "ws:*" not in seen_callers[0]["grants"]


def test_legacy_stream_disconnect_cancels_kernel_turn(kernel_server, monkeypatch):
    started = threading.Event()
    finished = threading.Event()

    def fake_iter(params, config=None, **kwargs):
        started.set()
        while not kwargs["cancel"].is_set():
            time.sleep(0.01)
        finished.set()
        return
        yield  # pragma: no cover - generator shape

    monkeypatch.setattr(turn_mod, "iter_loop_stream", fake_iter)
    body = json.dumps({
        "text": "detach me",
        "workspace": "ws-test",
        "session": "ses-detach",
    }).encode("utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", kernel_server["port"], timeout=5)
    conn.request(
        "POST",
        "/v1/stream",
        body=body,
        headers={
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
            "X-Relay-Secret": TOKEN,
        },
    )
    response = conn.getresponse()
    assert response.status == 200
    assert started.wait(3.0)
    response.close()
    conn.close()
    assert finished.wait(3.0)
    deadline = time.time() + 3.0
    rows = []
    while time.time() < deadline:
        rows = kernel_for_host(kernel_server["host"]).turns.list()
        if rows and rows[0]["status"] != "running":
            break
        time.sleep(0.02)
    assert rows and rows[0]["status"] == "cancelled"


def test_legacy_mediation_key_is_inert_on_public_abi_http(kernel_server, monkeypatch):
    seen: dict = {}

    def fake_iter(params, config=None, **kwargs):
        seen["provider"] = params.provider
        seen["workdir"] = params.workdir
        seen["session"] = params.session
        yield StreamEvent(type="trailer", session=params.session, returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_iter)
    envelope = _abi_envelope(
        "turn.submit",
        {
            "session_id": "ses-public",
            "input": {
                "text": "public input",
                "_klanker_legacy": {
                    "provider": "not-a-real-provider",
                    "workdir": "C:/evil",
                    "session": "ses-hidden-override",
                },
            },
        },
        session_id="ses-public",
    )
    status, response = _json(kernel_server, "POST", "/v1/abi/call", obj=envelope)
    assert status == 200, response
    assert response["ok"] is True
    assert seen == {"provider": "", "workdir": "", "session": "ses-public"}


def test_legacy_empty_workspace_resolves_kernel_scope_without_rewriting_engine_params(kernel_server, monkeypatch):
    seen: dict = {}

    def fake_iter(params, config=None, **kwargs):
        seen["workspace"] = params.workspace
        yield StreamEvent(type="trailer", session=params.session, returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream", fake_iter)
    response = _open(
        kernel_server,
        "POST",
        "/v1/stream",
        obj={"text": "no workspace", "session": "ses-no-ws"},
    )
    body = response.read().decode("utf-8")
    assert response.status == 200, body
    # The kernel has a mandatory scope, but the legacy engine input remains
    # exactly the client-supplied empty workspace rather than a rewritten one.
    assert seen["workspace"] == ""
    rows = kernel_for_host(kernel_server["host"]).turns.list()
    assert rows and rows[0]["workspace_id"] == "ws-test"


def test_stream_attachments_reach_kernel_legacy_params(kernel_server, monkeypatch):
    seen: dict = {}

    def fake_iter(params, config=None, **kwargs):
        seen["attachments"] = tuple(params.attachments or ())
        seen["message"] = params.message
        yield StreamEvent(type="delta", text="attachment answer")
        yield StreamEvent(type="trailer", session=params.session, returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream", fake_iter)
    response = _open(
        kernel_server,
        "POST",
        "/v1/stream",
        obj={
            "text": "read this",
            "workspace": "ws-test",
            "session": "ses-attach",
            "attachments": [{"name": "note.txt", "mime": "text/plain", "data": "aGVsbG8="}],
        },
    )
    body = response.read().decode("utf-8")
    assert response.status == 200, body
    assert len(seen["attachments"]) == 1
    assert seen["message"] == "read this"
    assert '"text": "attachment answer"' in body


def test_unary_turn_and_stream_preserve_legacy_wire_shapes(kernel_server, monkeypatch):
    import agents_relay.loop_client as loop_client

    calls = {}

    def fake_unary(**kwargs):
        calls.update(kwargs)
        return loop_client.LoopTurnResult(
            reply=" unary reply ",
            session="ses-unary",
            user_id="u1",
            alias="alias",
            returncode=0,
            stderr="",
            reactions=(),
        )

    monkeypatch.setattr(loop_client, "run_loop_turn", fake_unary)
    status, payload = _json(
        kernel_server,
        "POST",
        "/v1/turn",
        obj={
            "text": "hello",
            "session": "ses-unary",
            "workspace": "ws-test",
            "provider": "p",
            "model": "m",
            "workdir": "C:/tmp",
        },
    )
    assert status == 200
    assert payload["reply"] == " unary reply "
    assert payload["session"] == "ses-unary"
    assert payload["user_id"] == "u1"
    assert payload["returncode"] == 0
    assert calls["provider"] == "p"
    assert calls["model"] == "m"
    assert calls["workdir"] == "C:/tmp"
    assert calls["session"] == "ses-unary"

    def fake_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        yield StreamEvent(type="status", text="hidden from /v1/stream")
        yield StreamEvent(type="delta", text="streamed")
        yield StreamEvent(type="trailer", session="ses-stream", user_id="u2", alias="", returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream", fake_stream)
    response = _open(
        kernel_server,
        "POST",
        "/v1/stream",
        obj={"text": "hello", "session": "ses-stream", "workspace": "ws-test"},
    )
    assert response.status == 200
    frames = _sse_frames(response.read().decode("utf-8"))
    assert [frame["type"] for frame in frames] == ["delta", "trailer"]
    assert frames[0]["text"] == "streamed"
    assert frames[1]["session"] == "ses-stream"


def test_runs_attach_replays_kernel_projected_chat_run(kernel_server, monkeypatch):
    def fake_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        yield StreamEvent(type="delta", text="part1 ")
        yield StreamEvent(type="delta", text="part2")
        yield StreamEvent(type="trailer", session="ses-att", user_id="u", alias="", returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_stream)
    response = _open(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={"text": "hi", "run": "r-att", "session": "ses-att", "workspace": "ws-test"},
    )
    assert response.status == 200
    response.read()

    query = urllib.parse.urlencode({"run": "r-att", "session": "ses-att", "workspace": "ws-test"})
    attach = _open(kernel_server, "GET", f"/v1/runs/stream?{query}")
    assert attach.status == 200
    frames = _sse_frames(attach.read().decode("utf-8"))
    assert frames[0]["type"] == "attach"
    assert frames[0]["run"] == "r-att"
    assert frames[0]["meta"]["session"] == "ses-att"
    assert [frame["type"] for frame in frames[1:]] == ["start", "delta", "delta", "trailer"]
    assert "".join(frame.get("text", "") for frame in frames[1:] if frame["type"] == "delta") == "part1 part2"
    assert frames[-1]["session"] == "ses-att"


def test_unary_failure_preserves_502_and_payload(kernel_server, monkeypatch):
    import agents_relay.loop_client as loop_client

    def fake_unary(**kwargs):
        return loop_client.LoopTurnResult(
            reply="partial failure",
            session="ses-fail",
            user_id="u1",
            alias="",
            returncode=3,
            stderr="boom",
            reactions=(),
        )

    monkeypatch.setattr(loop_client, "run_loop_turn", fake_unary)
    status, payload = _json(
        kernel_server,
        "POST",
        "/v1/turn",
        obj={"text": "hello", "session": "ses-fail", "workspace": "ws-test"},
    )
    assert status == 502
    assert payload["reply"] == "partial failure"
    assert payload["session"] == "ses-fail"
    assert payload["returncode"] == 3


def test_outer_lease_conflict_and_release_order_are_preserved(kernel_server, monkeypatch):
    from klanker import remote_dispatch as rd

    monkeypatch.setattr(adapter, "turn_lease_hook", rd.turn_lease_guard, raising=False)
    monkeypatch.setattr(adapter, "turn_lease_release_hook", rd.turn_lease_release, raising=False)
    monkeypatch.setattr(web_mod, "run_done_hook", rd.run_done_release, raising=False)

    started = threading.Event()

    def fake_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        started.set()
        while not (cancel is not None and cancel.wait(0.01)):
            pass
        if False:
            yield StreamEvent(type="delta", text="unreachable")

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", fake_stream)
    first = {}

    def consume_first():
        response = _open(
            kernel_server,
            "POST",
            "/v1/chat/stream",
            obj={"text": "hold", "run": "r-lease", "session": "s-lease", "workspace": "ws-test"},
        )
        first["status"] = response.status
        first["body"] = response.read().decode("utf-8")

    worker = threading.Thread(target=consume_first, daemon=True)
    worker.start()
    assert started.wait(3)

    status, conflict = _json(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={"text": "second", "run": "r-conflict", "session": "s-lease", "workspace": "ws-test"},
    )
    assert status == 409
    assert conflict["error"] == "lease_held"
    assert conflict["run_id"] == "r-lease"

    # The same outer lease is visible to a public ABI submit: there is no
    # parallel lock namespace that would let the two surfaces double-run.
    status, abi_conflict = _json(
        kernel_server,
        "POST",
        "/v1/abi/call",
        obj=_abi_envelope(
            "turn.submit",
            {"session_id": "s-lease", "input": {"text": "abi second"}},
            session_id="s-lease",
        ),
    )
    assert status == 409
    assert abi_conflict["error"]["code"] == "lease_conflict"
    assert abi_conflict["error"]["details"]["holder_operation_id"] == "r-lease"

    status, stopped = _json(
        kernel_server,
        "POST",
        "/v1/chat/stop",
        obj={"run": "r-lease", "workspace": "ws-test"},
    )
    assert status == 200
    assert stopped["stopped"] == ["r-lease"]
    worker.join(timeout=5)
    assert not worker.is_alive()

    # Reverse direction: an ABI-held lease is visible to the legacy outer
    # guard with the ABI operation id as the holding run id.
    status, abi_started = _json(
        kernel_server,
        "POST",
        "/v1/abi/call",
        obj=_abi_envelope(
            "turn.submit",
            {"session_id": "s-lease", "input": {"text": "abi hold"}},
            session_id="s-lease",
        ),
    )
    assert status == 200, abi_started
    abi_turn_id = abi_started["result"]["turn_id"]
    abi_operation_id = abi_started["result"]["operation_id"]
    status, legacy_conflict = _json(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={"text": "legacy second", "run": "r-legacy-conflict", "session": "s-lease", "workspace": "ws-test"},
    )
    assert status == 409
    assert legacy_conflict["error"] == "lease_held"
    assert legacy_conflict["run_id"] == abi_operation_id
    status, abi_cancel = _json(
        kernel_server,
        "POST",
        "/v1/abi/call",
        obj=_abi_envelope("turn.cancel", {"turn_id": abi_turn_id}),
    )
    assert status == 200
    assert abi_cancel["result"]["cancelled"] is True
    kernel = kernel_for_host(kernel_server["host"])
    _wait_for(
        lambda: kernel.turns.peek(abi_turn_id).get("status") == "cancelled",
        message="ABI lease-holding turn did not settle cancelled",
    )
    _wait_for(
        lambda: rd._HELD.get(("ws-test", "s-lease")) is None,
        message="ABI cancellation did not release the shared lease",
    )

    def quick_stream(params, config, *, timeout_sec=900, cancel=None, on_pid=None, run_id=None):
        yield StreamEvent(type="trailer", session="s-lease", returncode=0)

    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", quick_stream)
    response = _open(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={"text": "after", "run": "r-after-lease", "session": "s-lease", "workspace": "ws-test"},
    )
    assert response.status == 200
    response.read()


def test_escape_hatch_restores_legacy_chat_driver(kernel_server, monkeypatch):
    monkeypatch.setenv("KLANKER_ABI_TURNS", "0")

    def fake_legacy_stream(params, config, *, cancel=None, on_pid=None, run_id=None):
        yield StreamEvent(type="delta", text="legacy")
        yield StreamEvent(type="trailer", session="ses-escape", returncode=0)

    # The escape hatch intentionally uses web.py's legacy driver, whose oracle
    # patch point is agents_relay.web.iter_loop_stream_live.
    monkeypatch.setattr(web_mod, "iter_loop_stream_live", fake_legacy_stream)
    monkeypatch.setattr(turn_mod, "iter_loop_stream_live", lambda *a, **k: (_ for _ in ()).throw(AssertionError("kernel engine used")))

    response = _open(
        kernel_server,
        "POST",
        "/v1/chat/stream",
        obj={"text": "hi", "run": "r-escape", "session": "ses-escape", "workspace": "ws-test"},
    )
    assert response.status == 200
    frames = _sse_frames(response.read().decode("utf-8"))
    assert [frame["type"] for frame in frames] == ["start", "delta", "trailer"]
    assert frames[1]["text"] == "legacy"


def test_stop_hook_session_filter_scopes_workspace_sweep(monkeypatch):
    from klanker import legacy_turns

    records = [
        {"turn_id": "t-job", "operation_id": "op-job", "workspace_id": "ws-test", "session_id": "job-1"},
        {"turn_id": "t-other", "operation_id": "op-other", "workspace_id": "ws-test", "session_id": "chat-1"},
    ]
    cancelled = []

    class Turns:
        def list(self, running_only=True):
            assert running_only is True
            return records

    class Kernel:
        turns = Turns()

        def invoke(self, envelope, **_kwargs):
            assert envelope["verb"] == "turn.cancel"
            cancelled.append(envelope["params"]["turn_id"])
            return {"ok": True, "result": {"cancelled": True}}

    monkeypatch.setattr(legacy_turns, "_kernel_for", lambda _handler: Kernel())
    monkeypatch.setattr(legacy_turns, "_kernel_active_entries", lambda: {})
    stopped = legacy_turns.web_turn_stop_hook(
        {"workspace": "ws-test", "session": "job-1", "run": "job-1"}, object())
    assert cancelled == ["t-job"]
    assert stopped == ["op-job"]
