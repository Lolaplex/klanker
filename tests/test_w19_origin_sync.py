"""W19 origin_host_id provenance propagation across ws:announce frames."""
import json

import pytest


def _origin_supported() -> bool:
    import inspect

    from agents_workspace import Host

    return "origin_host_id" in inspect.signature(Host.create).parameters


pytestmark = pytest.mark.skipif(
    not _origin_supported(),
    reason="agents-workspace without origin_host_id")


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    return h


def _pair(host_dir, device_id="dev-self", hub_id="hub1"):
    clients = host_dir / "clients"
    clients.mkdir(parents=True, exist_ok=True)
    (clients / "hubs.json").write_text(json.dumps(
        {"hubs": {hub_id: {"device_id": device_id,
                           "hub_url": "http://hub"}}}))


class FakeClient:
    hub_id = "hub1"
    device_id = "dev-self"

    def __init__(self):
        self.sent = []
        self.on_ws = self.on_op = self.on_ack = self.on_hello = None

    def send(self, kind, payload):
        self.sent.append((kind, payload))


class FakeHub:
    def __init__(self):
        self.ws_handler = None
        self.published = []

    def set_op_handler(self, handler):
        self.op_handler = handler

    def set_ack_handler(self, handler):
        pass

    def set_ws_handler(self, handler):
        self.ws_handler = handler

    def broadcast(self, kind, payload, skip=frozenset()):
        pass

    def connected_devices(self):
        return []

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))
        return 1


def _close_runtime(rt):
    for workers in rt._client_workers.values():
        for worker in workers:
            worker.close()
    for worker in rt._hub_workers.values():
        worker.close()


def test_outgoing_ws_announce_carries_origin_host_id(host):
    from klanker.wssync import SyncRuntime

    ws = host.create("w1", label="shared", origin_host_id="host_creator")
    host.update_workspace("w1", sync_policy="synced")
    _pair(host.dir)
    client = FakeClient()
    rt = SyncRuntime()
    rt.attach_client(client, [("w1", ws.dir)])
    try:
        rt.tick()
        announces = [p for k, p in client.sent if k == "ws:announce"]
        assert announces
        assert announces[-1]["origin_host_id"] == "host_creator"
    finally:
        _close_runtime(rt)


def test_hub_provisioning_preserves_announced_origin(host):
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = FakeHub()
    rt.attach_hub(hub, {}, "hub-node")
    try:
        hub.ws_handler("dev-a", "ws:announce", {
            "ws": "w1", "label": "shared", "origin_host_id": "host_creator",
            "sync_hosts": ["dev-a"], "seq": 1})
        ws = host.workspace("w1")
        assert ws.origin_host_id == "host_creator"
        assert ws.origin_host_id != str(host.host_id())
    finally:
        _close_runtime(rt)


def test_spoke_provisioning_preserves_announced_origin(host):
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = FakeClient()
    rt.attach_client(client, [])
    try:
        client.on_ws("ws:announce", {
            "ws": "w1", "label": "shared", "owner": "dev-a",
            "origin_host_id": "host_creator",
            "sync_hosts": ["dev-a", "dev-self"], "seq": 1})
        ws = host.workspace("w1")
        assert ws.origin_host_id == "host_creator"
        assert ws.origin_host_id != str(host.host_id())
    finally:
        _close_runtime(rt)


def test_stamped_origin_never_overwritten_by_later_announce(host):
    from klanker.wssync import SyncRuntime

    ws = host.create("w1", label="shared")
    meta = json.loads(ws.workspace_file.read_text(encoding="utf-8"))
    meta.pop("origin_host_id", None)  # pre-provenance row shape
    ws.workspace_file.write_text(json.dumps(meta), encoding="utf-8")
    host.update_workspace("w1", sync_policy="synced")
    rt = SyncRuntime()
    client = FakeClient()
    rt.attach_client(client, [])
    try:
        client.on_ws("ws:announce", {
            "ws": "w1", "label": "shared", "owner": "dev-a",
            "origin_host_id": "host_creator",
            "sync_hosts": ["dev-a", "dev-self"], "seq": 1})
        assert host.workspace("w1").origin_host_id == "host_creator"
        client.on_ws("ws:announce", {
            "ws": "w1", "label": "shared", "owner": "dev-a",
            "origin_host_id": "host_other",
            "sync_hosts": ["dev-a", "dev-self"], "seq": 2})
        assert host.workspace("w1").origin_host_id == "host_creator"
    finally:
        _close_runtime(rt)
