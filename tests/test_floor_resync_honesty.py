"""klanker#326: a nonzero compaction floor must HALT the peer sync loudly
instead of looping the structurally broken cursor-0 resync.

Resetting acked to 0 can never bridge a nonzero floor — the missing txs
are physically gone, so ops_since(0) raises ResyncRequired forever. The
honest v1 bounded-full-history contract: log loud, emit sync.floor_blocked,
return -1, never touch the peer book, never emit a resync frame.
"""
import sqlite3
from pathlib import Path

import pytest
from agents_store import connect
from agents_store.ingest import ingest


def _seed_ops(conn):
    # syncable attr rows so ops_since produces real envelopes
    conn.execute(
        "INSERT OR IGNORE INTO attr (name, value_type, cardinality, doc)"
        " VALUES ('msg:text', 'text', 'one', 'test')")
    conn.commit()
    for i in range(1, 4):
        ingest(conn, "nodeA", i, f"000000000000{i}.00000.nodeA",
               [(f"e{i}", "msg:text", f"hello{i}", True)])
    conn.commit()


def _set_floor(conn, floor: int) -> None:
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('floor_tx', ?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (str(floor),))
    conn.commit()


class _Events:
    def __init__(self):
        self.rows = []

    def __call__(self, kind, payload=None, *, workspace=""):
        self.rows.append((kind, dict(payload or {}), workspace))


@pytest.fixture
def ws_sync(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from klanker import wssync

    events = _Events()
    monkeypatch.setattr(wssync, "_emit_local_event", events)
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    conn = connect(ws_dir / "store.db")
    _seed_ops(conn)
    conn.close()
    sent = []

    def send(kind, payload):
        sent.append((kind, payload))

    sync = wssync.WsSync("w1", ws_dir, "nodeA", "peerB", send)
    yield sync, sent, events, ws_dir
    sync.close()


def test_nonzero_floor_halts_without_cursor_reset(ws_sync):
    sync, sent, events, ws_dir = ws_sync
    with sync._db:
        _set_floor(sync.conn, 5)
    # peer acked cursor sits behind the floor
    sync.book.ack("peerB", 2)
    out = sync.drain()
    assert out == -1
    # the acked cursor is UNTOUCHED — a reset could never bridge floor 5
    assert sync.book.acked("peerB") == 2
    # no bogus resync frame reaches the channel
    assert not any(kind == "resync" for kind, _ in sent)
    # and no op batch either
    assert not any(kind == "op" for kind, _ in sent)
    blocked = [p for kind, p, _ws in events.rows if kind == "sync.floor_blocked"]
    assert blocked, "sync.floor_blocked must be emitted loudly"
    assert blocked[0]["floor"] == 5
    assert blocked[0]["cursor"] == 2
    assert blocked[0]["reason"] == "snapshot_required"


def test_zero_floor_keeps_cursor_reset_fallback(ws_sync, monkeypatch):
    # floor_tx is 0 in v1 by contract, so ops_since never raises on its
    # own — simulate a future/corrupt-store ResyncRequired carrying no
    # floor metadata; the cursor-reset fallback remains sound there.
    sync, sent, events, ws_dir = ws_sync
    from agents_store.ingest import ResyncRequired

    from klanker import wssync
    real_ops_since = wssync.ops_since
    state = {"raised": False}

    def flaky(conn, since, **kw):
        if not state["raised"]:
            state["raised"] = True
            raise ResyncRequired("simulated corrupt cursor")
        return real_ops_since(conn, since, **kw)

    monkeypatch.setattr(wssync, "ops_since", flaky)
    sync.book.ack("peerB", 3)
    sync.drain()
    assert sync.book.acked("peerB") == 0
    assert not any(kind == "sync.floor_blocked" for kind, _p, _w in events.rows)


def test_user_drain_nonzero_floor_halts(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from klanker import usersync

    events = _Events()
    monkeypatch.setattr(usersync, "_emit_local_event", events)
    user_dir = tmp_path / "user"
    user_dir.mkdir()
    conn = connect(user_dir / "store.db")
    _seed_ops(conn)
    conn.close()
    sent = []

    def send(kind, payload):
        sent.append((kind, payload))

    sync = usersync.UserSync("u_test12345678", user_dir, "nodeA", "peerB", send)
    try:
        with sync._db:
            _set_floor(sync.conn, 5)
        sync.book.ack("peerB", 2)
        out = sync.drain()
        assert out == -1
        assert sync.book.acked("peerB") == 2
        assert not any(kind == "resync" for kind, _ in sent)
        blocked = [p for kind, p, _ws in events.rows if kind == "sync.floor_blocked"]
        assert blocked and blocked[0]["reason"] == "snapshot_required"
        assert blocked[0]["scope"] == "user"
    finally:
        sync.close()
