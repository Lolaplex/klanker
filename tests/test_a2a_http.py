"""Wave-0 signed inter-persona A2A HTTP API contract."""
import json

import pytest
from agents_keys.store import load, mint, sodium_secret_bytes
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt
from klanker.a2a_dispatch import dispatch_one
from klanker.a2a_ops import create_a2a_message
from klanker.a2a_store import _msg_envelope
from klanker.store_domains import ensure_domains


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    row = host.create("w1")
    mint("device")
    return row


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


class H:
    def __init__(self, path, *, method_body=None, ctx=None):
        self.path = path
        self.relay_secret = "sec"
        self._body = method_body if method_body is not None else {}
        self._ctx = ctx or {"kind": "admin"}
        self.error = None
        self.json_body = None

    def _auth_ctx(self):
        return self._ctx

    def _read_json(self):
        return self._body

    def _write_json(self, payload, status):
        self.json_body = (status, payload)

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def call(h, method):
    assert mgmt._dispatch(h, method) is True
    return h


def device_key():
    key, did, _path = load("device")
    return sodium_secret_bytes(key), did


def test_the_threads_say_whether_agents_answer(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    for value, answers in (("1", True), ("0", False)):
        monkeypatch.setenv("KLANKER_A2A_DISPATCH", value)
        h = call(H("/v1/workspaces/w1/a2a/threads"), "GET")
        assert h.json_body[1]["answers"] is answers


def test_a2a_http_auth_fail_closed_and_ws_member_gate(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)
    h = call(H("/v1/workspaces/w1/a2a/threads"), "GET")
    assert h.error[0] == 401

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    foreign = {"kind": "device", "role": "ws_member", "device_id": "dev-g", "allowlist": ["other"]}
    h = call(H("/v1/workspaces/w1/a2a/threads", ctx=foreign), "GET")
    assert h.error[0] == 403
    assert "workspace not in allowlist" in h.error[1]

    member = {"kind": "device", "role": "ws_member", "device_id": "dev-g", "allowlist": ["w1"]}
    h = call(H("/v1/workspaces/w1/a2a/threads", ctx=member), "GET")
    assert h.error is None
    assert h.json_body[0] == 200

    client = {"kind": "device", "role": "client", "device_id": "dev-c"}
    h = call(H("/v1/workspaces/w1/a2a/threads", ctx=client), "GET")
    assert h.error[0] == 403


@pytest.mark.usefixtures("authed")
def test_post_message_signs_envelope_and_threads_list_annotations(ws):
    h = call(H(
        "/v1/workspaces/w1/a2a/messages",
        method_body={"to_persona": "beta", "body": "hello beta", "from_persona": "default"},
    ), "POST")
    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["ok"] is True and payload["created"] is True
    assert payload["message_id"].startswith("msg-")
    assert payload["conversation_id"].startswith("conv-")

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        env = _msg_envelope(conn, payload["message_id"])
        _secret, did = device_key()
        assert env is not None
        assert env["auth"]["signer"] == did
        assert env["from"]["did"] == did
        assert env["from"]["persona"] == "default"
        assert env["to"]["persona"] == "beta"
        assert env["payload"]["text"] == "hello beta"
    finally:
        conn.close()

    h = call(H("/v1/workspaces/w1/a2a/threads"), "GET")
    status, payload = h.json_body
    assert status == 200
    assert payload["ok"] is True
    assert payload["workspace"] == "w1"
    assert payload["paused"] is False
    assert len(payload["threads"]) == 1
    thread = payload["threads"][0]
    assert thread["conversation_id"] == env["conversation_id"]
    assert thread["status"] == "pending"
    assert thread["attempts"] == 0
    assert thread["error"] == ""
    assert thread["paused"] is False
    assert thread["dead_letter_count"] == 0
    assert [m["message_id"] for m in thread["messages"]] == [env["message_id"]]
    assert thread["messages"][0]["claim_state"] == "pending"


@pytest.mark.usefixtures("authed")
def test_post_parented_reply_groups_chronologically(ws):
    root = call(H(
        "/v1/workspaces/w1/a2a/messages",
        method_body={"to_persona": "beta", "body": "question"},
    ), "POST").json_body[1]
    reply = call(H(
        "/v1/workspaces/w1/a2a/messages",
        method_body={
            "to_persona": "default",
            "body": "answer",
            "from_persona": "beta",
            "parent_message_id": root["message_id"],
            "kind": "reply",
        },
    ), "POST").json_body[1]
    assert reply["conversation_id"] == root["conversation_id"]

    h = call(H("/v1/workspaces/w1/a2a/threads"), "GET")
    thread = h.json_body[1]["threads"][0]
    assert len(thread["messages"]) == 2
    assert thread["messages"][0]["message_id"] == root["message_id"]
    assert thread["messages"][1]["message_id"] == reply["message_id"]
    assert thread["messages"][1]["parent_message_id"] == root["message_id"]
    assert thread["messages"][1]["hop_count"] == 1


@pytest.mark.usefixtures("authed")
def test_retry_dead_letter_mints_new_pending_message_and_rejects_bad_states(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    try:
        made = create_a2a_message(conn, ws, to_persona="beta", body="retry me")
        env = made["envelope"]
        secret, did = device_key()

        def fail(*_args):
            raise RuntimeError("boom")

        out = dispatch_one(
            conn,
            env,
            executor=fail,
            claimer_device_id="dev-local",
            claimer_secret=secret,
            claimer_did=did,
            lease_ttl=30,
            max_attempts=1,
        )
        assert out["status"] == "dead_letter"
    finally:
        conn.close()

    h = call(H("/v1/workspaces/w1/a2a/retry", method_body={"message_id": env["message_id"]}), "POST")
    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["retry_of"] == env["message_id"]
    assert payload["message_id"] != env["message_id"]

    h = call(H("/v1/workspaces/w1/a2a/threads"), "GET")
    thread = h.json_body[1]["threads"][0]
    assert thread["dead_letter_count"] == 1
    states = {m["message_id"]: m["claim_state"] for m in thread["messages"]}
    assert states[env["message_id"]] == "dead_letter"
    assert states[payload["message_id"]] == "pending"

    h = call(H("/v1/workspaces/w1/a2a/retry", method_body={"message_id": payload["message_id"]}), "POST")
    assert h.error[0] == 409
    h = call(H("/v1/workspaces/w1/a2a/retry", method_body={"message_id": "missing"}), "POST")
    assert h.error[0] == 404


@pytest.mark.usefixtures("authed")
def test_pause_workspace_and_conversation_roundtrip(ws):
    made = create_a2a_message(_connect := connect(ws.dir / "store.db", check_same_thread=False), ws, to_persona="beta", body="pause me")
    _connect.close()
    conv = made["conversation_id"]

    h = call(H("/v1/workspaces/w1/a2a/pause", method_body={"paused": True}), "POST")
    assert h.json_body[0] == 200
    assert h.json_body[1]["paused"] is True
    h = call(H("/v1/workspaces/w1/a2a/pause"), "GET")
    assert h.json_body[1]["paused"] is True

    h = call(H("/v1/workspaces/w1/a2a/pause", method_body={"paused": True, "conversation_id": conv}), "POST")
    assert h.json_body[1]["conversation_id"] == conv
    h = call(H("/v1/workspaces/w1/a2a/pause", method_body={"paused": False}), "POST")
    assert h.json_body[1]["paused"] is False
    h = call(H(f"/v1/workspaces/w1/a2a/pause?conversation_id={conv}"), "GET")
    assert h.json_body[1]["paused"] is True
    assert h.json_body[1]["conversation_id"] == conv

    h = call(H("/v1/workspaces/w1/a2a/threads"), "GET")
    assert h.json_body[1]["paused"] is False
    assert h.json_body[1]["threads"][0]["paused"] is True

    h = call(H(f"/v1/workspaces/w1/a2a/pause?conversation_id={conv}", method_body={"paused": False, "conversation_id": conv}), "POST")
    assert h.json_body[1]["paused"] is False


@pytest.mark.usefixtures("authed")
def test_fail_closed_error_paths(ws):
    h = call(H("/v1/workspaces/w1/a2a/messages", method_body={"to_persona": "beta", "body": ""}), "POST")
    assert h.error[0] == 400
    h = call(H("/v1/workspaces/w1/a2a/messages", method_body={"to_persona": "beta", "body": "x", "kind": "bogus"}), "POST")
    assert h.error[0] == 400
    h = call(H("/v1/workspaces/no-such/a2a/threads"), "GET")
    assert h.error[0] == 404
    h = call(H("/v1/workspaces/w1/a2a/messages"), "GET")
    assert h.error[0] == 405
    h = call(H("/v1/workspaces/w1/a2a/pause", method_body={"conversation_id": "c"}), "POST")
    assert h.error[0] == 400
    h = call(H("/v1/workspaces/w1/a2a/unknown"), "GET")
    assert h.error[0] == 404
