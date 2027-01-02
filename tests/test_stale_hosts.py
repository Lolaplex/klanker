"""Ghost members are flagged against the canonical machine directory."""
from __future__ import annotations

from klanker import mgmt, ownership


def _row(device_id: str, label: str = "", **over) -> dict:
    return {"device_id": device_id, "host_id": "", "label": label, "role": "host",
            "online": False, "self": False, "leases": [], **over}


def _stale(rows: list[dict], liveness) -> dict[str, str]:
    out = mgmt._mark_stale_hosts({"hosts": rows}, liveness)
    return {row["device_id"]: row.get("stale", "") for row in out["hosts"]}


def test_revoked_and_orphaned_members_are_pruned():
    assert _stale([
        _row("dev-pc", "Office PC"),
        _row("0a1b2c3d4e5f", "Old PC", online=True),
        _row("5f4e3d2c1b0a", "5f4e3d2c1b0a"),
    ], {"dev-pc": True, "0a1b2c3d4e5f": False}) == {
        "dev-pc": ""}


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
    assert _stale([_row("5f4e3d2c1b0a")], None) == {"5f4e3d2c1b0a": ""}
    assert _stale([_row("5f4e3d2c1b0a")], {}) == {"5f4e3d2c1b0a": ""}


def test_liveness_reads_effective_owner_directory(tmp_path, monkeypatch):
    """Real fleet projection: credentials are granular, host ids machine-level."""
    import os

    from agents_workspace import Host

    for key in list(os.environ):
        if key.startswith(("AGENTS_", "KLANKER_")):
            monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    uid = host.ensure_owner_user().id

    ownership.upsert_user_machine(
        host, uid, "h1", display_name="Machine one",
        credential_ids=["d-old", "d-new"], status="active")
    ownership.upsert_user_machine(
        host, uid, "h2", display_name="Machine two",
        credential_ids=["d-gone"], status="revoked")
    ownership.upsert_user_device(host, uid, "d-old", status="revoked")
    ownership.upsert_user_device(host, uid, "d-new", label="current")
    ownership.upsert_user_device(host, uid, "d-gone", status="revoked")

    assert mgmt._owner_device_liveness(host) == {
        "d-old": False, "h1": True, "d-new": True, "d-gone": False, "h2": False}

    def broken(*_a, **_k):
        raise RuntimeError("store locked")

    monkeypatch.setattr(ownership, "read_user_machines", broken)
    assert mgmt._owner_device_liveness(host) is None
