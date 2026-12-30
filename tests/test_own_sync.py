"""Sync between the computers of one person: connections, announce, end."""
import json
from argparse import Namespace

import pytest


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    return h


def _pair(host_dir, device_id="selfdev", hub_id="hub1"):
    """Persist a hubs.json row so the CLI knows its own device id."""
    clients = host_dir / "clients"
    clients.mkdir(parents=True, exist_ok=True)
    (clients / "hubs.json").write_text(json.dumps(
        {"hubs": {hub_id: {"device_id": device_id,
                           "hub_url": "http://hub"}}}))


def test_reconcile_announces_member_change(host):
    """The serve tick compares the device set and announces a change."""
    from agents_store.db import connect  # noqa: F401  (dep sanity)
    from klanker.wssync import SyncRuntime

    ws = host.create("w1", label="shared")
    host.update_workspace("w1", sync_policy="synced")
    _pair(host.dir)

    class FakeClient:
        hub_id = "hub1"
        device_id = "selfdev"
        def __init__(self):
            self.sent = []
            self.on_ws = self.on_op = self.on_ack = self.on_hello = None
        def send(self, kind, payload):
            self.sent.append((kind, payload))

    client = FakeClient()
    rt = SyncRuntime()
    rt.attach_client(client, [( "w1", ws.dir)])
    rt.tick()
    # first sight of a synced ws announces it (empty member set = closed)
    ann = [p for k, p in client.sent if k == "ws:announce"]
    assert ann and ann[0]["sync_hosts"] == []

    client.sent.clear()
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["selfdev", "peerb"])
    rt.tick()
    ann = [p for k, p in client.sent if k == "ws:announce"]
    assert ann and ann[0]["sync_hosts"] == ["peerb", "selfdev"]
    assert ann[0]["owner"] == "selfdev"

    host.update_workspace("w1", sync_hosts=[])   # back to closed
    rt.tick()
    ann = [p for k, p in client.sent if k == "ws:announce"]
    assert ann[-1]["sync_hosts"] == []
    for w in rt._client_workers.get("hub1", []):
        w.conn.close()


def test_reconcile_retires_worker_on_local_flip(host):
    from klanker.wssync import SyncRuntime

    ws = host.create("w1")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["selfdev"])
    _pair(host.dir)

    class FakeClient:
        hub_id = "hub1"
        device_id = "selfdev"
        def __init__(self):
            self.sent = []
            self.on_ws = self.on_op = self.on_ack = self.on_hello = None
        def send(self, kind, payload):
            self.sent.append((kind, payload))

    client = FakeClient()
    rt = SyncRuntime()
    rt.attach_client(client, [("w1", ws.dir)])
    host.update_workspace(
        "w1", sync_policy="local", sync_hosts=[])
    rt.tick()
    assert rt._client_workers["hub1"] == []
    assert any(k == "ws:revoke" for k, _ in client.sent)


def test_attach_new_hub_row_live(host, monkeypatch):
    """hubs.json row written after runtime start → tick spawns a live
    ChannelClient and fires CLIENT_HOOKS (klanker#147 no-restart)."""
    from klanker.wssync import SyncRuntime
    from agents_relay import channel_client as _cc

    rt = SyncRuntime()
    assert rt._clients == {}
    _pair(host.dir, device_id="dev-new", hub_id="hub2")

    spawned = []
    hooked = []

    class FakeClient:
        def __init__(self, hub_id):
            self.hub_id = hub_id
            spawned.append(hub_id)
            self.on_ws = self.on_op = self.on_ack = self.on_hello = None
        def run_forever(self):
            pass

    monkeypatch.setattr(_cc, "ChannelClient", FakeClient)
    hooks = []
    monkeypatch.setattr(_cc, "CLIENT_HOOKS", hooks)
    hooks.append(lambda c: hooked.append(c.hub_id))
    rt._attach_new_hubs()
    assert spawned == ["hub2"]
    assert hooked == ["hub2"]
    assert "hub2" in rt._clients


def test_pairing_and_sync_tick_open_one_connection_per_hub(host, monkeypatch):
    """Both attach a new hub at the same moment. Two live clients for one
    hub would kick each other off the stream and lose frames."""
    import threading
    import time

    from klanker.wssync import SyncRuntime
    from agents_relay import channel_client as _cc

    rt = SyncRuntime()
    _pair(host.dir, device_id="dev-new", hub_id="hub2")
    spawned = []

    class SlowClient:
        def __init__(self, hub_id):
            spawned.append(hub_id)
            time.sleep(0.1)
            self.hub_id = hub_id

        def run_forever(self):
            pass

    monkeypatch.setattr(_cc, "ChannelClient", SlowClient)
    monkeypatch.setattr(_cc, "CLIENT_HOOKS", [])
    callers = [threading.Thread(target=rt._attach_new_hubs) for _ in range(3)]
    for caller in callers:
        caller.start()
    for caller in callers:
        caller.join(5)
    assert spawned == ["hub2"]


def test_remote_dispatch_proxies_bound_session(
        host, monkeypatch, tmp_path):
    """session:host=B -> the turn POST forwards to
    <hub>/v1/remote/dev-B<path> under this device's credential (R5)."""
    import io
    import urllib.request
    from agents_store.db import connect
    from klanker.remote_dispatch import remote_turn_dispatch
    from klanker.session import bind_session

    ws = host.create("w1")
    _pair(host.dir)                                  # own id selfdev
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    bind_session(conn, "ses_1", "rhost1")
    conn.close()

    calls = []

    class Resp:
        status = 200
        headers = {"Content-Type": "text/event-stream"}
        _data = [b"data: ok\n\n"]
        def read(self, n=-1):
            return self._data.pop(0) if self._data else b""
        read1 = read
        def close(self):
            pass

    def fake_urlopen(req, timeout=0, **kw):
        calls.append(req)
        return Resp()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    import agents_relay.channel_client as _cc
    monkeypatch.setattr(_cc, "hub_token", lambda hub_id: "dev-tok")

    class Handler:
        headers = {"Accept": "text/event-stream"}
        wfile = io.BytesIO()
        def send_response(self, s): self.status = s
        def send_header(self, k, v): pass
        def end_headers(self): pass
        def _write_json(self, payload, status):
            self.status = status
            self.json_body = payload

    body = {"session": "ses_1", "workspace": "w1", "text": "hi"}
    assert remote_turn_dispatch(Handler(), "/v1/chat/stream", body)
    req = calls[0]
    assert req.full_url.endswith("/v1/remote/dev-rhost1/v1/chat/stream")
    assert req.headers["X-device-id"] == "selfdev"
    # unbound session stays local
    calls.clear()
    assert not remote_turn_dispatch(
        Handler(), "/v1/chat/stream", {"session": "free", "workspace": "w1"})
    assert calls == []


def test_remote_pair_warns_without_channel(host, capsys, monkeypatch):
    """Legacy remote pair with no hub channel row → loud warning."""
    import urllib.request
    from klanker import remotes_cli

    class Resp:
        status = 200
        def read(self, n=-1):
            return (b'{"ok": true, "mode": "remote", "host_id": "h9",'
                    b' "token": "t"}')
        def __enter__(self):
            return self
        def __exit__(self, *a):
            return False

    monkeypatch.setattr(
        urllib.request, "urlopen", lambda *a, **k: Resp())
    rc = remotes_cli._cmd_remote_pair(Namespace(
        name="vps", url="http://h9:8787", code="ABCD-EFGH", id=""))
    assert rc == 0
    assert "without a hub channel" in capsys.readouterr().err
