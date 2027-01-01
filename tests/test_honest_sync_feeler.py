from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import pytest

from klanker import mgmt, usersync, wssync


class Book:
    def __init__(self, cursor=0):
        self.cursor = cursor

    def acked(self, _peer):
        return self.cursor


class Conn:
    def __init__(self, ops=None):
        self.ops = list(ops or [])
        self.calls = []

    def execute(self, _sql):
        head = len(self.ops)  # one tx per op
        return SimpleNamespace(fetchone=lambda: (head,))


class Worker:
    def __init__(self, *, ops=None, acked=0, node_id="node-a", local_node="node-a",
                 peer_node="", origin_only=False):
        self.ws_id = "ws"
        self.uid = "user"
        self.peer = "dev-peer"
        self.node_id = node_id
        self.local_node = local_node
        self.peer_node = peer_node
        self._origin_only = origin_only
        self.conn = Conn(ops)
        self._db = threading.RLock()
        self.book = Book(acked)


def op(origin=""):
    return {"origin_actor": origin}


def bare_runtime(module):
    cls = module.SyncRuntime if module is wssync else module.UserSyncRuntime
    rt = object.__new__(cls)
    rt._lock = threading.RLock()
    rt._state_lock = threading.RLock()
    rt._worker_states = {}
    rt._workspace_states = {}
    rt._user_plane_state = {"state": "local", "pending_ops": 0,
                            "last_synced_at": 0.0, "error": ""}
    rt._client_workers = {}
    rt._hub_workers = {}
    rt._clients = {}
    rt._dead_hubs = set()
    rt._hub = None
    rt._state_last_emit = 0.0
    rt._state_emit_timer = None
    rt._emit_state_transition = lambda: None
    return rt


def install_ops(monkeypatch, module):
    def fake_ops_since(conn, since, limit=1000, origin_only=False, local_origins=(), **_kwargs):
        conn.calls.append({"since": since, "limit": limit, "origin_only": origin_only,
                           "local_origins": tuple(local_origins or ())})
        return list(conn.ops)

    monkeypatch.setattr(module, "ops_since", fake_ops_since)


def register_spoke(rt, worker, *, connected=True):
    client = SimpleNamespace(stream_connected=connected, device_id="dev-self")
    rt._clients["hub"] = client
    rt._client_workers["hub"] = [worker]
    return client


def only_row(module, rt, worker):
    key = ("ws", id(worker)) if module is wssync else id(worker)
    return rt._worker_states[key]


def public_row(module, rt):
    if module is wssync:
        return rt._workspace_states["ws"]
    return rt._user_plane_state


@pytest.mark.parametrize("module", [wssync, usersync])
def test_hub_worker_with_offline_spoke_waits(module, monkeypatch):
    install_ops(monkeypatch, module)
    rt = bare_runtime(module)
    worker = Worker(ops=[op()], acked=7)
    rt._hub = SimpleNamespace(connected_devices=lambda: [])
    rt._hub_workers[("ws" if module is wssync else "user", "dev-peer")] = worker

    row = rt._observe_worker(worker)

    assert row["state"] == "waiting"
    assert row["state"] not in {"syncing", "bootstrapping"}
    merged = public_row(module, rt)
    assert merged["state"] == "waiting"
    expected_keys = {"state", "pending_ops", "last_synced_at", "error"}
    if module is wssync:
        expected_keys |= {"reason_code", "last_ok_at", "affected_devices", "retryable"}
    assert set(merged) == expected_keys
    assert "transfer_done" not in merged and "transfer_total" not in merged


@pytest.mark.parametrize("module", [wssync, usersync])
def test_disconnected_spoke_channel_is_offline_not_connected(module, monkeypatch):
    install_ops(monkeypatch, module)
    rt = bare_runtime(module)
    worker = Worker(ops=[op()], acked=7)
    register_spoke(rt, worker, connected=False)

    assert rt.hub_connected() is False
    row = rt._observe_worker(worker)
    assert row["state"] == "offline"
    assert row["state"] != "syncing"


@pytest.mark.parametrize("module", [wssync, usersync])
def test_connected_peer_without_ack_progress_stalls(module, monkeypatch):
    install_ops(monkeypatch, module)
    rt = bare_runtime(module)
    worker = Worker(ops=[op()], acked=1)
    register_spoke(rt, worker, connected=True)

    first = rt._observe_worker(worker)
    assert first["state"] in {"syncing", "bootstrapping"}

    key = ("ws", id(worker)) if module is wssync else id(worker)
    rt._worker_states[key]["last_progress_at"] = time.time() - module.STALL_SEC - 1.0
    stalled = rt._observe_worker(worker)

    assert stalled["state"] == "stalled"
    assert stalled["error"] == "sync stalled (1 pending ops unacknowledged)"


@pytest.mark.parametrize("module", [wssync, usersync])
def test_ack_progress_resets_stall_clock_then_zero_pending_syncs(module, monkeypatch):
    install_ops(monkeypatch, module)
    rt = bare_runtime(module)
    worker = Worker(ops=[op()], acked=1)
    register_spoke(rt, worker, connected=True)

    assert rt._observe_worker(worker)["state"] == "syncing"
    key = ("ws", id(worker)) if module is wssync else id(worker)
    rt._worker_states[key]["last_progress_at"] = time.time() - module.STALL_SEC - 1.0
    worker.book.cursor = 2

    progressed = rt._observe_worker(worker)
    assert progressed["state"] == "syncing"

    worker.conn.ops.clear()
    assert rt._observe_worker(worker)["state"] == "synced"


class FloorWorker(Worker):
    def drain(self):
        return -1

    def drain_events(self):
        return 0


@pytest.mark.parametrize("module", [wssync, usersync])
def test_compaction_floor_drain_reports_error(module, monkeypatch):
    install_ops(monkeypatch, module)
    rt = bare_runtime(module)
    worker = FloorWorker(ops=[op()], acked=1)
    monkeypatch.setattr(module, "_runtime", lambda: rt)

    module._try_drain(worker)

    row = only_row(module, rt, worker)
    assert row["state"] == "error"
    assert row["error"] == "sync halted behind compaction floor (snapshot required)"


@pytest.mark.parametrize("module", [wssync, usersync])
def test_pending_ops_matches_origin_and_peer_node_filters(module, monkeypatch):
    install_ops(monkeypatch, module)
    rt = bare_runtime(module)
    rows = [
        op(""),
        op("node-a"),
        op("proj@node-a:1"),
        op("node-c"),
        op("proj@node-c:1"),
        op("dev-peer"),
        op("proj@node-b:1"),
    ]
    worker = Worker(ops=rows, acked=0, peer_node="node-b", origin_only=True)

    assert rt._pending_ops_count(worker) == 3
    assert "node-a" in worker.conn.calls[-1]["local_origins"]

    worker.conn.ops = [op("proj@node-a:1")]
    worker.peer_node = "node-a"
    assert rt._pending_ops_count(worker) == 1


class StatusWsRuntime:
    def __init__(self, state):
        self.state = state

    def workspace_states(self):
        return {"ws": {"state": self.state, "pending_ops": 1,
                       "last_synced_at": 0.0, "error": ""}}

    def hub_connected(self):
        return True


class StatusUserRuntime:
    def user_plane_state(self, **_kwargs):
        return {"state": "local", "pending_ops": 0,
                "last_synced_at": 0.0, "error": ""}

    def hub_connected(self):
        return False


@pytest.mark.parametrize("state", ["waiting", "stalled"])
def test_sync_status_payload_preserves_waiting_and_stalled_phase(state, tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(mgmt, "_runtime", lambda: StatusWsRuntime(state))
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: StatusUserRuntime())

    payload = mgmt._sync_status_payload()

    assert payload["phase"] == state


class EmptyWsRuntime:
    def workspace_states(self):
        return {}

    def hub_connected(self):
        return False


class OfflineUserRuntime:
    def user_plane_state(self, **_kwargs):
        return {"state": "offline", "pending_ops": 0,
                "last_synced_at": 0.0, "error": ""}

    def hub_connected(self):
        return False


def test_solo_local_host_with_zero_synced_workspaces_is_local_not_offline(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(mgmt, "_runtime", lambda: EmptyWsRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: OfflineUserRuntime())

    payload = mgmt._sync_status_payload()

    assert payload["phase"] == "local"
    assert payload["phase"] not in {"offline", "error"}
