"""Ghost members are flagged against the canonical machine directory."""
from __future__ import annotations

from klanker import mgmt, ownership


def _row(device_id: str, label: str = "", **over) -> dict:
    return {"device_id": device_id, "host_id": "", "label": label, "role": "host",
            "online": False, "self": False, "leases": [], **over}


def _stale(rows: list[dict], liveness) -> dict[str, str]:
    out = mgmt._mark_stale_hosts({"hosts": rows}, liveness)
    return {row["device_id"]: row.get("stale", "") for row in out["hosts"]}


def test_revoked_and_orphaned_members_are_flagged_not_dropped():
    assert _stale([
        _row("dev-pc", "FelixPC"),
        _row("879890fbe06c", "Old PC", online=True),
        _row("868c308849e7", "868c308849e7"),
    ], {"dev-pc": True, "879890fbe06c": False}) == {
        "dev-pc": "", "879890fbe06c": "revoked", "868c308849e7": "orphaned"}


def test_self_hub_guests_and_busy_unknowns_stay_live():
    rows = [
        _row("dev-me", self=True),
        _row("hub-1", role="hub"),
        _row("guest-1", "Anna Laptop"),
        _row("aaaaaaaaaaaa", online=True),
        _row("bbbbbbbbbbbb", leases=[{"session": "s1"}]),
        _row("old-credential", "PC", host_id="host-pc"),
    ]
    liveness = {"dev-me": False, "old-credential": False, "host-pc": True}
    assert set(_stale(rows, liveness).values()) == {""}


def test_unknown_liveness_flags_nothing():
    assert _stale([_row("868c308849e7")], None) == {"868c308849e7": ""}
    assert _stale([_row("868c308849e7")], {}) == {"868c308849e7": ""}


def test_liveness_reads_effective_owner_directory(monkeypatch):
    monkeypatch.setattr(ownership, "owner_uid", lambda *_a, **_k: "u1")
    monkeypatch.setattr(ownership, "read_user_devices_with_machines", lambda *_a, **_k: [
        {"device_id": "d-old", "host_id": "h1", "status": "revoked"},
        {"device_id": "d-new", "host_id": "h1", "status": "active"},
        {"device_id": "d-gone", "host_id": "h2", "status": "revoked"},
    ])
    assert mgmt._owner_device_liveness(object()) == {
        "d-old": False, "h1": True, "d-new": True, "d-gone": False, "h2": False}

    def broken(*_a, **_k):
        raise RuntimeError("store locked")

    monkeypatch.setattr(ownership, "read_user_devices_with_machines", broken)
    assert mgmt._owner_device_liveness(object()) is None
