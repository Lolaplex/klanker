"""klanker#284 oracle: workspace-share role proof may come from the upstream hub.

The spoke's local paired-device registry is empty in these tests. The upstream
hub answer is faked at the urllib boundary; relay wire behavior itself is tested
in the agents-relay worktree.
"""
import json
import urllib.error
import urllib.request
from argparse import Namespace

import pytest


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    return h


def _pair(host_dir, device_id="selfdev", hub_id="hub1", hub_url="http://hub"):
    clients = host_dir / "clients"
    clients.mkdir(parents=True, exist_ok=True)
    (clients / "hubs.json").write_text(json.dumps(
        {"hubs": {hub_id: {"device_id": device_id,
                           "hub_url": hub_url}}}))


def _write_hub_token(token="spoke-device-token"):
    from agents_workspace import write_secret

    # channel_client persists the hub-minted device credential under the
    # hub-link key on the spoke (HUB_<hub-id>_TOKEN). The DEVICE_<id>_TOKEN
    # key name is hub-side registry storage, not the spoke's copy.
    write_secret("HUB_HUB1_TOKEN", token, scope="host")


def _spoke(host):
    host.create("w1", label="shared")
    _pair(host.dir)
    _write_hub_token()
    assert not (host.dir / "clients" / "devices.json").exists()


class _Resp:
    def __init__(self, payload):
        self.payload = payload

    def read(self, n=-1):
        return json.dumps(self.payload).encode("utf-8")

    def close(self):
        pass


def _fake_role_upstream(monkeypatch, role):
    calls = []

    def fake_urlopen(req, timeout=0, **kw):
        calls.append(req)
        return _Resp({"role": role})

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    return calls


def test_empty_local_registry_shares_to_upstream_verified_host(host, monkeypatch):
    from klanker import wshare

    _spoke(host)
    calls = _fake_role_upstream(monkeypatch, "host")

    rc = wshare.cmd_ws_share(Namespace(id="w1", to="fleetdev", open=False))

    assert rc == 0
    assert len(calls) == 1
    req = calls[0]
    assert req.full_url == "http://hub/v1/hub/devices/fleetdev/role"
    headers = {k.lower(): v for k, v in req.headers.items()}
    assert headers["authorization"] == "Bearer spoke-device-token"
    assert headers["x-device-id"] == "selfdev"
    ws = host.workspace("w1")
    assert set(ws.sync_hosts) == {"selfdev", "fleetdev"}
    assert ws.sync_policy == "synced"


def test_empty_local_registry_refuses_when_upstream_unreachable(
        host, monkeypatch, capsys):
    from klanker import wshare

    _spoke(host)

    def fake_urlopen(req, timeout=0, **kw):
        raise urllib.error.URLError("hub offline")

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    rc = wshare.cmd_ws_share(Namespace(id="w1", to="fleetdev", open=False))

    assert rc == 2
    err = capsys.readouterr().err
    assert "upstream hub" in err
    assert "host-role" in err
    assert "hub host" in err
    assert "workspace invite" in err
    assert list(host.workspace("w1").sync_hosts or ()) == []


def test_local_non_host_answer_is_not_reclassified_upstream(
        host, monkeypatch, capsys):
    """The remote lookup fills an empty/unknown local answer only. A local
    non-host row remains authoritative-for-refusal even if a forged or stale
    upstream answer would say host."""
    from agents_relay.devices import mint_device
    from klanker import wshare

    _spoke(host)
    mint_device("fleetdev", role="client")
    calls = _fake_role_upstream(monkeypatch, "host")

    rc = wshare.cmd_ws_share(Namespace(id="w1", to="fleetdev", open=False))

    assert rc == 2
    assert calls == []
    assert "got client" in capsys.readouterr().err
    assert list(host.workspace("w1").sync_hosts or ()) == []


@pytest.mark.parametrize("role", ["client", "ws_member"])
def test_empty_local_registry_refuses_upstream_non_host(
        host, monkeypatch, capsys, role):
    from klanker import wshare

    _spoke(host)
    calls = _fake_role_upstream(monkeypatch, role)

    rc = wshare.cmd_ws_share(Namespace(id="w1", to="fleetdev", open=False))

    assert rc == 2
    assert len(calls) == 1
    err = capsys.readouterr().err
    assert "role 'host'" in err
    assert f"got {role}" in err
    assert "workspace invite" in err
    assert list(host.workspace("w1").sync_hosts or ()) == []


def test_upstream_404_is_unknown_not_host(host, monkeypatch, capsys):
    from klanker import wshare

    _spoke(host)

    def fake_urlopen(req, timeout=0, **kw):
        raise urllib.error.HTTPError(
            req.full_url, 404, "unknown device", None, None)

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    rc = wshare.cmd_ws_share(Namespace(id="w1", to="fleetdev", open=False))

    assert rc == 2
    err = capsys.readouterr().err
    assert "got unknown" in err
    assert list(host.workspace("w1").sync_hosts or ()) == []
