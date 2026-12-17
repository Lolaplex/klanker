"""Focused unit tests for op-log fleet trust helpers."""
import pytest

pytest.importorskip("agents_wire")

from agents_store import connect  # noqa: E402
from agents_store.ingest import ingest  # noqa: E402

from klanker.msgsync import actor, next_seq  # noqa: E402
from klanker.store_domains import ensure_domains  # noqa: E402


def _conn(tmp_path):
    conn = connect(tmp_path / "store.db")
    ensure_domains(conn)
    conn.commit()
    return conn


def _seed_fleet_key(conn, did, device_id, *, active=True):
    from agents_wire.hlc import fresh_ord

    entity = f"fleet_key:{did}"
    origin = actor("proj", "testnode", "fleet_key_seed")
    res = ingest(conn, origin, next_seq(conn, origin), fresh_ord(conn, "testnode"), [
        (entity, "fleet_key:did", did, True),
        (entity, "fleet_key:device_id", device_id, True),
        (entity, "fleet_key:role", "host", True),
        (entity, "fleet_key:host_id", device_id, True),
        (entity, "fleet_key:active", "true" if active else "false", True),
    ])
    assert not res.refused
    conn.commit()


def test_heal_rejects_malformed_hub_identity(tmp_path):
    from klanker.oplog_auth import heal_hub_fleet_key, store_fleet_key_directory

    conn = _conn(tmp_path)
    try:
        assert heal_hub_fleet_key(conn, hub_id="", hub_did="did:key:zHub") is False
        assert heal_hub_fleet_key(conn, hub_id="hub1", hub_did="") is False
        assert heal_hub_fleet_key(conn, hub_id="hub1", hub_did="not-a-did") is False
        assert store_fleet_key_directory(conn) == {}
    finally:
        conn.close()


@pytest.mark.parametrize("active", [True, False])
def test_heal_same_did_never_reactivates_or_duplicates(tmp_path, active):
    from klanker.oplog_auth import heal_hub_fleet_key, store_fleet_key_directory

    did = "did:key:zHubAlreadyPinned"
    conn = _conn(tmp_path)
    try:
        _seed_fleet_key(conn, did, "hub1", active=active)
        before = store_fleet_key_directory(conn)
        assert heal_hub_fleet_key(conn, hub_id="hub1", hub_did=did) is False
        after = store_fleet_key_directory(conn)
        assert after == before
        assert after[did]["active"] is active
    finally:
        conn.close()
