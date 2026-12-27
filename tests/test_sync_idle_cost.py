"""The sync must stay cheap when nothing is delivered, or the app waits for it.

A hub with three members that never connect used to build a full signed
snapshot for each of them on every incoming op, while every other request
waited for the same lock.
"""
import threading
import time

import pytest
from agents_store import connect
from agents_store.ingest import ingest

from klanker import usersync, wssync
from klanker.migrate import _all_current, current_rows
from klanker.store_domains import ensure_domains


class Hub:
    def __init__(self, *connected):
        self.connected = set(connected)

    def connected_devices(self):
        return sorted(self.connected)


class Worker:
    ws_id = "ws1"
    uid = "u1"

    def __init__(self, peer="0a1b2c3d4e5f"):
        self.peer = peer
        self.drains = 0

    def drain(self):
        self.drains += 1
        return 0

    def drain_events(self):
        return 0


@pytest.fixture(params=[wssync, usersync], ids=["workspace", "user"])
def plane(request, monkeypatch):
    module = request.param
    rt = (wssync.SyncRuntime if module is wssync else usersync.UserSyncRuntime)()
    monkeypatch.setattr(module, "_runtime", lambda: rt)
    monkeypatch.setattr(rt, "_observe_worker", lambda *_a, **_k: None)
    return module, rt


def test_nothing_is_built_for_a_device_that_is_not_there(plane):
    module, rt = plane
    worker = Worker()
    rt._hub, rt._hub_workers = Hub(), {("ws1", worker.peer): worker}
    module._try_drain(worker)
    assert worker.drains == 0
    rt._hub.connected.add(worker.peer)
    module._try_drain(worker)
    assert worker.drains == 1


def test_drain_requests_during_a_drain_do_not_queue_and_are_not_lost(plane):
    module, _rt = plane
    started, release = threading.Event(), threading.Event()

    class Slow(Worker):
        def drain(self):
            super().drain()
            started.set()
            assert release.wait(5)
            return 0

    worker = Slow()
    first = threading.Thread(target=module._try_drain, args=(worker,))
    first.start()
    assert started.wait(5)
    before = time.monotonic()
    for _ in range(20):
        module._try_drain(worker)
    assert time.monotonic() - before < 1
    release.set()
    first.join(5)
    assert worker.drains == 2  # the running one, and one more for all twenty


def test_the_backlog_count_does_not_wait_for_a_running_drain(tmp_path):
    worker = wssync.WsSync("ws1", tmp_path / "ws1", "nodeA", "peer", lambda *_a: None)
    rt = wssync.SyncRuntime()
    try:
        with worker._db:
            done = []
            t = threading.Thread(target=lambda: done.append(rt._pending_ops_count(worker)))
            t.start()
            t.join(5)
            assert done == [0]
    finally:
        worker.close()


def test_current_rows_match_the_view_and_ignore_old_revisions(tmp_path):
    conn = connect(tmp_path / "store.db")
    ensure_domains(conn)
    conn.execute("INSERT INTO attr (name, value_type, cardinality) VALUES ('mem:tag', 'text', 'many')")
    seq = 0

    def write(*datoms):
        nonlocal seq
        seq += 1
        ingest(conn, "import@node:store", seq, f"{1700000000000 + seq:013d}.00000.node", list(datoms))

    for i in range(5):
        write(("mem:a", "mem:text", f"v{i}", True), ("mem:a", "mem:tag", f"t{i}", True))
    write(("mem:a", "mem:tag", "t1", False))
    write(("mem:gone", "mem:text", "x", True))
    write(("mem:gone", "mem:text", "x", False))
    write(("ufile:other", "ufile:path", "p", True))

    rows = current_rows(conn, "mem:")
    assert sorted(rows) == sorted(conn.execute(
        "SELECT e, a, v FROM v_current WHERE e LIKE 'mem:%'").fetchall())
    assert ("mem:a", "mem:text", "v4") in rows and ("mem:a", "mem:tag", "t1") not in rows
    assert _all_current(conn, [("mem:a", "mem:text", "v4", True), ("mem:a", "mem:tag", "t0", True)])
    assert not _all_current(conn, [("mem:a", "mem:text", "v3", True)])
    assert not _all_current(conn, [("mem:a", "mem:tag", "t1", True)])


def test_an_unchanged_specialist_is_written_once(tmp_path, monkeypatch):
    from klanker import ownership

    monkeypatch.setattr(ownership, "user_store_path", lambda _h, _u: tmp_path / "store.db")
    connect(tmp_path / "store.db").close()
    save = lambda **data: ownership.upsert_user_specialist_record(None, "u1", "qa", {"name": "QA", **data})
    assert save() is True
    assert save() is False
    assert save(model="new") is True
