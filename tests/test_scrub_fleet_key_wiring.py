"""klanker#316: keyed attr-hmac scrub tombstones flow through WsSync ingest
with fleet key material resolved from the host vault.

- host WITH the fleet key in its vault: keyed scrub purges + tombstones
  converge; plaintext value never crosses the wire.
- host WITHOUT the key: loud missing_scrub_key refusal, ack withheld,
  nothing purged — and redelivery heals once the key lands in the vault.
"""
import json

import pytest
from agents_store import connect
from agents_store.code_hash import code_hash_for_impl_ref
from agents_store.grant import grant
from agents_store.ingest import ingest
from agents_store.scrub import _v_hmac

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)

PRE = "0000000000050.00000.nodeB"
CUT = "0000000000100.00000.devowner"

SECRET = "sk-live-secret-token"


def _seed_store(ws_dir):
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
    ingest(conn, "nodeB", 1, PRE, [("victim1", "status", SECRET, True)])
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


def _keyed_scrub_envelope(actor, seq, key, gen=1, attr="status", value=SECRET):
    mac = _v_hmac(attr, value, key)
    return {
        "v": 1,
        "actor": actor,
        "seq": seq,
        "hlc": CUT,
        "op": "scrub",
        "note": f"attr-hmac:v{gen}:{attr}:{mac}",
        "datoms": [],
    }, mac


def _datoms(ws_dir, entity):
    conn = connect(ws_dir / "store.db")
    try:
        return conn.execute(
            "SELECT COUNT(*) FROM datom WHERE e = ?", (entity,)).fetchone()[0]
    finally:
        conn.close()


def _refusals(ws_dir, reason):
    conn = connect(ws_dir / "store.db")
    try:
        return conn.execute(
            "SELECT COUNT(*) FROM refusal WHERE reason = ?", (reason,)).fetchone()[0]
    finally:
        conn.close()


def _wire_notes(ws_dir):
    conn = connect(ws_dir / "store.db")
    try:
        return [r[0] or "" for r in conn.execute(
            "SELECT note FROM tx WHERE op = 'scrub'").fetchall()]
    finally:
        conn.close()


def _tombstones(ws_dir):
    conn = connect(ws_dir / "store.db")
    try:
        return [tuple(r) for r in conn.execute(
            "SELECT a, vhash FROM scrubbed_attr").fetchall()]
    finally:
        conn.close()


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.create("w1", label="shared")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-owner"])
    _write_devices(host, {"dev-owner": {"role": "host"}})
    return host, tmp_path


def _attach(tmp_path, ws_dir):
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = FakeHub()
    rt.attach_hub(hub, {
        "w1": {"dir": ws_dir, "hosts": frozenset({"dev-owner"}),
               "policy": "synced", "meta": ""},
    }, "hub-node")
    return rt, hub


def test_keyed_scrub_converges_with_fleet_key(host_env, tmp_path):
    host, _ = host_env
    # fleet key lands in the host vault the same way pairing delivers it
    from agents_relay.scrubkeys import ensure_fleet_scrub_key

    gen, key = ensure_fleet_scrub_key()
    assert gen == 1
    ws_dir = tmp_path / "wscopy"
    _seed_store(ws_dir)
    rt, hub = _attach(tmp_path, ws_dir)
    try:
        env, mac = _keyed_scrub_envelope("dev-owner", 1, key)
        # plaintext must never cross the wire in a keyed scrub note
        assert SECRET not in env["note"]
        hub.op_handler("dev-owner", {"ws": "w1", "envelopes": [env]})
        assert _datoms(ws_dir, "victim1") == 0
        tombs = _tombstones(ws_dir)
        assert ("status", f"hmac:v1:{mac}") in tombs
        assert _refusals(ws_dir, "missing_scrub_key") == 0
        notes = _wire_notes(ws_dir)
        assert notes and all(SECRET not in n for n in notes)
    finally:
        for worker in rt._hub_workers.values():
            worker.close()


def test_missing_key_refuses_loudly_and_heals_on_redelivery(host_env, tmp_path):
    # NO fleet key in this host's vault
    import os

    key = os.urandom(32)
    ws_dir = tmp_path / "wscopy"
    _seed_store(ws_dir)
    rt, hub = _attach(tmp_path, ws_dir)
    try:
        env, mac = _keyed_scrub_envelope("dev-owner", 1, key)
        batch = {"ws": "w1", "envelopes": [env], "batch_cursor": 7}
        hub.op_handler("dev-owner", batch)
        # fail closed: nothing purged, no tombstone, loud refusal row
        assert _datoms(ws_dir, "victim1") == 1
        assert _tombstones(ws_dir) == []
        assert _refusals(ws_dir, "missing_scrub_key") >= 1
        # ack withheld so the peer redelivers
        assert not any(kind == "ack" for _d, kind, _p in hub.published)
        # redelivery before the key arrives dedupes to the same refusal
        hub.op_handler("dev-owner", batch)
        assert _datoms(ws_dir, "victim1") == 1
        # key lands in the vault (owner-mediated pairing) — redelivery heals
        from agents_workspace.secrets import write_secret

        write_secret("SCRUB_KEY_V1", key.hex(), scope="host")
        write_secret("SCRUB_KEY_CURRENT_GEN", "1", scope="host")
        hub.op_handler("dev-owner", batch)
        assert _datoms(ws_dir, "victim1") == 0
        assert ("status", f"hmac:v1:{mac}") in _tombstones(ws_dir)
    finally:
        for worker in rt._hub_workers.values():
            worker.close()
