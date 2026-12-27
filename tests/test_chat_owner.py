"""One owner per chat: derived for old chats, claimed by the first turn."""
from __future__ import annotations

import json

import pytest
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt, msgsync, ownership
from klanker import remote_dispatch as rd
from klanker.session import bind_session, session_bind_gate, session_view

SID = "ses_owner1"
PEER = "host_" + "b" * 32


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.delenv("KLANKER_CHAT_OWNER", raising=False)
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.create("w1")
    (host.dir / "clients").mkdir(parents=True, exist_ok=True)
    (host.dir / "clients" / "hubs.json").write_text(
        json.dumps({"hubs": {"h1": {"device_id": "dev-self",
                                    "hub_url": "http://hub"}}}),
        encoding="utf-8")
    monkeypatch.setenv("AGENTS_WORKSPACE", "w1")
    monkeypatch.setattr(rd, "_connected_channel_devices", lambda: None)
    monkeypatch.setattr(ownership, "owner_uid", lambda *_a, **_k: "u_1")
    monkeypatch.setattr(ownership, "read_user_devices", lambda *_a, **_k: [
        {"device_id": "dev-new", "status": "active"}])
    monkeypatch.setattr(ownership, "list_user_machines", lambda *_a, **_k: [
        {"host_id": PEER, "credential_ids": ["dev-old", "dev-new"],
         "device_id": "dev-old", "status": "active"},
        {"host_id": "host_gone", "credential_ids": ["dev-gone"],
         "device_id": "dev-gone", "status": "revoked"},
        {"host_id": "host_me", "credential_ids": ["dev-replaced"],
         "device_id": "dev-self", "status": "active", "is_self": True},
    ])
    return host.workspace("w1")


def _store(ws):
    return connect(ws.dir / "store.db", check_same_thread=False)


def _message(ws, node, ts="2026-01-01T00:00:00Z", text="hi"):
    conn = _store(ws)
    try:
        msgsync.ensure_domain(conn)
        origin = msgsync.actor("proj", node, SID)
        e = msgsync.message_entity(SID, ts, "user", text)
        msgsync.ingest(
            conn, origin, msgsync.next_seq(conn, origin),
            f"{1_767_225_600_000 + len(text):013d}.00000.{node}",
            [(e, "msg:session", SID, True), (e, "msg:role", "user", True),
             (e, "msg:text", text, True), (e, "msg:ts", ts, True),
             (e, "msg:host", node, True)])
    finally:
        conn.close()


def _host(ws):
    conn = _store(ws)
    try:
        return session_view(conn, SID)["host"]
    finally:
        conn.close()


def _run_turn(ws):
    body = {"session": SID, "workspace": "w1", "run": "r1"}
    assert rd.turn_lease_guard(None, body, {}) is None
    rd.turn_lease_release(body, {})


def test_old_chat_belongs_to_the_machine_of_its_last_message(ws):
    _message(ws, "host_me")
    _message(ws, PEER, ts="2026-01-02T00:00:00Z", text="later")
    assert rd._resolve_target(SID, "w1") == "dev-new"


@pytest.mark.parametrize("node", ["host_stranger", "host_gone"])
def test_unknown_or_revoked_machine_never_owns_a_chat(ws, node):
    _message(ws, node)
    assert rd._resolve_target(SID, "w1") == ""


def test_reads_do_not_follow_the_derived_owner(ws, monkeypatch):
    monkeypatch.setattr(rd, "_active_lease", lambda *_a: {})
    _message(ws, PEER)
    assert rd._resolve_query_target(SID, "w1") == ""


def test_switch_turns_owner_off(ws, monkeypatch):
    monkeypatch.setenv("KLANKER_CHAT_OWNER", "0")
    _message(ws, PEER)
    assert rd._resolve_target(SID, "w1") == ""
    rd._claim_session(ws, SID)
    assert _host(ws) == ""


def test_first_turn_claims_and_later_turns_keep_the_owner(ws, monkeypatch):
    monkeypatch.setattr(rd, "_hub_lease_call", lambda *_a, **_k: {})
    _run_turn(ws)
    assert _host(ws) == "dev-self"
    conn = _store(ws)
    try:
        bind_session(conn, SID, "dev-new")
    finally:
        conn.close()
    _run_turn(ws)
    assert _host(ws) == "dev-new"


def test_shared_workspace_keeps_actor_routing(ws, monkeypatch):
    monkeypatch.setattr(type(ws), "is_shared", lambda _self: True)
    _message(ws, PEER)
    assert rd._resolve_target(SID, "w1") == ""
    rd._claim_session(ws, SID)
    assert _host(ws) == ""


def test_replaced_pairing_of_this_computer_is_still_this_computer(ws):
    conn = _store(ws)
    try:
        bind_session(conn, SID, "dev-replaced")
    finally:
        conn.close()
    assert rd._resolve_target(SID, "w1") == "dev-self"
    assert session_bind_gate(SID, "git")["bound"] is True


def test_take_over_here_binds_the_answering_host(ws):
    conn = _store(ws)
    try:
        bind_session(conn, SID, "dev-new")
    finally:
        conn.close()
    assert mgmt.session_host_switch("w1", SID, "self")["host"] == "dev-self"
    assert _host(ws) == "dev-self"
    assert rd._resolve_target(SID, "w1") == "dev-self"


def test_claimed_chat_gets_its_worktree_at_the_first_coding_tool(
        ws, tmp_path, monkeypatch):
    import subprocess

    repo = tmp_path / "repo"
    repo.mkdir()
    for args in (["init", "-q"],
                 ["-c", "user.name=t", "-c", "user.email=t@example.com",
                  "commit", "-q", "--allow-empty", "-m", "init"]):
        subprocess.run(["git", "-C", str(repo), *args], check=True)
    monkeypatch.setenv("KLANKER_WORKTREE_DIR", str(tmp_path / "wt"))
    monkeypatch.setenv("AGENTS_WORKDIR", str(repo))
    rd._claim_session(ws, SID)
    out = session_bind_gate(SID, "git")
    assert out["bound"] is True and out["workdir"]
    conn = _store(ws)
    try:
        view = session_view(conn, SID)
    finally:
        conn.close()
    assert (view["host"], view["repo"]) == ("dev-self", "repo")
    assert view["branch"]
