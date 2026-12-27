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


# -- one chat continued on two computers --------------------------------------

def _say(traces, role, text, ts):
    from agents_traces.models import TraceEvent
    from agents_traces.store import TraceStore

    TraceStore(traces).append(TraceEvent(
        session=SID, type="message", ts=ts, event_id=f"evt_{text}",
        origin_class="first_party", transport="local",
        sync_scope="workspace", metadata={"role": role, "content": text}))


def _texts(conn, sid=SID):
    return [m["text"] for m in msgsync.session_messages(conn, sid)]


@pytest.fixture
def pair(ws, tmp_path, monkeypatch):
    """This computer ("host_me") and a peer, linked by the real sync code."""
    from datetime import datetime, timedelta, timezone

    from klanker import wssync

    ws.host.update_workspace("w1", sync_policy="synced")
    monkeypatch.setattr(rd, "_hub_lease_snapshot", lambda: [])
    frames = []
    here = wssync.WsSync("w1", ws.dir, "host_me", "hub", lambda *_f: None)
    here.local_node = "host_me"
    peer_dir = tmp_path / "peer"
    peer = wssync.WsSync("w1", peer_dir, PEER, "host_me",
                         lambda kind, p: frames.append((kind, p)))
    now = datetime.now(timezone.utc)

    def at(seconds):
        return (now + timedelta(seconds=seconds)).isoformat()

    _say(ws.traces, "user", "together", at(-60))
    msgsync.project_traces(here.conn, ws.dir, traces_dir=ws.traces,
                           node="host_me", ws_id="w1")
    bind_session(here.conn, SID, "dev-self", node="host_me")

    def deliver():
        peer.drain()
        for kind, payload in frames:
            if kind == "op":
                here.on_op(payload)
        frames.clear()

    yield here, peer, at, deliver
    here.conn.close()
    peer.conn.close()


def test_own_part_of_a_taken_over_chat_becomes_a_chat(ws, pair, monkeypatch):
    here, peer, at, deliver = pair
    announced = []
    monkeypatch.setattr("klanker.fork.announce_branch",
                        lambda _ws, sid, title: announced.append((sid, title)))
    # The peer takes over; both computers go on writing without contact.
    msgsync.ensure_domain(peer.conn)
    bind_session(peer.conn, SID, "dev-new", node=PEER)
    _say(peer.ws_dir / "traces", "user", "peer", at(1))
    msgsync.project_traces(peer.conn, peer.ws_dir, node=PEER, ws_id="w1")
    _say(ws.traces, "user", "mine", at(0.5))
    _say(ws.traces, "assistant", "answer", at(0.6))
    deliver()
    assert list(here._takeovers) == [SID]
    # The turn that ran during the takeover answers after it was learned.
    _say(ws.traces, "assistant", "late answer", at(2))

    here.settle_takeovers()
    from klanker.fork import BRANCH_NOTE

    assert _texts(here.conn) == ["together", BRANCH_NOTE, "peer"]
    (branch, title), = announced
    assert title == "together"
    assert _texts(here.conn, branch) == ["together", "mine", "answer", "late answer"]
    assert session_view(here.conn, branch)["host"] == "dev-self"
    assert session_view(here.conn, SID)["host"] == "dev-new"

    here._takeovers = {SID: at(2)}
    here.settle_takeovers()
    assert len(announced) == 1


def test_takeover_is_settled_after_a_restart(ws, pair):
    from klanker import wssync

    here, peer, _at, deliver = pair
    msgsync.ensure_domain(peer.conn)
    bind_session(peer.conn, SID, "dev-new", node=PEER)
    deliver()
    again = wssync.WsSync("w1", ws.dir, "host_me", "hub", lambda *_f: None)
    try:
        assert list(again._takeovers) == [SID]
        again.settle_takeovers()
    finally:
        again.conn.close()
    after = wssync.WsSync("w1", ws.dir, "host_me", "hub", lambda *_f: None)
    assert after._takeovers == {}
    after.conn.close()


def test_a_copy_cut_short_is_finished_not_repeated(ws, pair):
    from agents_traces.store import TraceStore

    from klanker.fork import fork_session

    _here, _peer, at, _deliver = pair
    _say(ws.traces, "assistant", "second", at(-59))
    fork_session(SID, "ses_fork_half", ws=ws, through_message=1)
    fork_session(SID, "ses_fork_half", ws=ws)
    fork_session(SID, "ses_fork_half", ws=ws)
    events = TraceStore(ws.traces).get_events_for_session("ses_fork_half")
    assert [e.metadata["content"] for e in events] == ["together", "second"]


def test_takeover_without_own_messages_changes_nothing(ws, pair):
    here, peer, _at, deliver = pair
    msgsync.ensure_domain(peer.conn)
    bind_session(peer.conn, SID, "dev-new", node=PEER)
    deliver()
    here.settle_takeovers()
    assert _texts(here.conn) == ["together"]
    assert msgsync.list_sessions(here.conn) == [SID]


def test_running_turn_postpones_the_branch(ws, pair, monkeypatch):
    here, _peer, at, _deliver = pair
    here._takeovers = {SID: at(0)}
    monkeypatch.setattr(rd, "_active_lease",
                        lambda *_a: {"holder": "dev-self"})
    here.settle_takeovers()
    assert SID in here._takeovers


def test_fork_includes_messages_written_on_another_computer(ws, pair):
    from agents_relay.storeproj import union_events

    from klanker.fork import fork_session

    here, peer, at, deliver = pair
    _say(peer.ws_dir / "traces", "assistant", "from-peer", at(1))
    msgsync.project_traces(peer.conn, peer.ws_dir, node=PEER, ws_id="w1")
    deliver()
    sid = fork_session(SID, ws=ws.host.workspace("w1"))
    from agents_traces.store import TraceStore

    rows = [e.to_dict() for e in
            TraceStore(ws.traces).get_events_for_session(sid)]
    assert [r["metadata"]["content"] for r in union_events(ws, sid, rows)] \
        == ["together", "from-peer"]


def test_unreadable_store_refuses_instead_of_guessing(ws, monkeypatch):
    def broken(*_a, **_k):
        raise RuntimeError("database is locked")

    (ws.dir / "store.db").touch()
    monkeypatch.setattr(msgsync, "session_messages", broken)
    with pytest.raises(RuntimeError):
        rd._resolve_target(SID, "w1")
