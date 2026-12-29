"""Tests for server hub auto-election, hub switching, device disconnect/revoke/delete,
and replicated workspace display labels across devices.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from agents_workspace import Host

from klanker import hub_topology, mgmt, ownership


def _setup_host(tmp_path, monkeypatch, name: str = "host"):
    root = tmp_path / name
    root.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("AGENTS_HOST_DIR", str(root))
    monkeypatch.setenv("AGENTS_DIR", str(root))
    monkeypatch.setenv("AGENTS_HOME", str(root))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    return Host.from_env()


def test_detect_host_kind_distinguishes_server_from_desktop():
    vps = hub_topology.detect_host_kind(
        advertised_url="https://klanker.example.com",
        bind_host="0.0.0.0",
        platform_name="linux",
        env={"AGENTS_RELAY_PUBLIC_URL": "https://klanker.example.com"},
        in_container=True,
    )
    assert vps["host_kind"] == "server"
    assert vps["is_server"] is True
    assert vps["hub_score"] >= 70

    lan_server = hub_topology.detect_host_kind(
        advertised_url="http://192.168.1.10:8787",
        bind_host="0.0.0.0",
        platform_name="linux",
        env={},
        in_container=False,
    )
    assert lan_server["host_kind"] == "server"
    assert lan_server["is_server"] is True

    windows_pc = hub_topology.detect_host_kind(
        advertised_url="http://192.168.1.25:8787",
        bind_host="0.0.0.0",
        platform_name="win32",
        env={"KLANKER_DESKTOP": "1"},
        in_container=False,
    )
    assert windows_pc["host_kind"] == "desktop"
    assert windows_pc["is_server"] is False

    mac_laptop = hub_topology.detect_host_kind(
        advertised_url="http://192.168.1.30:8787",
        bind_host="127.0.0.1",
        platform_name="darwin",
        env={},
        in_container=False,
    )
    assert mac_laptop["host_kind"] == "desktop"
    assert mac_laptop["is_server"] is False

    # Server connecting to desktop should auto-flip so the server becomes hub.
    assert hub_topology.should_flip_hub_to_local(vps, windows_pc) is True
    assert hub_topology.should_flip_hub_to_local(lan_server, windows_pc) is True
    # Desktop connecting to server must NEVER steal hub from the server.
    assert hub_topology.should_flip_hub_to_local(windows_pc, vps) is False
    # Server without reachable network address must NOT flip.
    unreachable_server = {**vps, "advertised_url": "http://127.0.0.1:8787"}
    assert hub_topology.should_flip_hub_to_local(unreachable_server, windows_pc) is False
    # Do not fight an already-elected server hub.
    assert hub_topology.should_flip_hub_to_local(vps, {**windows_pc, "has_server_hub": True}) is False


def test_hub_connect_auto_flips_when_server_connects_to_pc(tmp_path, monkeypatch):
    host = _setup_host(tmp_path, monkeypatch, "server-host")
    owner = host.ensure_owner_user()
    own_hid = str(host.host_id())
    monkeypatch.setenv("KLANKER_HOST_KIND", "server")
    monkeypatch.setenv("AGENTS_RELAY_PUBLIC_URL", "https://server.example.com")

    disconnected: list[str] = []
    http_calls: list[tuple[str, str, dict | None]] = []

    monkeypatch.setattr(
        "agents_relay.channel_client.connect_hub",
        lambda url, code, **kw: {
            "hub_id": "host_pc_001",
            "device_id": "dev-server-on-pc",
            "hub_url": url,
            "ws": "",
            "reused": False,
        },
    )
    monkeypatch.setattr("agents_relay.channel_client.hub_token", lambda hid: "tok-server-on-pc")
    monkeypatch.setattr(
        "agents_relay.pairing.create_pair",
        lambda **kw: {"code": "SRVR-9999", "token": "tok-pair-server", "host_id": own_hid},
    )
    monkeypatch.setattr(mgmt, "_hub_rows", lambda: {"host_pc_001": {"hub_url": "http://192.168.1.20:8787", "owner_link": True}})
    monkeypatch.setattr(mgmt, "_write_hub_rows", lambda rows: None)

    def fake_http(url, *, token="", method="GET", body=None, **kw):
        http_calls.append((method, url, body))
        if url.endswith("/v1/klanker/hub/profile"):
            return 200, {
                "ok": True,
                "host_id": "host_pc_001",
                "host_kind": "desktop",
                "is_server": False,
                "hub_score": 0,
                "has_server_hub": False,
            }
        if url.endswith("/v1/klanker/hub/adopt"):
            return 200, {"ok": True, "adopted": True, "hub_id": own_hid}
        return 404, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    monkeypatch.setattr(mgmt, "hub_disconnect", lambda hid: (disconnected.append(hid), {"ok": True, "hub_id": hid})[1])

    res = mgmt.hub_connect({"url": "http://192.168.1.20:8787", "code": "PC12-3456"})
    assert res["ok"] is True
    assert res.get("role_flipped") is True
    assert res.get("hub_elected") == "local"
    assert res.get("hub_host_id") == own_hid
    assert disconnected == ["host_pc_001"]
    adopt_calls = [c for c in http_calls if c[1].endswith("/v1/klanker/hub/adopt")]
    assert len(adopt_calls) == 1
    assert adopt_calls[0][2]["hub_url"] == "https://server.example.com"
    assert adopt_calls[0][2]["code"] == "tok-pair-server"

    machines = {m["host_id"]: m for m in ownership.read_user_machines(host, owner.id)}
    assert machines[own_hid]["role"] == "hub"


def test_hub_adopt_rejects_ws_member_and_keeps_promoted_hub_active(tmp_path, monkeypatch):
    host = _setup_host(tmp_path, monkeypatch, "pc-host")
    owner = host.ensure_owner_user()
    own_hid = str(host.host_id())

    ownership.merge_user_machine(
        host, owner.id, "host_srv",
        display_name="VPS Server", role="host", status="active",
        credential_ids=["dev-srv-cred"],
    )

    # Guest ws_member tokens must be refused fail-closed.
    denied = mgmt.hub_adopt(
        {"hub_url": "https://server.example.com", "code": "SRVR-1111"},
        caller_device_id="dev-guest",
        caller_role="ws_member",
        is_operator=False,
    )
    assert denied["ok"] is False
    assert denied["status"] == 403

    # Active owner host device is allowed; inbound credential is dropped without
    # marking the newly promoted server hub as revoked.
    dropped: list[str] = []
    monkeypatch.setattr(
        mgmt,
        "hub_connect",
        lambda body: {
            "ok": True,
            "hub_id": "host_srv",
            "device_id": "dev-pc-on-srv",
            "connected": True,
        },
    )
    monkeypatch.setattr(ownership, "remove_transport_credential_only", lambda did: (dropped.append(did), True)[1])
    monkeypatch.setattr("agents_relay.devices.load_devices", lambda: {"dev-srv-cred": {"host_id": "host_srv", "role": "host"}})

    ok = mgmt.hub_adopt(
        {"hub_url": "https://server.example.com", "code": "SRVR-1111", "hub_label": "VPS Server", "switch_hub": True},
        caller_device_id="dev-srv-cred",
        caller_role="host",
        is_operator=False,
    )
    assert ok["ok"] is True
    assert ok["hub_id"] == "host_srv"
    assert "dev-srv-cred" in dropped

    machines = {m["host_id"]: m for m in ownership.read_user_machines(host, owner.id)}
    assert machines["host_srv"]["status"] == "active"
    assert machines["host_srv"]["role"] == "hub"
    assert machines.get(own_hid, {}).get("role", "host") != "hub"


def test_make_hub_and_disconnect_routes(tmp_path, monkeypatch):
    host = _setup_host(tmp_path, monkeypatch, "route-host")
    owner = host.ensure_owner_user()
    uid = owner.id
    own_hid = str(host.host_id())

    ownership.merge_user_machine(host, uid, own_hid, display_name="My PC", role="hub", status="active")
    ownership.merge_user_machine(
        host, uid, "host_vps",
        display_name="My VPS", role="host", host_kind="server",
        advertised_url="https://vps.example.com", status="active",
        credential_ids=["dev-vps-1", "dev-vps-2"],
    )

    captured: list[tuple[int, dict]] = []

    class _FakeHandler:
        headers = {"Content-Length": "0"}

        def _write_json(self, body, status=200):
            captured.append((status, body))

        def send_error(self, code, msg=""):
            captured.append((code, {"error": msg}))

    monkeypatch.setattr(mgmt, "_operator_edge_allowed", lambda *_a, **_kw: True)
    monkeypatch.setattr(mgmt, "_HUB_TRANSFER_WAIT_SEC", 0.0)

    # Switching hub to the VPS writes a hub_transfer request onto the VPS machine row.
    assert mgmt._devices_route_impl(_FakeHandler(), "POST", "/v1/devices/host_vps/make-hub", {}) is True
    assert captured[-1][0] == 200
    assert captured[-1][1]["hub_host_id"] == "host_vps"
    vps_row = next(m for m in ownership.read_user_machines(host, uid) if m["host_id"] == "host_vps")
    assert isinstance(vps_row.get("hub_transfer"), dict)
    assert vps_row["hub_transfer"]["target_host_id"] == "host_vps"

    # Disconnect by host_id revokes ALL credentials of a multi-credential machine,
    # and DELETE /v1/devices/<host_id> cleanly dismisses ALL of them without 409/404.
    ownership.merge_user_device(host, uid, "dev-vps-1", label="My VPS", status="active")
    ownership.merge_user_device(host, uid, "dev-vps-2", label="My VPS", status="active")
    monkeypatch.setattr("agents_relay.devices.revoke_device", lambda _d: False)

    assert mgmt._devices_route_impl(_FakeHandler(), "POST", "/v1/devices/host_vps/disconnect", {}) is True
    assert captured[-1][0] == 200
    assert captured[-1][1]["status"] == "revoked"
    assert set(captured[-1][1]["credential_ids"]) == {"dev-vps-1", "dev-vps-2"}

    # Permanently deleting the revoked multi-credential device by host_id succeeds
    # and removes it from GET /v1/devices.
    assert mgmt._devices_route_impl(_FakeHandler(), "DELETE", "/v1/devices/host_vps", {}) is True
    assert captured[-1][0] == 200
    assert captured[-1][1]["deleted"] is True
    visible = mgmt._canonical_machine_rows(host, uid, strict=True)
    assert all(r["host_id"] != "host_vps" for r in visible)


def test_disconnect_hub_link_and_self_unpairs_outbound_links(tmp_path, monkeypatch):
    host = _setup_host(tmp_path, monkeypatch, "spoke-host")
    host.ensure_owner_user()

    links = {"hub_srv": {"hub_url": "https://srv.example.com", "device_id": "dev-on-srv", "owner_link": True}}
    monkeypatch.setattr(mgmt, "_hub_rows", lambda: dict(links))
    monkeypatch.setattr(mgmt, "hub_disconnect", lambda hid: (links.pop(hid, None), {"ok": True, "hub_id": hid})[1])
    monkeypatch.setattr(mgmt, "_operator_edge_allowed", lambda *_a, **_kw: True)

    captured: list[tuple[int, dict]] = []

    class _FakeHandler:
        def _write_json(self, body, status=200):
            captured.append((status, body))

    assert mgmt._devices_route_impl(_FakeHandler(), "POST", "/v1/devices/hub_srv/disconnect", {}) is True
    assert captured[-1][0] == 200
    assert captured[-1][1]["disconnected"] == "hub_link"
    assert "hub_srv" not in links


def test_disconnecting_this_device_keeps_the_links_to_other_peoples_hubs(tmp_path, monkeypatch):
    _setup_host(tmp_path, monkeypatch)
    links = {"own": {"owner_link": True}, "old": {}, "friend": {"owner_link": False}}
    monkeypatch.setattr(mgmt, "_hub_rows", lambda: dict(links))
    monkeypatch.setattr(mgmt, "hub_disconnect", lambda hid: (links.pop(hid, None), {"ok": True, "hub_id": hid})[1])

    class Handler:
        relay_secret = ""
        headers: dict = {}

        def _write_json(self, payload, status):
            self.out = (status, payload)

    monkeypatch.setattr(mgmt, "_operator_edge_allowed", lambda *a, **k: True)
    h = Handler()
    assert mgmt._devices_route_impl(h, "POST", "/v1/devices/self/disconnect", {}) is True
    assert h.out[0] == 200
    assert list(links) == ["friend"]


def test_synced_workspace_preserves_and_updates_display_label_across_devices(tmp_path, monkeypatch):
    host_a = _setup_host(tmp_path, monkeypatch, "ws-label-device-a")
    owner_a = host_a.ensure_owner_user()
    uid = owner_a.id

    # Device A creates a non-home workspace with human display label different from its id.
    host_a.create("home", label="Home")
    host_a.create("proj-alpha", label="Projekt Alpha", sync_policy="synced", sync_hosts=[])
    enrolled = ownership.enroll_local_workspaces(host_a, node="host_a")
    assert "proj-alpha" in enrolled["enrolled"]

    catalog_a = {r["workspace_id"]: r for r in ownership.read_user_workspaces(host_a, uid)}
    assert catalog_a["proj-alpha"]["label"] == "Projekt Alpha"

    # Simulate Device B receiving the replicated user_ws catalog row before the workspace exists locally.
    host_b = _setup_host(tmp_path, monkeypatch, "ws-label-device-b")
    host_b.set_owner_user(uid)
    host_b.ensure_owner_user()
    ownership.upsert_user_workspace(
        host_b, uid, "proj-alpha",
        role="owner",
        origin_host_id=catalog_a["proj-alpha"]["origin_host_id"],
        label=catalog_a["proj-alpha"]["label"],
        node="host_a",
    )
    assert not host_b.workspace_exists("proj-alpha")

    ownership.reconcile_user_wide_state(host_b, node="host_b")
    assert host_b.workspace_exists("proj-alpha")
    ws_b = host_b.workspace("proj-alpha")
    assert ws_b.label == "Projekt Alpha", f"expected synced display label, got {ws_b.label!r}"

    # Simulate an older peer that already materialized a fallback label=ws_id;
    # reconcile heals it back to the replicated human label.
    host_b.update_workspace("proj-alpha", label="proj-alpha")
    assert host_b.workspace("proj-alpha").label == "proj-alpha"
    ownership.reconcile_user_wide_state(host_b, node="host_b")
    assert host_b.workspace("proj-alpha").label == "Projekt Alpha"

    # Explicit rename propagates to catalog and updates existing local workspaces.
    ownership.upsert_user_workspace(
        host_b, uid, "proj-alpha",
        label="Projekt Alpha Neu", force_label=True, node="host_a",
    )
    ownership.reconcile_user_wide_state(host_b, node="host_b")
    assert host_b.workspace("proj-alpha").label == "Projekt Alpha Neu"
    # _device_workspace_catalog also reports the human label, not raw ws_id.
    dev_ws = {w["id"]: w["label"] for w in mgmt._device_workspace_catalog(host_b, uid)}
    assert dev_ws["proj-alpha"] == "Projekt Alpha Neu"
