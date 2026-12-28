"""klanker#268: synced workspace archive lifecycle datoms."""

from __future__ import annotations

import concurrent.futures
from contextlib import contextmanager
from pathlib import Path
import threading

import pytest
import time

from agents_store import connect

from klanker.ws_lifecycle import (
    ensure_ws_lifecycle_domains,
    install_workspace_lifecycle_hooks,
    read_workspace_lifecycle,
    write_workspace_lifecycle,
)


def _host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    return host


def _create_pair(host):
    host.create("home")  # never archive the home workspace in tests
    ws = host.create("wsx")
    return ws


@contextmanager
def _lifecycle_hooks():
    from agents_workspace import Host

    original_delete = Host.delete
    original_restore = Host.restore_workspace
    original_purge = Host.purge_archived_workspace
    try:
        install_workspace_lifecycle_hooks()
        yield
    finally:
        Host.delete = original_delete
        Host.restore_workspace = original_restore
        Host.purge_archived_workspace = original_purge


def test_lifecycle_write_and_projection_roundtrip(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)

    assert write_workspace_lifecycle(
        ws.dir, "wsx", label="Workspace X", archived=True, node="nodeA")
    conn = connect(ws.dir / "store.db")
    try:
        ensure_ws_lifecycle_domains(conn)
        row = read_workspace_lifecycle(conn, "wsx")
    finally:
        conn.close()
    assert row["archived"] == "true"
    assert row["label"] == "Workspace X"
    assert row["lifecycle_host"] == "nodeA"
    assert row["archived_at"]

    assert write_workspace_lifecycle(
        ws.dir, "wsx", label="Workspace X", archived=False, node="nodeA")
    conn = connect(ws.dir / "store.db")
    try:
        row = read_workspace_lifecycle(conn, "wsx")
    finally:
        conn.close()
    assert row["archived"] == "false"
    assert row["archived_at"] == ""


def test_lifecycle_datoms_replicate_through_wssync(tmp_path):
    from test_wssync import FakeLink

    link = FakeLink("wsx", tmp_path / "a", tmp_path / "b")
    try:
        assert write_workspace_lifecycle(
            link.a.ws_dir, "wsx", label="Workspace X", archived=True, node="nodeA")
        link.a.drain()
        link.pump()
        row = read_workspace_lifecycle(link.b.conn, "wsx")
        assert row["archived"] == "true"
        assert row["label"] == "Workspace X"
        assert row["lifecycle_host"] == "nodeA"
    finally:
        link.a.close()
        link.b.close()


def test_host_hooks_write_archive_and_restore_before_physical_move(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)
    with _lifecycle_hooks():
        archive_path = host.delete("wsx")
        row = host.list_archived_workspaces()[0]
        assert Path(row["dir"]) == archive_path
        conn = connect(archive_path / "store.db")
        try:
            archived = read_workspace_lifecycle(conn, "wsx")
        finally:
            conn.close()
        assert archived["archived"] == "true"
        assert archived["archived_at"]

        host.restore_workspace(row["archive_id"])
        conn = connect(ws.dir / "store.db")
        try:
            restored = read_workspace_lifecycle(conn, "wsx")
        finally:
            conn.close()
        assert restored["archived"] == "false"
        assert restored["archived_at"] == ""


def test_sync_workspaces_keeps_synced_archives_on_the_wire(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=["dev-a"])
    archive_path = host.delete("wsx")

    from klanker.wssync import sync_workspaces

    rows = sync_workspaces()
    assert "wsx" in rows
    assert rows["wsx"]["archived"] is True
    assert Path(rows["wsx"]["dir"]) == archive_path
    assert rows["wsx"]["hosts"] == frozenset({"dev-a"})
    assert rows["wsx"]["policy"] == "synced"


def test_sync_runtime_applies_replicated_archive_and_restore_truth(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=["dev-a"])

    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    with _lifecycle_hooks():
        assert write_workspace_lifecycle(
            ws.dir, "wsx", label="wsx", archived=True, node="nodeA")
        assert rt.apply_workspace_lifecycle("wsx") is True
        assert host.workspace_exists("wsx") is False
        archived = host.list_archived_workspaces()
        assert len(archived) == 1

        assert write_workspace_lifecycle(
            archived[0]["dir"], "wsx", label="wsx", archived=False, node="nodeA")
        assert rt.apply_workspace_lifecycle("wsx") is True
        assert host.workspace_exists("wsx") is True
        assert host.list_archived_workspaces() == []


def test_concurrent_lifecycle_applies_converge_idempotently(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=["dev-a"])

    from klanker.wssync import SyncRuntime

    rt1 = SyncRuntime()
    rt2 = SyncRuntime()
    assert write_workspace_lifecycle(
        ws.dir, "wsx", label="wsx", archived=True, node="nodeA")
    barrier = threading.Barrier(3)

    def apply(rt):
        barrier.wait()
        return rt.apply_workspace_lifecycle("wsx")

    with _lifecycle_hooks():
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(apply, rt1)
            second = pool.submit(apply, rt2)
            barrier.wait()
            assert [first.result(), second.result()] == [True, True]
    assert host.workspace_exists("wsx") is False
    assert len(host.list_archived_workspaces()) == 1


@pytest.mark.parametrize("hard", [True, False])
def test_sync_timer_waits_until_a_delete_has_moved_the_folder(
        tmp_path, monkeypatch, hard):
    host = _host(tmp_path, monkeypatch)
    _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=["dev-a"])
    import klanker.ws_lifecycle as lifecycle
    from klanker.wssync import SyncRuntime

    timers = []

    def timer_fires_now(_ws_id):
        if timers:
            return
        # the new state is written, the folder has not moved yet
        timers.append(threading.Thread(
            target=SyncRuntime().apply_workspace_lifecycle, args=("wsx",)))
        timers[-1].start()
        timers[-1].join(1)

    monkeypatch.setattr(lifecycle, "_quiesce_workspace_workers", timer_fires_now)
    with _lifecycle_hooks():
        host.delete("wsx", hard=hard)
        for timer in timers:
            timer.join(5)
    assert host.workspace_exists("wsx") is False
    assert len(host.list_archived_workspaces()) == (0 if hard else 1)


def test_hard_delete_mints_terminal_lifecycle_truth_before_removal(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)
    import klanker.ws_lifecycle as lifecycle
    from klanker.ownership import read_user_workspaces

    calls = []
    real_write = lifecycle.write_workspace_lifecycle

    def spy_write(*args, **kwargs):
        calls.append(dict(kwargs))
        return real_write(*args, **kwargs)

    monkeypatch.setattr(lifecycle, "write_workspace_lifecycle", spy_write)
    with _lifecycle_hooks():
        host.delete("wsx", hard=True)
        assert not (ws.dir / "store.db").exists()
        assert host.list_archived_workspaces() == []
    assert calls and calls[0]["deleted"] is True
    assert calls[0]["lifecycle_state"] == "deleted"
    uid = host.owner_user_id(create=False)
    row = next(row for row in read_user_workspaces(host, uid)
               if row["workspace_id"] == "wsx")
    assert row["status"] == "deleted"
    assert row["deleted_at"]
    assert row["lifecycle_epoch"] > 0


def test_synced_archive_refuses_to_move_when_lifecycle_write_fails(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=["dev-a"])

    import klanker.ws_lifecycle as lifecycle

    def broken(*args, **kwargs):
        raise RuntimeError("store unavailable")

    monkeypatch.setattr(lifecycle, "write_workspace_lifecycle", broken)
    with _lifecycle_hooks():
        try:
            host.delete("wsx")
        except RuntimeError as exc:
            assert "store unavailable" in str(exc)
        else:  # pragma: no cover - explicit failure oracle
            raise AssertionError("synced archive moved without lifecycle truth")
        assert host.workspace_exists("wsx") is True
        assert host.list_archived_workspaces() == []
        assert ws.dir.exists()


def test_delete_with_lifecycle_does_not_block_on_slow_worker_drain(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    _create_pair(host)

    drain_started = threading.Event()
    release_drain = threading.Event()
    drain_finished = threading.Event()

    class SlowWorker:
        ws_id = "wsx"

        def drain(self):
            drain_started.set()
            release_drain.wait(10)
            drain_finished.set()
            return 0

        def drain_events(self):
            return 0

    class FakeRuntime:
        def __init__(self):
            self._lock = threading.RLock()
            self._hub_workers = {("wsx", "peer"): SlowWorker()}
            self._client_workers = {}

        def hub_peer_offline(self, _worker):
            return False

        def retire_workspace_workers(self, ws_id):
            return 1

    import klanker.wssync as wssync

    runtime = FakeRuntime()
    monkeypatch.setattr(wssync, "_runtime", lambda: runtime)

    with _lifecycle_hooks():
        host.delete("wsx")
        returned_first = not drain_finished.is_set()
        started = drain_started.wait(5)
        release_drain.set()

    assert returned_first, "delete waited for the drain"
    assert started


def test_quiesce_workspace_workers_is_bounded_when_retire_waits(monkeypatch):
    import klanker.ws_lifecycle as lifecycle
    import klanker.wssync as wssync

    retire_started = threading.Event()
    release_retire = threading.Event()

    class BlockingRuntime:
        def retire_workspace_workers(self, ws_id):
            retire_started.set()
            release_retire.wait(2.0)
            return 1

    monkeypatch.setattr(wssync, "_runtime", lambda: BlockingRuntime())

    start = time.monotonic()
    lifecycle._quiesce_workspace_workers("wsx")
    elapsed = time.monotonic() - start

    assert elapsed < 0.5
    assert retire_started.wait(0.5)
    release_retire.set()
