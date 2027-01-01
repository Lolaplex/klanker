"""Hub idle-peer semantics and owner-fleet ghost pruning."""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from agents_workspace import Host

from klanker import mgmt, wssync


def _host_row(device_id: str, label: str = "", **overrides) -> dict:
    return {
        "device_id": device_id,
        "host_id": "",
        "label": label,
        "role": "host",
        "online": False,
        "self": False,
        "leases": [],
        **overrides,
    }


def test_mark_stale_hosts_drops_ghosts_and_prunes_dead_sync_hosts():
    rows = [
        _host_row("dev-self", self=True),
        _host_row("dev-active", "Active peer", online=True),
        _host_row("dev-revoked", "Old peer"),
        _host_row("0a1b2c3d4e5f", "0a1b2c3d4e5f"),
        _host_row("guest-1", "Ada laptop", role="guest_sync_only"),
    ]
    out = mgmt._mark_stale_hosts(
        {
            "hosts": rows,
            "sync_hosts": ["dev-active", "dev-revoked", "unknown-peer"],
        },
        {"dev-self": False, "dev-active": True, "dev-revoked": False},
    )

    assert [row["device_id"] for row in out["hosts"]] == [
        "dev-self",
        "dev-active",
        "guest-1",
    ]
    assert all("stale" not in row for row in out["hosts"])
    assert out["sync_hosts"] == ["dev-active", "unknown-peer"]


def test_classify_sync_reason_hub_waiting_offline_is_idle_not_retryable():
    assert wssync._classify_sync_reason("waiting", "", "hub", False) == (
        "peers_offline",
        False,
    )
    assert wssync._classify_sync_reason("offline", "", "hub", False) == (
        "peers_offline",
        False,
    )


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    return host


def _machine_row(host_id: str, device_id: str, label: str, **overrides) -> dict:
    return {
        "host_id": host_id,
        "device_id": device_id,
        "label": label,
        "display_name": label,
        "credential_ids": [device_id],
        "is_self": False,
        "status": "active",
        "revoked_at": "",
        **overrides,
    }


class EmptyHubRuntime:
    _hub = SimpleNamespace(connected_devices=lambda: [])

    def workspace_states(self):
        return {}

    def hub_connected(self):
        return True


def test_hub_offline_peers_are_synced_idle_and_ghosts_leave_affected_devices(
        host_env, monkeypatch):
    host_env.ensure_owner_user()
    ws = host_env.create("fleet", sync_policy="synced", sync_hosts=[])
    machine_rows = [
        _machine_row("host-self", "dev-self", "This machine", is_self=True),
        _machine_row("host-offline", "dev-offline", "Offline laptop"),
        _machine_row(
            "host-revoked",
            "dev-revoked",
            "Revoked ghost",
            status="revoked",
            revoked_at="2026-01-01T00:00:00Z",
        ),
        _machine_row(
            "host-dismissed",
            "dev-dismissed",
            "Dismissed ghost",
            status="revoked",
            revoked_at="2026-01-01T00:00:00Z",
            dismissed=True,
        ),
    ]
    monkeypatch.setattr(mgmt, "_canonical_machine_rows", lambda *args, **kwargs: machine_rows)
    monkeypatch.setattr(mgmt, "_hub_rows", lambda: {})
    monkeypatch.setattr(
        mgmt,
        "_owner_device_liveness",
        lambda host: {
            "dev-self": True,
            "dev-offline": True,
            "dev-revoked": False,
            "dev-dismissed": False,
        },
    )
    monkeypatch.setattr(mgmt, "_runtime", lambda: EmptyHubRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    payload = mgmt._sync_status_payload()
    row = payload["workspaces"][ws.id]

    assert row["state"] == "waiting"
    assert row["reason_code"] == "peers_offline"
    assert row["retryable"] is False
    assert payload["phase"] == "waiting"
    assert [device["device_id"] for device in row["affected_devices"]] == ["dev-offline"]
    assert row["affected_devices"][0]["online"] is False
