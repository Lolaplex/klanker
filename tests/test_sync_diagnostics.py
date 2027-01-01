from __future__ import annotations

import threading
from types import SimpleNamespace

import pytest
from agents_workspace import Host

from klanker import mgmt, wssync


def test_classify_sync_reason_matrix():
    assert wssync._classify_sync_reason("error", "HTTP 409 workspace collision", "spoke", True) == (
        "workspace_collision", False)
    assert wssync._classify_sync_reason("error", "403 forbidden signature", "spoke", True) == (
        "auth_failed", False)
    assert wssync._classify_sync_reason("error", "connection reset by peer", "spoke", True) == (
        "transient_network", True)
    assert wssync._classify_sync_reason("stalled", "", "spoke", True) == (
        "ack_stalled", True)
    assert wssync._classify_sync_reason("waiting", "", "hub", False) == (
        "peers_offline", False)
    assert wssync._classify_sync_reason("offline", "", "hub", False) == (
        "peers_offline", False)
    assert wssync._classify_sync_reason("offline", "", "spoke", False) == (
        "hub_unreachable", True)
    assert wssync._classify_sync_reason("synced", "", "spoke", True) == (
        "ok", False)


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    return host


def _machine_rows():
    return [
        {
            "host_id": "host-self",
            "device_id": "dev-self",
            "label": "This Machine",
            "display_name": "This Machine",
            "credential_ids": ["dev-self"],
            "is_self": True,
            "status": "active",
            "revoked_at": "",
        },
        {
            "host_id": "host-laptop",
            "device_id": "dev-laptop",
            "label": "Laptop",
            "display_name": "Laptop",
            "credential_ids": ["dev-laptop"],
            "is_self": False,
            "status": "active",
            "revoked_at": "",
        },
    ]


def _install_two_device_fleet(monkeypatch):
    monkeypatch.setattr(mgmt, "_canonical_machine_rows", lambda *args, **kwargs: _machine_rows())
    monkeypatch.setattr(mgmt, "_hub_rows", lambda: {})


class EmptyHubRuntime:
    _hub = object()

    def workspace_states(self):
        return {}

    def hub_connected(self):
        return True


class EmptySpokeRuntime:
    _hub = None

    def workspace_states(self):
        return {}

    def hub_connected(self):
        return False


def test_hub_with_zero_connected_peers_waits_with_device_diagnostics(host_env, monkeypatch):
    host_env.ensure_owner_user()
    ws = host_env.create("fleet", sync_policy="synced", sync_hosts=[])
    _install_two_device_fleet(monkeypatch)
    monkeypatch.setattr(mgmt, "_runtime", lambda: EmptyHubRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    payload = mgmt._sync_status_payload()
    row = payload["workspaces"][ws.id]

    assert row["state"] == "waiting"
    assert row["reason_code"] == "peers_offline"
    assert row["retryable"] is False
    assert row["last_ok_at"] == 0.0
    assert len(row["affected_devices"]) == 1
    device = row["affected_devices"][0]
    assert device["device_id"] == "dev-laptop"
    assert device["label"] == "Laptop"
    assert device["label"] != "offline"
    assert device["online"] is False
    assert device["state"] == "offline"


def test_spoke_without_hub_connection_is_hub_unreachable(host_env, monkeypatch):
    host_env.ensure_owner_user()
    ws = host_env.create("fleet", sync_policy="synced", sync_hosts=[])
    _install_two_device_fleet(monkeypatch)
    monkeypatch.setattr(mgmt, "_runtime", lambda: EmptySpokeRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    payload = mgmt._sync_status_payload()
    row = payload["workspaces"][ws.id]

    assert row["state"] == "offline"
    assert row["reason_code"] == "hub_unreachable"
    assert row["retryable"] is True
    assert row["affected_devices"] == []


class HttpDouble:
    def __init__(self, path: str):
        self.path = path
        self.relay_secret = "sec"
        self.error = None
        self.json_body = None

    def _auth_ctx(self):
        return {"kind": "admin"}

    def _read_json(self):
        return {}

    def _write_json(self, payload, status):
        self.json_body = (status, payload)

    def send_error(self, code, msg=""):
        self.error = (code, msg)


class Book:
    def acked(self, _peer):
        return 0


class DrainWorker:
    def __init__(self):
        self.ws_id = "fleet"
        self.peer = "dev-peer"
        self.node_id = "node-self"
        self.local_node = "node-self"
        self.peer_node = ""
        self._origin_only = False
        self.conn = SimpleNamespace()
        self.book = Book()
        self.drains = 0


def bare_sync_runtime(worker):
    rt = object.__new__(wssync.SyncRuntime)
    rt._lock = threading.RLock()
    rt._state_lock = threading.RLock()
    rt._worker_states = {}
    rt._workspace_states = {}
    rt._client_workers = {"hub": [worker]}
    rt._hub_workers = {}
    rt._clients = {"hub": SimpleNamespace(stream_connected=True, device_id="dev-self")}
    rt._dead_hubs = {"hub"}
    rt._hub = None
    rt._dirty = threading.Event()
    rt._state_last_emit = 0.0
    rt._state_emit_timer = None
    rt._emit_state_transition = lambda: None
    return rt


def test_workspace_sync_retry_route_drains_workers_and_returns_status(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    import agents_relay.http_adapter as http_adapter

    monkeypatch.setattr(http_adapter, "_check_secret", lambda *args, **kwargs: True)
    worker = DrainWorker()
    rt = bare_sync_runtime(worker)
    drained = []
    monkeypatch.setattr(wssync, "_try_drain", lambda w: drained.append(w.ws_id))
    monkeypatch.setattr(mgmt, "_runtime", lambda: rt)
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    h = HttpDouble("/v1/workspaces/fleet/sync/retry")
    assert mgmt._dispatch(h, "POST") is True

    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert payload["ok"] is True
    assert payload["workspace"] == "fleet"
    assert payload["workers_nudged"] == 1
    assert payload["runtime_woken"] is True
    assert rt._dirty.is_set() is True
    assert "hub" not in rt._dead_hubs
    assert drained == ["fleet"]
    assert payload["status"]["ok"] is True
    assert "fleet" in payload["status"]["workspaces"]
    row = payload["status"]["workspaces"]["fleet"]
    assert row["reason_code"]
    assert isinstance(row["retryable"], bool)
    assert isinstance(row["affected_devices"], list)


def test_workspace_sync_retry_refuses_loudly_without_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    import agents_relay.http_adapter as http_adapter

    monkeypatch.setattr(http_adapter, "_check_secret", lambda *args, **kwargs: True)
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    h = HttpDouble("/v1/workspaces/fleet/sync/retry")
    assert mgmt._dispatch(h, "POST") is True
    status, payload = h.json_body
    assert status == 503
    assert payload["ok"] is False


def test_hub_online_but_idle_peer_not_reported_offline(host_env, monkeypatch):
    host_env.ensure_owner_user()
    ws = host_env.create("idlews", sync_policy="synced", sync_hosts=[])
    hub = SimpleNamespace(connected_devices=lambda: ["dev-online-peer"])
    rt = SimpleNamespace(
        _hub=hub,
        workspace_states=lambda: {},
        hub_connected=lambda: True,
    )
    monkeypatch.setattr(mgmt, "_runtime", lambda: rt)
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)
    monkeypatch.setattr(mgmt, "_hub_rows", lambda: {})
    monkeypatch.setattr(
        mgmt,
        "_canonical_machine_rows",
        lambda *_a, **_k: [
            {"device_id": "dev-self", "display_name": "Hub", "is_self": True, "status": "active"},
            {"device_id": "dev-online-peer", "display_name": "Online Laptop", "is_self": False, "status": "active"},
        ],
    )
    payload = mgmt._sync_status_payload()
    row = payload["workspaces"][ws.id]
    assert row["state"] == "synced"
    assert row["reason_code"] == "ok"
    assert row["affected_devices"][0]["online"] is True
    assert row["affected_devices"][0]["state"] == "idle"
