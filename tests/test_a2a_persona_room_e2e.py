"""Real-entrypoint E2E tests for a2a-persona-room shared session wiring.

Exercises ``create_a2a_message`` -> ``dispatch_one`` ->
``make_loop_turn_executor`` -> real ``runner.loop`` turns against a local
OpenAI-compatible SSE stub, verifying:
- >=2 turns each direction (even across separate root ``conv-*`` threads)
  resolve to ONE shared ``ses_*`` bound to ``a2a:<A>:<B>``,
- each participant's live LLM prompt context contains the other participant's
  prior turns,
- ``msgsync.project_traces`` projects ``msg:user_name`` per sender,
- distinct persona pairs stay isolated in distinct ``ses_*`` sessions,
- delegated specialist jobs still keep their per-job ``a2a-<task>`` pin.
"""
from __future__ import annotations

import http.server
import json
import socketserver
import sys
import threading
import time
from typing import Any

import pytest
from agents_keys.store import load as load_key, mint
from agents_relay.devicekeys import DEVICE_KEY_SLUG
from agents_store.db import connect
from agents_traces.assemble import assemble_messages
from agents_traces.identity import SessionStore
from agents_traces.store import TraceStore
from agents_workspace import Host

from klanker.a2a_room import resolve_a2a_room_session
from klanker.a2a_dispatch import dispatch_one, make_loop_turn_executor
from klanker.a2a_ops import _msg_envelope, create_a2a_message
from klanker.msgsync import project_traces
from klanker.store_domains import ensure_domains


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _start_llm_stub():
    recorded: list[dict[str, Any]] = []
    lock = threading.Lock()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            msgs = body.get("messages") or []
            with lock:
                turn_no = len(recorded) + 1
                recorded.append({"turn": turn_no, "messages": msgs})
            reply = f"ACK_TURN_{turn_no}"
            model = str(body.get("model") or "gpt-4o-mini")
            if body.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                for chunk in (
                    {"id": f"c-{turn_no}", "object": "chat.completion.chunk", "model": model,
                     "choices": [{"index": 0, "delta": {"role": "assistant", "content": reply}, "finish_reason": None}]},
                    {"id": f"c-{turn_no}", "object": "chat.completion.chunk", "model": model,
                     "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                     "usage": {"prompt_tokens": 20, "completion_tokens": 5, "total_tokens": 25}},
                ):
                    self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode("utf-8"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            else:
                data = json.dumps({
                    "id": f"c-{turn_no}",
                    "object": "chat.completion",
                    "model": model,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

    srv = _ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, port, recorded


@pytest.fixture
def a2a_env(tmp_path, monkeypatch):
    srv, port, recorded = _start_llm_stub()
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    monkeypatch.setenv("LOOP_CMD", f"{sys.executable} -m klanker.turn")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("OPENAI_BASE_URL", f"http://127.0.0.1:{port}/v1")
    monkeypatch.setenv("OPENAI_MODEL", "gpt-4o-mini")

    host = Host.from_env()
    ws = host.create("w1", label="w1")
    for name in ("ada", "bob", "cleo"):
        folder = ws.personas / name
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "persona.json").write_text(
            json.dumps({"id": name, "name": name, "provider": "openai", "model": "gpt-4o-mini"}),
            encoding="utf-8",
        )
    mint(DEVICE_KEY_SLUG)
    key, did, _path = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    try:
        yield {
            "host": host,
            "ws": ws,
            "conn": conn,
            "secret": secret,
            "did": did,
            "device_id": str(host.host_id()),
            "recorded": recorded,
        }
    finally:
        conn.close()
        srv.shutdown()
        srv.server_close()


def _send_and_dispatch(env: dict[str, Any], *, sender: str, target: str, text: str) -> dict[str, Any]:
    created = create_a2a_message(
        env["conn"],
        env["ws"],
        from_persona=sender,
        to_persona=target,
        body=text,
        emit=False,
    )
    envelope = _msg_envelope(env["conn"], created["message_id"])
    assert envelope is not None
    executor = make_loop_turn_executor(workspace="w1", timeout_sec=60)
    res = dispatch_one(
        env["conn"],
        envelope,
        claimer_secret=env["secret"],
        claimer_did=env["did"],
        claimer_device_id=env["device_id"],
        executor=executor,
        now=time.time(),
    )
    assert res["status"] == "done", res
    return res


def _prompt_blob(messages: list[dict[str, Any]]) -> str:
    return "\n".join(str(m.get("content") or "") for m in messages)


def test_bidirectional_a2a_turns_share_one_session_context_and_user_name(a2a_env):
    # Four independent root messages (>=2 each direction) — distinct conv-*
    # thread ids, proving pair-keying binds them to one shared room session.
    _send_and_dispatch(a2a_env, sender="ada", target="bob", text="ALPHA_TOKEN_1: check cache")
    _send_and_dispatch(a2a_env, sender="bob", target="ada", text="BETA_TOKEN_2: cache ok, check retry")
    _send_and_dispatch(a2a_env, sender="ada", target="bob", text="GAMMA_TOKEN_3: retry updated")
    _send_and_dispatch(a2a_env, sender="bob", target="ada", text="DELTA_TOKEN_4: final signoff")

    ws = a2a_env["ws"]
    pair_sessions = [rec for rec in SessionStore(ws).list() if rec.conversation == "a2a:ada:bob"]
    assert len(pair_sessions) == 1
    shared_sid = pair_sessions[0].id
    assert shared_sid.startswith("ses_")

    # Verify BOTH participants received the other participant's prior turns in
    # their actual LLM prompt context.
    recorded = a2a_env["recorded"]
    assert len(recorded) == 4
    turn2_ctx = _prompt_blob(recorded[1]["messages"])
    turn3_ctx = _prompt_blob(recorded[2]["messages"])
    turn4_ctx = _prompt_blob(recorded[3]["messages"])
    assert "ALPHA_TOKEN_1" in turn2_ctx, "ada's turn 1 missing from bob->ada turn 2 context"
    assert "ALPHA_TOKEN_1" in turn3_ctx and "BETA_TOKEN_2" in turn3_ctx, "prior turns missing from turn 3"
    assert "ALPHA_TOKEN_1" in turn4_ctx and "BETA_TOKEN_2" in turn4_ctx and "GAMMA_TOKEN_3" in turn4_ctx

    # Verify assemble_messages on the shared session includes all 4 turns.
    assembled = assemble_messages(shared_sid, store=TraceStore(ws.traces))
    assembled_blob = _prompt_blob(assembled)
    for token in ("ALPHA_TOKEN_1", "BETA_TOKEN_2", "GAMMA_TOKEN_3", "DELTA_TOKEN_4"):
        assert token in assembled_blob

    # Verify msgsync projects msg:user_name for both senders into store.db.
    project_traces(a2a_env["conn"], ws.dir, ws_id="w1")
    user_names = {
        str(val)
        for (val,) in a2a_env["conn"].execute(
            "SELECT v FROM v_current WHERE a = 'msg:user_name'"
        )
    }
    assert {"ada", "bob"}.issubset(user_names), f"missing sender msg:user_name: {user_names}"

    # Distinct persona pair gets its own isolated ses_* with zero bleed-over.
    _send_and_dispatch(a2a_env, sender="ada", target="cleo", text="CLEO_ISOLATION_TOKEN")
    cleo_sessions = [rec for rec in SessionStore(ws).list() if rec.conversation == "a2a:ada:cleo"]
    assert len(cleo_sessions) == 1
    assert cleo_sessions[0].id.startswith("ses_")
    assert cleo_sessions[0].id != shared_sid
    turn5_ctx = _prompt_blob(a2a_env["recorded"][4]["messages"])
    assert "CLEO_ISOLATION_TOKEN" in turn5_ctx
    assert "ALPHA_TOKEN_1" not in turn5_ctx


def test_delegated_turn_preserves_per_job_session_pin(monkeypatch):
    import agents_relay.loop_client as loop_client

    seen: dict[str, Any] = {}

    class Result:
        returncode, reply, stderr, session = 0, "done", "", "a2a-task-xyz"

    def fake_turn(**kwargs):
        seen.update(kwargs)
        return Result()

    monkeypatch.setattr(loop_client, "run_loop_turn", fake_turn)
    envelope = {
        "message_id": "msg-del-1",
        "conversation_id": "task-xyz",
        "from": {"persona": "main", "workspace": "w1"},
        "to": {"persona": "helper", "workspace": "w1"},
        "payload": {
            "text": "brief",
            "metadata": {"delegation": True, "task_id": "task-xyz", "mission_id": "m1"},
        },
    }
    out = make_loop_turn_executor(workspace="w1")(envelope, "brief", {})
    assert out["reply_text"] == "done"
    assert seen["session"] == "a2a-task-xyz"
    assert seen["conversation"] == "a2a:w1:task-xyz"
    assert seen["room_mode"] is True


def test_actor_still_forwarded_through_var_keyword_wrapper(monkeypatch):
    """Serve boots wrap run_loop_turn with (*args, **kwargs) in loop_governor_compat;
    non-delegated room turns must still forward actor for msg:user_name projection."""
    import agents_relay.loop_client as loop_client

    seen: dict[str, Any] = {}

    class Result:
        returncode, reply, stderr, session = 0, "ok", "", "ses_wrapped"

    def wrapped_turn(*_args, **kwargs):
        seen.update(kwargs)
        return Result()

    monkeypatch.setattr(loop_client, "run_loop_turn", wrapped_turn)
    envelope = {
        "message_id": "msg-room-1",
        "conversation_id": "conv-ephemeral",
        "from": {"persona": "ada", "workspace": "w1"},
        "to": {"persona": "bob", "workspace": "w1"},
        "payload": {"text": "hello"},
    }
    make_loop_turn_executor(workspace="w1")(envelope, "hello", {})
    assert seen["conversation"] == "a2a:ada:bob"
    assert seen["session"].startswith("ses_")
    assert seen["actor"]["display_name"] == seen["actor"]["username"] == "ada"

    # Personas of one person keep that person's memory; only a delegated
    # specialist works from the brief alone.
    assert seen["room_mode"] is False


def test_same_pair_in_two_workspaces_has_two_sessions(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    host = Host.from_env()
    one, two = (resolve_a2a_room_session(host.create(n, label=n), "ada", "bob") for n in ("w1", "w2"))
    assert one[0] == two[0] == "a2a:ada:bob"
    assert one[1] != two[1]
    # Without the workspace at hand the name alone gives the same session.
    assert resolve_a2a_room_session(None, "bob", "ada", workspace_id="w1") == one


def test_sender_stays_the_persona_when_the_owner_has_a_profile(a2a_env):
    memory = a2a_env["ws"].memory
    memory.mkdir(parents=True, exist_ok=True)
    (memory / "profile.md").write_text("# Profile\n\n## Who\n\n- Name: Olivia Owner\n", encoding="utf-8")
    from runner.user_profile import load_user_profile

    assert load_user_profile(a2a_env["ws"])["display"] == "Olivia Owner"
    _send_and_dispatch(a2a_env, sender="ada", target="bob", text="hello bob")
    project_traces(a2a_env["conn"], a2a_env["ws"].dir, ws_id="w1")
    names = {str(v) for (v,) in a2a_env["conn"].execute("SELECT v FROM v_current WHERE a = 'msg:user_name'")}
    assert "ada" in names
    assert "Olivia Owner" not in names
