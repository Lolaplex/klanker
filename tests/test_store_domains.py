"""Shared sync-domain registry: every attr a replicated op may carry
must be registered on hub AND spokes or ingest drops it as
``unknown_attr`` (klanker w20b — session/persona tombstones)."""
import pytest


@pytest.fixture
def conn(tmp_path):
    from agents_store.db import connect

    c = connect(tmp_path / "store.db", check_same_thread=False)
    yield c
    c.close()


def _attrs(conn) -> set[str]:
    return {r[0] for r in conn.execute("SELECT name FROM attr")}


def test_ensure_domains_registers_session_deleted(conn):
    """session:deleted tombstones replicate cleanly between hub and
    spokes — before w20b the attr was missing from the registry, so
    deletion datoms died as unknown_attr refusals on every peer and a
    deleted session resurrected on synced copies."""
    from klanker.store_domains import ensure_domains

    ensure_domains(conn)
    assert "session:deleted" in _attrs(conn)


def test_ensure_domains_registers_persona_lifecycle(conn):
    from klanker.store_domains import ensure_domains

    ensure_domains(conn)
    assert "persona:archived" in _attrs(conn)
    assert "persona:deleted" in _attrs(conn)


def test_ensure_domains_idempotent(conn):
    from klanker.store_domains import ensure_domains

    ensure_domains(conn)
    ensure_domains(conn)
    assert "session:deleted" in _attrs(conn)


def test_session_deleted_ingest_roundtrip(conn):
    """A replicated session tombstone datom ingests without refusal once
    the domain is registered — the exact frame shape relay storeproj
    mints (agents-relay#45)."""
    from agents_store.ingest import ingest
    from klanker.store_domains import ensure_domains

    ensure_domains(conn)
    res = ingest(
        conn, "relay@nodeA:ses_1", 1, "0000000000001.00000.nodeA",
        [("session:ses_1", "session:deleted", "true", True)],
    )
    assert getattr(res, "applied", 0) + getattr(res, "dupes", 0) >= 1
    rows = conn.execute(
        "SELECT v FROM v_current WHERE e = 'session:ses_1'"
        " AND a = 'session:deleted'").fetchall()
    assert rows and str(rows[0][0]) == "true"


def test_msg_attrs_cover_session_lifecycle():
    from klanker.msgsync import MSG_ATTRS

    for attr in ("session:host", "session:title", "session:last_active",
                 "session:deleted", "msg:deleted"):
        assert attr in MSG_ATTRS, attr
