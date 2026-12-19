"""Plane-2 inbox/handoff sync lane oracle (board #275).

The lane contract under test is deliberately asymmetric: persona inbox
JSON files are the local write surface, ``inbox:*`` datoms are the sync
surface, and no synced datom is ever written back into a persona inbox
file.  These tests cover the klanker-side projection and op-log movement;
agents-relay owns the HTTP read-union oracle in its own suite.
"""

from __future__ import annotations

import json
import os
import queue
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from agents_store.ingest import ingest

from klanker.msgsync import _fresh_ord, next_seq
from klanker.wssync import WsSync


@pytest.fixture(autouse=True)
def legacy_inbox_write_lane(monkeypatch):
    """Existing lane oracle pins the explicit one-release write-compat mode."""
    monkeypatch.setenv("KLANKER_INBOX_LEGACY_WRITE", "1")


class FakeLink:
    """Two WsSync workers (spoke A <-> hub/peer B) on in-memory queues."""

    def __init__(self, ws_id, dir_a, dir_b):
        dir_a.mkdir(parents=True, exist_ok=True)
        dir_b.mkdir(parents=True, exist_ok=True)
        self.a2b, self.b2a = [], []
        self.a = WsSync(ws_id, dir_a, "nodeA", "hub",
                        lambda k, p: self.a2b.append((k, p)),
                        origin_only=True)
        self.b = WsSync(ws_id, dir_b, "nodeB", "nodeA",
                        lambda k, p: self.b2a.append((k, p)))

    def pump(self):
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < 10, "frame storm — ack/echo loop"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, payload in a2b:
                getattr(self.b, f"on_{kind}")(payload)
            for kind, payload in b2a:
                getattr(self.a, f"on_{kind}")(payload)

    def close(self):
        self.a.close()
        self.b.close()


@pytest.fixture
def link(tmp_path):
    fl = FakeLink("ws1", tmp_path / "a", tmp_path / "b")
    yield fl
    fl.close()


def _ws(ws_dir: Path):
    return SimpleNamespace(id="ws1", dir=ws_dir, personas=ws_dir / "personas")


def _entity(task_id: str, origin: str = "default") -> str:
    return f"inbox:{origin}/{task_id}"


def _blob(conn, entity: str) -> dict:
    row = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'inbox:task'",
        (entity,)).fetchone()
    assert row is not None, f"missing inbox blob for {entity}"
    return json.loads(row[0])


def _current_value(conn, entity: str, attr: str):
    row = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = ?",
        (entity, attr)).fetchone()
    return row[0] if row else None


def _write_remote_blob(conn, node: str, entity: str, task: dict) -> None:
    """Direct datom write in the relay handoff/write shape (test input)."""
    encoded = json.dumps(
        task, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    suffix = entity[len("inbox:"):]
    origin = f"proj@{node}:inbox-write:{suffix}"
    res = ingest(
        conn, origin, next_seq(conn, origin), _fresh_ord(conn, node),
        [(entity, "inbox:task", encoded, True)])
    assert not res.refused


def test_inbox_attrs_are_one_blob_plus_metadata(link):
    from klanker.inboxsync import INBOX_ATTRS

    names = {r[0] for r in link.a.conn.execute(
        "SELECT name FROM attr WHERE name LIKE 'inbox:%'")}
    assert names == set(INBOX_ATTRS)
    assert names == {"inbox:task", "inbox:deleted"}
    # The mutable task object itself is exactly one JSON attr.  In
    # particular there must be no status/owner/result fine-grained attrs
    # whose concurrent writes could interleave into a mixed-version task.
    assert not any(a in names for a in (
        "inbox:status", "inbox:owner", "inbox:result",
        "inbox:reply_summary", "inbox:events"))


def test_inbox_handoff_result_and_delete_replicate(link):
    from agents_workspace.inbox import (
        _task_path, _write_task, create_task, find_task, handoff,
        persona_inbox)
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    cos = link.a.ws_dir / "personas" / "cos"
    cos.mkdir(parents=True)
    (cos / "persona.json").write_text('{"id":"cos"}', encoding="utf-8")
    task = create_task(
        ws_a, "default", "write report", user="felix", task_id="tsk_alpha")
    entity = _entity(task["id"])

    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    link.a.drain()
    link.pump()
    blob = _blob(link.b.conn, entity)
    assert blob["id"] == task["id"]
    assert blob["owner"] == "default"
    assert blob["title"] == "write report"
    assert blob["status"] == "open"
    first_tx = link.b.conn.execute(
        "SELECT tx, COUNT(*), GROUP_CONCAT(a) FROM datom"
        " WHERE e = ? GROUP BY tx ORDER BY tx LIMIT 1",
        (entity,)).fetchone()
    assert first_tx[1] == 1 and first_tx[2] == "inbox:task"

    moved = handoff(
        ws_a, task["id"], "cos", from_persona="default", note="yours")
    assert moved["owner"] == "cos"
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    link.a.drain()
    link.pump()
    blob = _blob(link.b.conn, entity)
    assert blob["owner"] == "cos"
    assert blob["hop"] == 1
    assert blob["events"][-1]["event"] == "handoff"
    assert blob["events"][-1]["from"] == "default"
    assert blob["events"][-1]["to"] == "cos"

    # Wake completion is a mutable multi-field update (status + result +
    # reply_summary + event log). It still crosses as ONE replacement blob.
    owner, awake = find_task(ws_a, task["id"])
    awake["status"] = "done"
    awake["result"] = "full report body"
    awake["reply_summary"] = "report done"
    awake.setdefault("events", []).append({
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "event": "wake-done", "note": "wake result"})
    _write_task(_task_path(persona_inbox(ws_a, owner), task["id"]), awake)
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    link.a.drain()
    link.pump()
    blob = _blob(link.b.conn, entity)
    assert blob["owner"] == "cos"
    assert blob["status"] == "done"
    assert blob["result"] == "full report body"
    assert blob["reply_summary"] == "report done"
    assert blob["events"][-1]["event"] == "wake-done"

    # Deleting the source file tombstones the same entity on the peer. The
    # lane uses proj@ file-projection origins; the separate relay@ tombstone
    # propagation ruling in sync-tombstone-propagation is not re-decided here.
    (_task_path(persona_inbox(ws_a, owner), task["id"])).unlink()
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "deleted"] == 1
    link.a.drain()
    link.pump()
    assert _current_value(link.b.conn, entity, "inbox:deleted") == "true"


def test_malformed_existing_file_is_not_mistaken_for_delete(link):
    from agents_workspace.inbox import create_task, persona_inbox, _task_path
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    task = create_task(
        ws_a, "default", "temporarily malformed", task_id="tsk_badjson")
    entity = _entity(task["id"])
    path = _task_path(persona_inbox(ws_a, "default"), task["id"])
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1

    path.write_text("{not json", encoding="utf-8")
    stats = project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["skipped"] == 1
    assert stats["deleted"] == 0
    assert _current_value(link.a.conn, entity, "inbox:deleted") != "true"


def test_restore_after_tombstone_retracts_it_even_with_preserved_mtime(link):
    from agents_workspace.inbox import create_task, persona_inbox, _task_path
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    task = create_task(
        ws_a, "default", "restore me", task_id="tsk_restore")
    entity = _entity(task["id"])
    path = _task_path(persona_inbox(ws_a, "default"), task["id"])
    original = path.read_bytes()
    old_times = (path.stat().st_atime, path.stat().st_mtime)
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1

    path.unlink()
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "deleted"] == 1
    assert _current_value(link.a.conn, entity, "inbox:deleted") == "true"

    # Restoring the exact bytes with the exact old mtime must still count as
    # a post-delete local write; otherwise cheap file copies can never
    # resurrect a task because their content time predates the tombstone.
    path.write_bytes(original)
    os.utime(path, old_times)
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    link.a.drain()
    link.pump()
    assert _current_value(link.b.conn, entity, "inbox:deleted") != "true"
    assert _blob(link.b.conn, entity)["title"] == "restore me"


def test_concurrent_independent_tasks_on_both_hosts_both_survive(link):
    from agents_workspace.inbox import create_task
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    ws_b = _ws(link.b.ws_dir)
    task_a = create_task(
        ws_a, "default", "from A", task_id="tsk_host_a", status="open")
    task_b = create_task(
        ws_b, "default", "from B", task_id="tsk_host_b", status="open")

    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    assert project_inbox(link.b.conn, link.b.ws_dir, node="nodeB")[
        "projected"] == 1
    link.a.drain()
    link.b.drain()
    link.pump()

    for conn in (link.a.conn, link.b.conn):
        a_blob = _blob(conn, _entity(task_a["id"]))
        b_blob = _blob(conn, _entity(task_b["id"]))
        assert a_blob["title"] == "from A"
        assert b_blob["title"] == "from B"
        assert a_blob["id"] == task_a["id"]
        assert b_blob["id"] == task_b["id"]
    # One projection op in each direction; no echo storm or cross-host LWW
    # loss because the tasks are distinct entities.
    link.a.drain()
    link.b.drain()
    link.pump()


def test_concurrent_same_task_writes_resolve_as_one_whole_blob(link):
    """Concurrent handoff versions never interleave status/owner/result.

    The winner may be either host under HLC ordering; the invariant is
    that the winning version is complete and self-consistent.  Fine-grained
    mutable attrs would fail this oracle by mixing owner from one write with
    events/hop/result from another.
    """
    from agents_workspace.inbox import create_task, handoff
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    cos = link.a.ws_dir / "personas" / "cos"
    cos.mkdir(parents=True)
    (cos / "persona.json").write_text('{"id":"cos"}', encoding="utf-8")
    task = create_task(
        ws_a, "default", "contended", task_id="tsk_contended")
    entity = _entity(task["id"])
    project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")
    link.a.drain()
    link.pump()

    handoff(ws_a, task["id"], "cos", from_persona="default")
    project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")

    remote = _blob(link.b.conn, entity)
    remote["owner"] = "ops"
    remote["status"] = "running"
    remote["hop"] = 1
    remote["from_persona"] = "default"
    remote["to_persona"] = "ops"
    remote.setdefault("events", []).append({
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "event": "handoff", "from": "default", "to": "ops"})
    _write_remote_blob(link.b.conn, "nodeB", entity, remote)

    link.a.drain()
    link.b.drain()
    link.pump()
    for conn in (link.a.conn, link.b.conn):
        blob = _blob(conn, entity)
        assert blob["owner"] in ("cos", "ops")
        assert blob["hop"] == 1
        assert blob["events"][-1]["event"] == "handoff"
        assert blob["events"][-1]["to"] == blob["owner"]
        if blob["owner"] == "ops":
            assert blob["status"] == "running"
        else:
            assert blob["status"] == "open"


def test_remote_datom_write_suppresses_stale_file_until_real_local_edit(link):
    """The no-write-back rule needs a projection guard, not a file copy.

    A's on-disk file is unchanged after B's direct handoff/write datom wins
    the entity. Re-projecting that unchanged file must not overwrite B's
    newer state. A real later local edit is still a write and does project.
    """
    from agents_workspace.inbox import (
        _task_path, _write_task, create_task, find_task, persona_inbox)
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    task = create_task(
        ws_a, "default", "original", task_id="tsk_race", status="open")
    entity = _entity(task["id"])
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    link.a.drain()
    link.pump()

    remote = _blob(link.b.conn, entity)
    remote["owner"] = "cos"
    remote["status"] = "running"
    remote.setdefault("events", []).append({
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "event": "handoff", "from": "default", "to": "cos"})
    _write_remote_blob(link.b.conn, "nodeB", entity, remote)
    link.b.drain()
    link.pump()
    assert _blob(link.a.conn, entity)["owner"] == "cos"

    # A's stale file is byte-for-byte the state its cursor already projected.
    # The tick must leave B's newer datom state intact instead of reasserting
    # the file — this is what makes the never-write-back rule convergent.
    stats = project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["projected"] == 0
    assert _blob(link.a.conn, entity)["owner"] == "cos"

    # A real later edit is different content and is projected normally. The
    # explicit mtime is still well inside agents-store's clock-drift bound and
    # makes the edit unambiguously later than the remote write above.
    owner, local = find_task(ws_a, task["id"])
    local["title"] = "edited locally after remote write"
    path = _task_path(persona_inbox(ws_a, owner), task["id"])
    _write_task(path, local)
    later = time.time() + 1.0
    os.utime(path, (later, later))
    assert project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")[
        "projected"] == 1
    link.a.drain()
    link.pump()
    assert _blob(link.b.conn, entity)["title"] == \
        "edited locally after remote write"


def test_runtime_tick_projects_inbox_once_per_workspace(tmp_path):
    from agents_workspace.inbox import create_task
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    create_task(_ws(ws_dir), "default", "tick me", task_id="tsk_tick")
    sent = []
    w1 = WsSync("ws1", ws_dir, "nodeA", "dev1",
                lambda k, p: sent.append(("dev1", k)), local_node="nodeA")
    w2 = WsSync("ws1", ws_dir, "nodeA", "dev2",
                lambda k, p: sent.append(("dev2", k)), local_node="nodeA")
    rt._hub_workers = {("ws1", "dev1"): w1, ("ws1", "dev2"): w2}
    try:
        rt.tick()
        blob = _blob(w1.conn, _entity("tsk_tick"))
        assert blob["title"] == "tick me"
        n_tx = w1.conn.execute(
            "SELECT COUNT(*) FROM tx WHERE origin_actor LIKE "
            "'proj@nodeA:inbox-file:%'").fetchone()[0]
        assert n_tx == 1  # shared ws dir projected once, not once per worker
        assert ("dev1", "op") in sent and ("dev2", "op") in sent
    finally:
        w1.close()
        w2.close()
        rt.stop()


def test_inbox_batch_ingest_emits_inbox_changed_sync_echo(link):
    from agents_relay import events
    from agents_workspace.inbox import create_task
    from klanker.inboxsync import project_inbox

    events.reset_bus()
    sub = events.subscribe(tag="inbox-sync-test")
    try:
        create_task(_ws(link.a.ws_dir), "default", "evented",
                    task_id="tsk_event")
        project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")
        link.a.drain()
        link.pump()
        seen = []
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            try:
                item = sub.queue.get(timeout=0.05)
            except queue.Empty:
                continue
            if item is not None:
                seen.append(item)
            if any(row.get("kind") == "inbox.changed" for row in seen):
                break
        hit = next(row for row in seen if row.get("kind") == "inbox.changed")
        assert hit["payload"]["source"] == "sync"
        assert hit["workspace"] == "ws1"
    finally:
        events.unsubscribe(sub)
        events.reset_bus()


def test_inbox_changed_event_wakes_sync_runtime():
    from klanker.wssync import SyncRuntime

    rt = object.__new__(SyncRuntime)
    rt._dirty = threading.Event()
    rt._stop = threading.Event()
    rt._ev_sub = SimpleNamespace(queue=queue.Queue())
    thread = threading.Thread(target=rt._event_run, daemon=True)
    thread.start()
    try:
        rt._ev_sub.queue.put({
            "kind": "inbox.changed",
            "payload": {"workspace": "ws1"},
        })
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and not rt._dirty.is_set():
            time.sleep(0.02)
        assert rt._dirty.is_set()
    finally:
        rt._stop.set()
        rt._ev_sub.queue.put(None)
        thread.join(timeout=2)


def test_legacy_file_lane_is_read_only_without_compat_flag(link, monkeypatch):
    from agents_workspace.inbox import create_task
    from klanker.inboxsync import project_inbox

    monkeypatch.delenv("KLANKER_INBOX_LEGACY_WRITE", raising=False)
    ws_a = _ws(link.a.ws_dir)
    create_task(ws_a, "default", "canonical lane only", task_id="tsk_readonly")
    stats = project_inbox(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["projected"] == 0
    assert stats["readonly"] == 1
    row = link.a.conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'inbox:task'",
        (_entity("tsk_readonly"),)).fetchone()
    assert row is None


def test_legacy_file_lane_explicit_write_compat_flag(link):
    from agents_workspace.inbox import create_task
    from klanker.inboxsync import project_inbox

    ws_a = _ws(link.a.ws_dir)
    create_task(ws_a, "default", "compat lane", task_id="tsk_compat")
    stats = project_inbox(link.a.conn, link.a.ws_dir, node="nodeA", legacy_write=True)
    assert stats["projected"] == 1
    assert _blob(link.a.conn, _entity("tsk_compat"))["title"] == "compat lane"
