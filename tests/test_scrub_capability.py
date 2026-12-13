"""klanker#325: crafted scrub frames from non-owner members must never
purge rows on the hub.

Pre-fix, the hub ingest gate was membership-only: any admitted ws member
that could craft frames could trigger physical redaction of arbitrary
entities on every peer.  The v1 interim fix gates scrub ops on the
authenticated SENDER device's registry role — only owner-fleet ``host``
devices may move tombstones.  The crafted-member test below fails on
unfixed dev code (the purge lands); that sensitivity is deliberate.
"""
import json

import pytest
from agents_store import connect
from agents_store.code_hash import code_hash_for_impl_ref
from agents_store.grant import grant
from agents_store.ingest import ingest

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)

PRE = "0000000000050.00000.nodeB"
CUT = "0000000000100.00000.devowner"


def _seed_store(ws_dir):
    """Victim entity at ord PRE in the hub copy, attrs syncable."""
    ws_dir.mkdir(parents=True, exist_ok=True)
    conn = connect(ws_dir / "store.db")
    conn.execute(
        "INSERT INTO wrapper (id, namespace, impl_ref) VALUES ('test', 'test', ?)",
        (_IMPL,))
    cert = conn.execute(
        "INSERT INTO certificate (tier, subject, ref, result, code_hash)"
        " VALUES ('witness', 'wrapper:test', 't', 'pass', ?)",
        (_CODE_HASH,)).lastrowid
    for a in ("title", "status"):
        grant(conn, "test", a, cert)
    conn.commit()
    ingest(conn, "nodeB", 1, PRE, [("victim1", "status", "open", True)])
    conn.commit()
    conn.close()


def _write_devices(host, rows: dict) -> None:
    cdir = host.dir / "clients"
    cdir.mkdir(parents=True, exist_ok=True)
    norm = {}
    for did, meta in rows.items():
        norm[did] = {
            "label": did,
            "host_id": f"h-{did}",
            "created_at": 1,
            "last_seen": 1,
            **meta,
        }
    (cdir / "devices.json").write_text(json.dumps({"devices": norm}), encoding="utf-8")


class FakeHub:
    def __init__(self):
        self.op_handler = None
        self.published = []

    def set_op_handler(self, handler):
        self.op_handler = handler

    def set_ack_handler(self, handler):
        pass

    def set_ws_handler(self, handler):
        pass

    def broadcast(self, kind, payload, skip=frozenset()):
        pass

    def connected_devices(self):
        return []

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))
        return 1


def _scrub_envelope(actor, seq, target):
    return {
        "v": 1,
        "actor": actor,
        "seq": seq,
        "hlc": CUT,
        "op": "scrub",
        "note": target,
        "datoms": [],
    }


def _datoms(ws_dir, entity):
    conn = connect(ws_dir / "store.db")
    try:
        return conn.execute(
            "SELECT COUNT(*) FROM datom WHERE e = ?", (entity,)).fetchone()[0]
    finally:
        conn.close()


def _capability_refusals(ws_dir):
    conn = connect(ws_dir / "store.db")
    try:
        return conn.execute(
            "SELECT COUNT(*) FROM refusal WHERE reason = 'scrub_capability'"
        ).fetchone()[0]
    finally:
        conn.close()


def _tombstone(ws_dir, entity):
    conn = connect(ws_dir / "store.db")
    try:
        row = conn.execute(
            "SELECT hlc FROM scrubbed WHERE e = ?", (entity,)).fetchone()
        return row[0] if row else None
    finally:
        conn.close()


@pytest.fixture
def hubbed(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1", label="shared")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-owner", "dev-guest"])
    _write_devices(host, {
        "dev-owner": {"role": "host"},
        "dev-guest": {"role": "ws_member"},
    })
    ws_dir = tmp_path / "wscopy"
    _seed_store(ws_dir)

    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = FakeHub()
    rt.attach_hub(hub, {
        "w1": {"dir": ws_dir, "hosts": frozenset({"dev-owner", "dev-guest"}),
               "policy": "synced", "meta": ""},
    }, "hub-node")
    yield rt, hub, ws_dir
    for worker in rt._hub_workers.values():
        worker.close()


def test_crafted_member_scrub_never_purges(hubbed):
    rt, hub, ws_dir = hubbed
    assert _datoms(ws_dir, "victim1") == 1
    # the crafted frame: a guest member replays a scrub it could never
    # have legitimately minted — membership alone admitted it pre-fix
    hub.op_handler("dev-guest", {
        "ws": "w1",
        "envelopes": [_scrub_envelope("dev-guest", 1, "victim1")],
    })
    assert _datoms(ws_dir, "victim1") == 1      # rows survive
    assert _tombstone(ws_dir, "victim1") is None  # no tombstone lands
    assert _capability_refusals(ws_dir) >= 1      # loud audit trail


def test_owner_host_scrub_still_converges(hubbed):
    rt, hub, ws_dir = hubbed
    hub.op_handler("dev-owner", {
        "ws": "w1",
        "envelopes": [_scrub_envelope("dev-owner", 1, "victim1")],
    })
    assert _datoms(ws_dir, "victim1") == 0
    assert _tombstone(ws_dir, "victim1") is not None
    assert _capability_refusals(ws_dir) == 0


def test_unknown_role_device_refused_closed(hubbed):
    # an admitted member whose registry row is missing/unreadable is not
    # an owner host: fail closed, purge nothing
    rt, hub, ws_dir = hubbed
    from agents_workspace import Host

    host = Host.from_env()
    host.update_workspace(
        "w1", sync_policy="synced",
        sync_hosts=["dev-owner", "dev-guest", "dev-mystery"])
    hub.op_handler("dev-mystery", {
        "ws": "w1",
        "envelopes": [_scrub_envelope("dev-mystery", 1, "victim1")],
    })
    assert _datoms(ws_dir, "victim1") == 1
    assert _capability_refusals(ws_dir) >= 1
