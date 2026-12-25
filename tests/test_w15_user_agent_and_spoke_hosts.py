"""klanker#183 (W15-01): outbound User-Agent on every urllib call site +
spoke_hosts degraded-peers resilience.

A Cloudflare-fronted hub answers the default ``Python-urllib`` UA with
Error 1010 (403), killing management HTTP while the SSE channel (which
carries ``agents-relay/device``) stays live. These tests prove every
outbound ``urllib.request.Request`` in src/klanker carries ``klanker/``
and that a non-200 /v1/hub/peers no longer paints a live link red.
"""
import io
import json
import logging
import sys
import urllib.request
from argparse import Namespace

import pytest
from agents_workspace import Host

from klanker import config_sense
from klanker import mgmt
from klanker import remote_dispatch as rd
from klanker import remotes_cli
from klanker import session as session_mod
from klanker import wshare
from klanker.outbound import outbound_headers, user_agent

# One payload satisfying every consumer in the call sites under test:
# ok/mode/token for pair redeem, code/pair_url for invite+pair minting,
# granted for leases, leases list for lease lookups, malformed=0 for the
# ws announce sender.
_KITCHEN_SINK = {
    "ok": True, "mode": "remote", "token": "tok", "host_id": "h1",
    "code": "ABCD-EFGH", "pair_url": "https://hub/#pair=x",
    "expires_in": 60, "granted": True, "leases": [], "malformed": 0,
}


class _FakeResp:
    """Minimal urllib response double: context manager, read/read1,
    status, close — the union of what the call sites consume."""

    def __init__(self, payload=None, status=200):
        self._payload = json.dumps(
            payload if payload is not None else _KITCHEN_SINK).encode()
        self._chunks = [self._payload]
        self.status = status
        self.headers = {"Content-Type": "application/json"}

    def read(self, *_a):
        return self._chunks.pop(0) if self._chunks else b""

    read1 = read

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_a):
        return False


@pytest.fixture
def captured(monkeypatch):
    """Capture every Request object handed to urllib.request.urlopen."""
    reqs = []

    def fake_urlopen(req, timeout=0, **kw):
        reqs.append(req)
        return _FakeResp()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    return reqs


def _ua(req) -> str:
    """urllib capitalizes header keys ('User-Agent' -> 'User-agent');
    compare case-insensitively."""
    for key, val in req.headers.items():
        if key.lower() == "user-agent":
            return val
    return ""


def _assert_klanker_ua(req) -> None:
    ua = _ua(req)
    assert ua, f"no User-Agent header on {req.full_url}"
    assert ua.startswith("klanker/"), f"bad UA {ua!r} on {req.full_url}"
    assert ua == user_agent()
    assert not ua.startswith("Python-urllib")


def _assert_all_klanker_ua(reqs) -> None:
    assert reqs, "no outbound request captured"
    for req in reqs:
        _assert_klanker_ua(req)


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    h.clients.mkdir(parents=True, exist_ok=True)
    return h


def _write_hubs(host, rows):
    p = host.clients / "hubs.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"hubs": rows}))


# --- outbound helper --------------------------------------------------------


def test_outbound_headers_shape():
    headers = outbound_headers()
    assert list(headers) == ["User-Agent"]
    assert headers["User-Agent"].startswith("klanker/")
    assert "Python-urllib" not in headers["User-Agent"]


# --- UA coverage: one live call site per module -----------------------------


def test_ua_mgmt_http_json(captured):
    status, _ = mgmt._http_json("http://hub.example/v1/hub/peers",
                                token="t", device_id="d")
    assert status == 200
    _assert_all_klanker_ua(captured)


def test_ua_wshare_post_ws_announce(captured):
    wshare._post_ws_announce(
        {"hub_url": "http://hub.example"}, "dev-me", "tok", {"ws": "w1"})
    _assert_all_klanker_ua(captured)
    assert captured[0].full_url.endswith("/v1/hub/send")


def test_ua_wshare_cmd_ws_invite(captured, host, monkeypatch):
    """Both the synchronous ws:announce AND the /v1/ws/invite POST."""
    host.create("w1")
    _write_hubs(host, {"hub1": {"hub_url": "http://hub.example",
                                "device_id": "dev-me"}})
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hid: "tok")
    rc = wshare.cmd_ws_invite(Namespace(id="w1", hub="", json=True))
    assert rc == 0
    urls = [r.full_url for r in captured]
    assert any(u.endswith("/v1/hub/send") for u in urls)
    assert any(u.endswith("/v1/ws/invite") for u in urls)
    _assert_all_klanker_ua(captured)


def test_ua_wshare_join_via_live_serve(captured, monkeypatch):
    import agents_workspace
    import klanker.daemon as daemon
    monkeypatch.setattr(daemon, "discover_live_serve",
                        lambda: "http://live.example")
    monkeypatch.setattr(agents_workspace, "resolve_relay_token",
                        lambda: "relay-tok")
    out, err, used = wshare._join_via_live_serve(
        "https://hub.example", "cred", "lbl")
    assert used and not err and out.get("ok")
    _assert_all_klanker_ua(captured)
    assert captured[0].full_url.endswith("/v1/hub/connect")


def test_ua_remote_dispatch_proxy_spoke(captured, monkeypatch):
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hid: "tok")

    class _Handler:
        headers = {"Accept": "application/json"}
        wfile = io.BytesIO()

        def send_response(self, _s):
            pass

        def send_header(self, _k, _v):
            pass

        def end_headers(self):
            pass

    ok = rd._proxy_spoke(
        _Handler(), {"hub_url": "http://hub.example",
                     "device_id": "dev-me"},
        "hub1", "dev-target", "/v1/chat/stream", {"text": "hi"}, 1)
    assert ok is True
    _assert_all_klanker_ua(captured)
    assert "/v1/remote/dev-target/v1/chat/stream" \
        in captured[0].full_url


def test_ua_remote_dispatch_hub_lease_call(captured, monkeypatch):
    monkeypatch.setattr(rd, "_hub_rows", lambda: {
        "hub1": {"hub_url": "http://hub.example", "device_id": "dev-me"}})
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hid: "tok")
    out = rd._hub_lease_call("acquire", "w1", "s1")
    assert out.get("granted") is True
    _assert_all_klanker_ua(captured)
    assert captured[0].full_url.endswith("/v1/hub/lease")


def test_ua_session_lease_holder_for(captured, monkeypatch):
    monkeypatch.setattr(rd, "_hub_rows", lambda: {
        "hub1": {"hub_url": "http://hub.example", "device_id": "dev-me"}})
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hid: "tok")
    # leases list is empty -> no holder, but the request went out
    assert session_mod._lease_holder_for("w1", "s1") == ""
    _assert_all_klanker_ua(captured)
    assert captured[0].full_url.endswith("/v1/hub/leases")


def test_ua_remotes_cli_pair_redeem(captured, host, capsys):
    rc = remotes_cli._cmd_remote_pair(Namespace(
        name="box", id="", url="https://hub.example", code="ABCD-1234"))
    assert rc == 0
    _assert_all_klanker_ua(captured)
    assert captured[0].full_url.endswith("/v1/pair/redeem")
    capsys.readouterr()  # drop the hub-channel warning noise


def test_ua_remotes_cli_pair_create(captured, monkeypatch):
    import agents_workspace
    import klanker.daemon as daemon
    import klanker.qr as qr
    monkeypatch.setattr(daemon, "discover_live_serve",
                        lambda: "http://live.example")
    monkeypatch.setattr(agents_workspace, "resolve_relay_token",
                        lambda: "relay-tok")
    monkeypatch.setattr(qr, "render_qr_unicode", lambda _s: "")

    class _Tty:
        """cmd_pair refuses non-TTY stdout; wrap the capture stream."""

        def isatty(self):
            return True

        def write(self, s):
            return len(s)

        def flush(self):
            pass

    monkeypatch.setattr(sys, "stdout", _Tty())
    rc = remotes_cli.cmd_pair(Namespace(
        ws="", hub="", remote=True, ttl=60))
    assert rc == 0
    _assert_all_klanker_ua(captured)
    assert captured[0].full_url.endswith("/v1/pair/create")


def test_ua_config_sense_probe_url(captured):
    assert config_sense._probe_url("http://mcp.example/health",
                                   open_url=None) == "ok"
    _assert_all_klanker_ua(captured)


# --- spoke_hosts degraded-peers resilience -----------------------------------


class _Rt:
    def __init__(self, connected, collisions=None):
        self._connected = connected
        self._collisions = collisions or []

    def client_connected(self, _hid):
        return self._connected

    def pending_collisions(self, ws_id=""):
        return [row for row in self._collisions if not ws_id or row.get("ws") == ws_id]


def _spoke_setup(host, monkeypatch, *, connected):
    _write_hubs(host, {"hub1": {"hub_url": "http://hub.example",
                                "device_id": "dev-me",
                                "label": "hubbox"}})
    monkeypatch.setattr(mgmt, "_runtime", lambda: _Rt(connected))
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hid: "tok")


def test_spoke_hosts_degraded_when_connected_and_peers_403(
        host, monkeypatch, caplog):
    _spoke_setup(host, monkeypatch, connected=True)

    def fake_http(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 403, {}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    with caplog.at_level(logging.WARNING, logger="klanker.mgmt"):
        out = mgmt.spoke_hosts("missing-ws")
    assert out is not None
    assert out["hub_offline"] is False
    assert out["peers_degraded"] is True
    assert out["peers_synthesized"] is True
    ids = [r["device_id"] for r in out["hosts"]]
    assert "hub1" in ids          # hub row present
    assert "dev-me" in ids        # self row present
    mine = out["hosts"][ids.index("dev-me")]
    assert mine["self"] is True
    assert any("/v1/hub/peers returned 403" in r.getMessage()
               for r in caplog.records)


def test_spoke_hosts_not_degraded_when_peers_200(host, monkeypatch):
    _spoke_setup(host, monkeypatch, connected=True)

    def fake_http(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 200, {"peers": [
                {"device_id": "dev-me", "label": "devbox",
                 "role": "host", "online": True},
                {"device_id": "dev-other", "label": "other",
                 "role": "host", "online": True}]}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    out = mgmt.spoke_hosts("missing-ws")
    assert out is not None
    assert out["hub_offline"] is False
    assert out["peers_degraded"] is False
    assert out["peers_synthesized"] is False
    ids = [r["device_id"] for r in out["hosts"]]
    assert "dev-other" in ids


def test_spoke_hosts_none_when_not_connected_and_peers_403(
        host, monkeypatch):
    _spoke_setup(host, monkeypatch, connected=False)

    def fake_http(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 403, {}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    assert mgmt.spoke_hosts("missing-ws") is None


def test_spoke_hosts_404_health_fallback_synthesizes(host, monkeypatch):
    _spoke_setup(host, monkeypatch, connected=True)

    def fake_http(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 404, {}
        if url.endswith("/health"):
            return 200, {}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    out = mgmt.spoke_hosts("missing-ws")
    assert out is not None
    assert out["peers_synthesized"] is True
    assert out["hub_offline"] is False
    assert out["peers_degraded"] is False


def test_spoke_hosts_none_on_transport_failure(host, monkeypatch):
    _spoke_setup(host, monkeypatch, connected=True)
    monkeypatch.setattr(mgmt, "_http_json", lambda url, **_kw: (0, {}))
    assert mgmt.spoke_hosts("missing-ws") is None


def test_spoke_hosts_flags_sync_rejected_on_workspace_hosts_403(host, monkeypatch):
    _spoke_setup(host, monkeypatch, connected=True)
    host.create("default", label="mainpc")
    host.update_workspace(
        "default",
        sync_policy="synced",
        sync_hosts=["dev-me"],
        execution={"owner": "dev-me"},
    )

    def fake_http_bootstrapping(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 200, {"peers": [
                {"device_id": "dev-me", "label": "devbox",
                 "role": "host", "online": True}]}
        if url.endswith("/v1/workspaces/default/hosts"):
            return 403, {"error": "forbidden"}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http_bootstrapping)
    boot_out = mgmt.spoke_hosts("default")
    assert boot_out is not None
    assert not boot_out.get("sync_rejected")
    assert boot_out.get("sync_state") == "bootstrapping"

    def fake_http_collision(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 200, {"peers": [
                {"device_id": "dev-me", "label": "devbox",
                 "role": "host", "online": True}]}
        if url.endswith("/v1/workspaces/default/hosts"):
            return 409, {"error": "workspace_id_collision"}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http_collision)
    out = mgmt.spoke_hosts("default")
    assert out is not None
    assert out.get("sync_rejected") is True
    assert "collision" in str(out.get("sync_error") or "").lower()
    roles = [r.get("role") for r in out["hosts"]]
    assert "hub" not in roles


def test_spoke_hosts_exposes_pending_collision_on_local_workspace(host, monkeypatch):
    collision = {
        "hub": "hub1",
        "ws": "default",
        "stored_at": 123,
        "frame": {
            "ws": "default",
            "label": "shared-mainpc",
            "owner": "dev-remote",
            "sync_hosts": ["dev-remote", "dev-me"],
            "seq": 44,
        },
    }
    _write_hubs(host, {"hub1": {"hub_url": "http://hub.example",
                                "device_id": "dev-me",
                                "label": "hubbox"}})
    monkeypatch.setattr(mgmt, "_runtime", lambda: _Rt(True, [collision]))
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hid: "tok")
    host.create("default", label="local-mainpc")

    def fake_http(url, **_kw):
        if url.endswith("/v1/hub/peers"):
            return 200, {"peers": []}
        return 500, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    out = mgmt.spoke_hosts("default")
    assert out is not None
    assert out["sync_policy"] == "local"
    assert out["pending_collisions"] == [{
        "hub": "hub1",
        "ws": "default",
        "label": "shared-mainpc",
        "owner": "dev-remote",
        "sync_hosts": ["dev-remote", "dev-me"],
        "seq": 44,
        "stored_at": 123,
    }]
