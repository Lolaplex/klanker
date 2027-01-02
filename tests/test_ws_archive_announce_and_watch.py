"""Archived-workspace resurrection guards and dynamic delegation watching."""

from __future__ import annotations

import time


def _host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    return host


def _trash_entries(host) -> list:
    return list(host.list_archived_workspaces())


class _FakeClient:
    hub_id = "hub1"
    device_id = "dev-b"

    def __init__(self):
        self.sent = []
        self.on_ws = None
        self.on_op = None
        self.on_ack = None
        self.on_hello = None

    def send(self, kind, payload):
        self.sent.append((kind, payload))


class _FakeShareHub:
    def __init__(self):
        self.published = []
        self.ws_handler = None

    def set_op_handler(self, fn):
        self.op_handler = fn

    def set_ack_handler(self, fn):
        self.ack_handler = fn

    def set_ws_handler(self, fn):
        self.ws_handler = fn

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))
        return 1

    def connected_devices(self):
        return []


def test_hub_rejects_stale_announce_for_archived_user_catalog_row(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    from klanker.ownership import tombstone_user_workspace

    tombstone_user_workspace(host, owner.id, "gone", status="archived", node="test")

    from klanker.wssync import SyncRuntime

    before = len(_trash_entries(host))
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "gone", "label": "gone", "sync_hosts": ["dev-a"], "seq": 1,
    })

    assert not host.workspace_exists("gone")
    assert len(_trash_entries(host)) == before
    assert [p for p in hub.published if p[1] == "ws:announce"] == []


def test_hub_rejects_stale_announce_for_archived_ws_meta(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    host.ensure_owner_user()
    host.create("home")
    host.set_home_workspace("home")
    ws = host.create("archmeta")
    host.update_workspace("archmeta", sync_policy="synced", sync_hosts=[])

    from klanker.ws_lifecycle import write_workspace_lifecycle

    write_workspace_lifecycle(ws.dir, "archmeta", archived=True, node="test")
    # Plain host.delete moves the dir into .trash without writing the user
    # catalog (catalog rows come from the lifecycle hooks, not installed
    # here) — ws_meta in the archived store is the only proof left.
    archive_path = host.delete("archmeta")
    assert archive_path.exists()

    from klanker.wssync import workspace_archived_tombstone, SyncRuntime

    proof = workspace_archived_tombstone(host, "archmeta")
    assert proof.get("source") == "ws_meta"

    trash_before = len(_trash_entries(host))
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "archmeta", "label": "archmeta", "sync_hosts": ["dev-a"], "seq": 1,
    })

    assert not host.workspace_exists("archmeta")
    assert len(_trash_entries(host)) == trash_before
    assert [p for p in hub.published if p[1] == "ws:announce"] == []


def test_spoke_rejects_stale_announce_for_archived_workspace(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    from klanker.ownership import tombstone_user_workspace

    tombstone_user_workspace(host, owner.id, "gone", status="archived", node="test")

    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _FakeClient()
    rt.attach_client(client, [])
    client.on_ws("ws:announce", {
        "ws": "gone", "label": "gone", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1,
    })

    assert not host.workspace_exists("gone")
    assert rt._client_workers.get("hub1", []) == []


def test_scan_delegation_events_returns_zero_without_store(tmp_path):
    from klanker.delegation_watch import DelegationWatchState, scan_delegation_events

    ws_dir = tmp_path / "deleted-ws"
    ws_dir.mkdir()
    assert scan_delegation_events("deleted-ws", ws_dir, DelegationWatchState()) == 0
    assert scan_delegation_events(
        "missing-ws", tmp_path / "never-existed", DelegationWatchState()) == 0


def test_delegation_watcher_resolves_workspaces_dynamically(tmp_path, monkeypatch):
    from klanker import delegation_watch

    calls: list[str] = []
    real_scan = delegation_watch.scan_delegation_events

    def spy(ws_id, ws_dir, state):
        calls.append(str(ws_id))
        return real_scan(ws_id, ws_dir, state)

    monkeypatch.setattr(delegation_watch, "scan_delegation_events", spy)

    gone = tmp_path / "gone-ws"
    gone.mkdir()  # no store.db — simulates a deleted/purged workspace
    entries = [("gone-ws", str(gone))]

    def provider():
        return list(entries)

    handle = delegation_watch.start_delegation_event_watcher(provider, interval_sec=0.5)
    try:
        deadline = time.time() + 3.0
        while "gone-ws" not in calls and time.time() < deadline:
            time.sleep(0.05)
        assert "gone-ws" in calls  # scanned cleanly despite missing store.db
        assert handle.thread.is_alive()

        # a workspace created after watcher boot joins without a restart
        newdir = tmp_path / "new-ws"
        newdir.mkdir()
        entries.append(("new-ws", str(newdir)))
        deadline = time.time() + 3.0
        while "new-ws" not in calls and time.time() < deadline:
            time.sleep(0.05)
        assert "new-ws" in calls
        assert handle.thread.is_alive()
    finally:
        handle.stop()
