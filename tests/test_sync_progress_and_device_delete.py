"""Regression tests for Wave 6: user-plane node_id drain parity, moving sync progress, and DELETE /v1/devices/<id>."""

from __future__ import annotations

import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from agents_store.ingest import ingest

from klanker import mgmt, ownership, usersync, wssync


def test_user_deliver_once_clears_ops_authored_under_node_id(tmp_path):
    """Ops authored under spoke node_id must be delivered by _deliver_once, never stuck pending."""
    sent: list[tuple[str, dict]] = []
    worker = usersync.UserSync(
        "u_test",
        tmp_path,
        "dev-spoke-1",
        "hub-1",
        lambda kind, payload: sent.append((kind, payload)),
        local_node="host_abc123",
        peer_node="host_hub",
        origin_only=True,
        sign_envelope=False,
        verify_envelope=False,
    )
    try:
        ingest(
            worker.conn,
            "dev-spoke-1",
            1,
            "0000000000001.00000.dev-spoke-1",
            [("notif_pref:user_prefs", "notif_pref:updated_at", "2026-01-01T00:00:00Z", True)],
        )
        ingest(
            worker.conn,
            "notif@dev-spoke-1:prefs",
            2,
            "0000000000002.00000.dev-spoke-1",
            [("notif_pref:user_prefs", "notif_pref:updated_at", "2026-01-02T00:00:00Z", True)],
        )
        rt = usersync.UserSyncRuntime()
        assert rt._pending_ops_count(worker) == 2

        cursor = worker._deliver_once()
        assert cursor > 0
        assert len(sent) == 1
        frame = sent[0][1]
        envelopes = frame.get("envelopes") or []
        assert len(envelopes) == 2

        worker.book.ack("hub-1", cursor)
        assert rt._pending_ops_count(worker) == 0
    finally:
        worker.close()


def test_sync_runtime_tracks_moving_transfer_progress(monkeypatch):
    """transfer_done/transfer_total advance smoothly from 0/10 -> 6/10 -> 0/0 as acked progresses."""
    rt = wssync.SyncRuntime()
    state = {"pending": 10, "acked": 1}

    class _FakeBook:
        def acked(self, _peer):
            return state["acked"]

    worker = SimpleNamespace(
        ws_id="ws-demo",
        peer="dev-1",
        local_node="host_a",
        peer_node="host_b",
        node_id="dev-a",
        book=_FakeBook(),
        _db=threading.Lock(),
    )
    rt._hub = SimpleNamespace(connected_devices=lambda: ["dev-1"])
    rt._hub_workers[("ws-demo", "dev-1")] = worker
    monkeypatch.setattr(rt, "_pending_ops_count", lambda _w: state["pending"])

    rt._observe_worker(worker)
    ws_row = rt._workspace_states["ws-demo"]
    assert ws_row["state"] == "syncing"
    assert ws_row["transfer_done"] == 0
    assert ws_row["transfer_total"] == 10

    state["acked"] = 7
    state["pending"] = 4
    rt._observe_worker(worker)
    ws_row = rt._workspace_states["ws-demo"]
    assert ws_row["state"] == "syncing"
    assert ws_row["transfer_done"] == 6
    assert ws_row["transfer_total"] == 10

    state["acked"] = 11
    state["pending"] = 0
    rt._observe_worker(worker)
    ws_row = rt._workspace_states["ws-demo"]
    assert ws_row["state"] == "synced"
    assert "transfer_total" not in ws_row


def test_sync_status_payload_aggregates_ops_progress(monkeypatch):
    class _WsRt:
        def workspace_states(self):
            return {
                "ws-1": {"state": "synced", "pending_ops": 0, "last_synced_at": 1.0, "error": ""},
                "ws-2": {
                    "state": "syncing",
                    "pending_ops": 4,
                    "transfer_done": 6,
                    "transfer_total": 10,
                    "last_synced_at": 0.0,
                    "error": "",
                },
            }

        def hub_connected(self):
            return True

    class _UserRt:
        def user_plane_state(self, **_kw):
            return {
                "state": "syncing",
                "pending_ops": 5,
                "transfer_done": 15,
                "transfer_total": 20,
                "last_synced_at": 0.0,
                "error": "",
            }

        def hub_connected(self):
            return True

    monkeypatch.setattr(wssync, "_runtime", lambda: _WsRt())
    monkeypatch.setattr(usersync, "_runtime", lambda: _UserRt())
    monkeypatch.setattr("agents_workspace.Workspace.list_all", staticmethod(lambda: []))

    payload = mgmt._sync_status_payload()
    assert payload["phase"] == "syncing"
    assert payload["ops_done"] == 21
    assert payload["ops_total"] == 30
    assert payload["ops_pending"] == 9
    assert payload["transferring"] is True


def test_delete_revoked_device_dismisses_and_rejects_active(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_HOME", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    owner = host.ensure_owner_user()
    uid = owner.id
    ownership.merge_user_device(host, uid, "dev-active", label="MacBook", status="active")
    ownership.merge_user_device(host, uid, "dev-old", label="OldPC", status="revoked", revoked_at="2026-01-01T00:00:00Z")
    ownership.reconcile_user_machine_directory(host, strict=True)

    with pytest.raises(ValueError):
        ownership.dismiss_revoked_device(host, uid, "dev-active")

    with pytest.raises(KeyError):
        ownership.dismiss_revoked_device(host, uid, "dev-missing")

    # HTTP DELETE route rejects active device with 409, accepts revoked with 200.
    captured: list[tuple[int, dict]] = []

    class _FakeHandler:
        def _write_json(self, body, status=200):
            captured.append((status, body))

    monkeypatch.setattr(mgmt, "_operator_edge_allowed", lambda *_a, **_kw: True)

    assert mgmt._devices_route_impl(_FakeHandler(), "DELETE", "/v1/devices/dev-active", {}) is True
    assert captured[-1][0] == 409

    assert mgmt._devices_route_impl(_FakeHandler(), "DELETE", "/v1/devices/dev-old", {}) is True
    assert captured[-1][0] == 200
    assert captured[-1][1]["deleted"] is True

    # Dismissed revoked device disappears from canonical GET /v1/devices rows,
    # while negative ACL revocation remains stored durably.
    visible = mgmt._canonical_machine_rows(host, uid, strict=True)
    assert all(r["device_id"] != "dev-old" for r in visible)
    raw_old = [r for r in ownership.read_user_devices(host, uid) if r["device_id"] == "dev-old"]
    assert raw_old and raw_old[0]["status"] == "revoked" and raw_old[0]["dismissed"] is True
