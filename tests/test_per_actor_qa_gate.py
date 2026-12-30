"""QA Gate 1: cross-repo per-actor plane integration.

Uses the real agents-workspace workspace/host objects, agents-memory plane
resolution and indexing, klanker turn/memory-context wiring, usersync ACL,
in one end-to-end scenario.
"""

import json
import os
import sqlite3

import pytest


@pytest.fixture(autouse=True)
def _restore_environ():
    # apply_actor_plane_env mutates os.environ directly as the child-process
    # choke point; tests must not leak those mutations into later modules.
    before = dict(os.environ)
    yield
    os.environ.clear()
    os.environ.update(before)


def _setup(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from agents_workspace.members import write_members

    host = Host.from_env()
    owner = host.ensure_owner_user()
    alice = host.user("u_alice0000001").init()
    bob = host.user("u_bob000000001").init()
    ws = host.create("wshared")
    host.update_workspace("wshared", sync_policy="shared")
    ws = host.workspace("wshared")
    write_members(ws, [
        {"id": "dev-alice", "role": "member", "user_id": alice.id},
        {"id": "dev-bob", "role": "member", "user_id": bob.id},
    ])
    return host, ws, owner, alice, bob


def _docs(db_path):
    conn = sqlite3.connect(db_path)
    try:
        return "\n".join(str(r[0]) for r in conn.execute("SELECT text FROM parts"))
    finally:
        conn.close()


def test_cross_repo_actor_plane_memory_context_and_fail_closed_boundaries(tmp_path, monkeypatch):
    host, ws, _owner, alice, bob = _setup(monkeypatch, tmp_path)
    monkeypatch.setenv("AGENTS_WORKSPACE", ws.id)

    alice.memory.mkdir(parents=True, exist_ok=True)
    bob.memory.mkdir(parents=True, exist_ok=True)
    ws.memory.mkdir(parents=True, exist_ok=True)
    (bob.memory / "facts.md").write_text("- bob-canary-qag\n", encoding="utf-8")
    (ws.memory / "facts.md").write_text("- workspace-canary-qag\n", encoding="utf-8")

    from klanker.turn import apply_actor_plane_env

    actor = {"member_id": "dev-alice", "uid": alice.id}
    ctx = apply_actor_plane_env(ws, [
        "--actor-json", json.dumps(actor), "--session", "ses_qag"])
    assert ctx["uid"] == alice.id
    assert ctx["source"] == "local"

    from agents_memory.store import add_memory, memory_store, search_memory

    ms = memory_store()
    assert ms.user_plane is not None
    assert ms.user_plane.id == alice.id
    add_memory("alice-canary-qag", kind="fact", name="qa", scope="user")
    hits = search_memory("canary-qag", limit=20)
    blob = json.dumps(hits)
    assert "alice-canary-qag" in blob
    assert "workspace-canary-qag" in blob
    assert "bob-canary-qag" not in blob

    alice_db = alice.memory / ".index" / "search.sqlite"
    ws_db = ws.memory / ".index" / "search.sqlite"
    bob_db = bob.memory / ".index" / "search.sqlite"
    assert alice_db.is_file()
    assert ws_db.is_file()
    assert not bob_db.exists()
    assert "alice-canary-qag" in _docs(alice_db)
    assert "alice-canary-qag" not in _docs(ws_db)
    assert "bob-canary-qag" not in _docs(alice_db)
    assert "bob-canary-qag" not in _docs(ws_db)

    # The trace provenance is portable once projected into the synced store.
    from agents_store.db import connect
    from klanker.msgsync import project_traces

    conn = connect(ws.dir / "store.db")
    try:
        stats = project_traces(conn, ws.dir, node="qa-host")
        assert stats["projected"] >= 1
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'session:memory_context'",
            ("session:ses_qag",)).fetchone()
        projected = json.loads(row[0])
        assert projected["uid"] == alice.id
        assert projected["plane_dir"] == f"users/{alice.id}"
        assert str(alice.dir) not in json.dumps(projected)
    finally:
        conn.close()
