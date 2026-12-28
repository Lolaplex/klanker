"""Legacy fleet-upgrade self-heal and hub reconnect catch-up regression tests."""
import threading
from types import SimpleNamespace

import pytest

pytest.importorskip("agents_keys")
pytest.importorskip("agents_wire")

from agents_store import connect  # noqa: E402
from agents_store.ingest import ingest  # noqa: E402

from klanker.msgsync import actor, next_seq  # noqa: E402
from klanker.store_domains import ensure_domains  # noqa: E402

WS = "ws1"
H1 = "0000000001000.00000.hubnode"


def _did(slug):
    from agents_keys.store import load

    _key, did, _path = load(slug)
    return did


@pytest.fixture
def dids():
    from agents_keys.store import mint

    for slug in ("key-hub", "key-spoke", "key-alt"):
        mint(slug)
    return {slug: _did(slug) for slug in ("key-hub", "key-spoke", "key-alt")}


def _signer_for(slug):
    def sign_envelope(env, scope):
        from agents_keys.store import load, sign_b64url
        from agents_wire.signing import SIG_VERSION, signing_preimage, validate_auth

        key, did, _path = load(slug)
        sig = sign_b64url(key, signing_preimage(env, scope))
        return validate_auth({"v": SIG_VERSION, "signer": did, "sig": sig})
    return sign_envelope


def _signed_env(slug, actor_id, seq, hlc, datoms, scope=f"ws:{WS}"):
    env = {
        "v": 1,
        "actor": actor_id,
        "seq": seq,
        "hlc": hlc,
        "op": "assert",
        "note": None,
        "datoms": [
            {"e": e, "a": a, "v": v, "added": added}
            for e, a, v, added in datoms
        ],
    }
    return {**env, "auth": _signer_for(slug)(env, scope)}


def _store_conn(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = connect(path)
    ensure_domains(conn)
    conn.commit()
    return conn


def _write_fleet_key(conn, did, device_id, *, active=True, host_id=None,
                     node="testnode"):
    from agents_wire.hlc import fresh_ord

    ensure_domains(conn)
    entity = f"fleet_key:{did}"
    origin = actor("proj", node, "fleet_key_seed")
    res = ingest(conn, origin, next_seq(conn, origin), fresh_ord(conn, node), [
        (entity, "fleet_key:did", did, True),
        (entity, "fleet_key:device_id", device_id, True),
        (entity, "fleet_key:role", "host", True),
        (entity, "fleet_key:host_id", device_id if host_id is None else host_id, True),
        (entity, "fleet_key:active", "true" if active else "false", True),
    ])
    assert not res.refused
    conn.commit()


def _refusal_reasons(conn):
    return [r[0] for r in conn.execute("SELECT reason FROM refusal").fetchall()]


def test_legacy_upgrade_deadlock_self_heals_exact_redelivery(tmp_path, dids):
    """Spoke knows only its own key, refuses hub op, heals, then accepts it."""
    from klanker.oplog_auth import (
        heal_hub_fleet_key, make_ws_verifier, store_fleet_key_directory,
        store_trusted_signers)

    conn = _store_conn(tmp_path / "spoke" / "store.db")
    try:
        # Legacy upgrade state: the spoke's own key is present, so the trust
        # directory is strict — but the hub key was acked away pre-upgrade.
        _write_fleet_key(conn, dids["key-spoke"], "spoke1", node="spoke1")
        assert store_trusted_signers(conn) == {dids["key-spoke"]}

        env = _signed_env(
            "key-hub", "hub1", 1, H1,
            [("cfg:legacy", "cfg:key", "legacy", True),
             ("cfg:legacy", "cfg:value", "healed", True)])
        scope = f"ws:{WS}"
        verifier = make_ws_verifier(
            conn, WS, peer_device_id="hub1", is_hub=False,
            trusted_signers=lambda: store_trusted_signers(conn))

        assert verifier(env, scope) is False
        assert "untrusted_signer" in _refusal_reasons(conn)
        assert dids["key-hub"] not in store_fleet_key_directory(conn)

        assert heal_hub_fleet_key(
            conn, hub_id="hub1", hub_did=dids["key-hub"], node="spoke1") is True
        row = store_fleet_key_directory(conn)[dids["key-hub"]]
        assert row["device_id"] == "hub1"
        assert row["host_id"] == "hub1"
        assert row["role"] == "host"
        assert row["active"] is True

        # The exact same frame bytes are admissible on redelivery: refusal
        # never poisoned dedupe or rewrote the envelope.
        assert verifier(env, scope) is True
    finally:
        conn.close()


@pytest.mark.parametrize("active", [True, False])
@pytest.mark.parametrize("match_field", ["device_id", "host_id"])
def test_heal_anti_substitution_never_replaces_pinned_hub_key(
        tmp_path, dids, active, match_field):
    from klanker.oplog_auth import heal_hub_fleet_key, store_fleet_key_directory

    conn = _store_conn(tmp_path / "spoke" / "store.db")
    try:
        kwargs = {"host_id": "other-host"} if match_field == "device_id" else {}
        if match_field == "host_id":
            kwargs["host_id"] = "hub1"
            device_id = "other-device"
        else:
            device_id = "hub1"
        _write_fleet_key(
            conn, dids["key-spoke"], device_id, active=active,
            node="spoke1", **kwargs)
        before = store_fleet_key_directory(conn)[dids["key-spoke"]].copy()

        assert heal_hub_fleet_key(
            conn, hub_id="hub1", hub_did=dids["key-hub"], node="spoke1") is False
        directory = store_fleet_key_directory(conn)
        assert dids["key-hub"] not in directory
        assert directory[dids["key-spoke"]] == before
        assert directory[dids["key-spoke"]]["active"] is active
    finally:
        conn.close()


def test_heal_revocation_gate_refuses_revoked_hub_key(tmp_path, dids):
    from klanker.oplog_auth import (
        heal_hub_fleet_key, revoke_signer, store_fleet_key_directory)

    conn = _store_conn(tmp_path / "spoke" / "store.db")
    try:
        revoke_signer(conn, dids["key-hub"], revoked_by="operator", node="spoke1")
        conn.commit()
        assert heal_hub_fleet_key(
            conn, hub_id="hub1", hub_did=dids["key-hub"], node="spoke1") is False
        assert dids["key-hub"] not in store_fleet_key_directory(conn)
    finally:
        conn.close()


class _HelloWorker:
    def __init__(self, ws_id="ws1"):
        self.ws_id = ws_id
        self.conn = object()
        self.local_node = "spoke1"
        self._db = threading.Lock()
        self.drains = 0
        self.event_drains = 0

    def drain(self):
        self.drains += 1
        return 0

    def drain_events(self):
        self.event_drains += 1
        return 0


def test_on_client_hello_mismatch_guard_never_heals(monkeypatch, dids):
    from klanker import oplog_auth
    from klanker.wssync import SyncRuntime

    calls = []
    monkeypatch.setattr(
        oplog_auth, "heal_hub_fleet_key",
        lambda conn, *, hub_id, hub_did, node="": calls.append(
            (conn, hub_id, hub_did, node)) or True)
    rt = SyncRuntime()
    worker = _HelloWorker()
    rt._client_workers["hub1"] = [worker]
    client = SimpleNamespace(hub_did=dids["key-hub"])

    rt._on_client_hello(
        "hub1", client,
        {"hub_did": dids["key-hub"], "hub_did_mismatch": True})

    assert calls == []
    assert worker.drains == 1
    assert worker.event_drains == 1


def test_on_client_hello_heals_every_worker_then_drains(monkeypatch, dids):
    from klanker import oplog_auth
    from klanker.wssync import SyncRuntime

    calls = []
    monkeypatch.setattr(
        oplog_auth, "heal_hub_fleet_key",
        lambda conn, *, hub_id, hub_did, node="": calls.append(
            (conn, hub_id, hub_did, node)) or True)
    rt = SyncRuntime()
    workers = [_HelloWorker("ws1"), _HelloWorker("ws2")]
    rt._client_workers["hub1"] = workers
    client = SimpleNamespace(hub_did="")

    rt._on_client_hello("hub1", client, {"hub_did": dids["key-hub"]})

    assert calls == [
        (workers[0].conn, "hub1", dids["key-hub"], "spoke1"),
        (workers[1].conn, "hub1", dids["key-hub"], "spoke1"),
    ]
    assert [w.drains for w in workers] == [1, 1]


class _ReconnectHub:
    def __init__(self):
        self.op_handler = None
        self.ack_handler = None
        self.ws_handler = None
        self.connect_handler = None
        self.published = []
        self.op_event = threading.Event()

    def set_op_handler(self, handler):
        self.op_handler = handler

    def set_ack_handler(self, handler):
        self.ack_handler = handler

    def set_ws_handler(self, handler):
        self.ws_handler = handler

    def set_connect_handler(self, handler):
        self.connect_handler = handler

    def connected_devices(self):
        return []

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))
        if kind == "op":
            self.op_event.set()
        return 1


def _op_frames(hub, device_id="dev1"):
    return [payload for dev, kind, payload in hub.published
            if dev == device_id and kind == "op"]


def test_hub_reconnect_catchup_drains_without_upstream(tmp_path, monkeypatch):
    """Fresh hub process: no lazy worker, no spoke write — reconnect still drains."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    from klanker.wssync import (
        SyncRuntime, _effective_policy, _metadata_fp, _workspace_metadata)

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create(WS)
    host.update_workspace(WS, sync_policy="synced", sync_hosts=["dev1"])

    conn = _store_conn(ws.dir / "store.db")
    try:
        origin = actor("proj", "hubnode", "catchup_seed")
        res = ingest(conn, origin, next_seq(conn, origin), H1, [
            ("cfg:catchup", "cfg:key", "catchup", True),
            ("cfg:catchup", "cfg:value", "pending", True),
        ])
        assert not res.refused
    finally:
        conn.close()

    rt = SyncRuntime()
    hub = _ReconnectHub()
    rt.attach_hub(
        hub,
        {WS: {"dir": ws.dir, "hosts": frozenset({"dev1"}),
              "label": str(getattr(ws, "label", "") or ""),
              "policy": "synced", "meta": ""}},
        "hubnode")
    assert rt._hub_workers == {}
    try:
        # Connect-handler coverage must prove the daemon drain path, not the
        # older announce-triggered backfill path. Pre-mark the exact desired
        # announce fingerprint so _ensure_announced is a no-op.
        live = host.workspace(WS)
        rt._announce_sent[("dev1", WS)] = (
            frozenset({"dev1"}), str(getattr(live, "label", "") or ""),
            _effective_policy(live), _metadata_fp(_workspace_metadata(live)))

        called, finished = threading.Event(), threading.Event()
        real_drain = rt._drain_connected_device

        def wrapped_drain(device_id):
            called.set()
            real_drain(device_id)
            finished.set()

        monkeypatch.setattr(rt, "_drain_connected_device", wrapped_drain)
        hub.connect_handler("dev1")

        assert called.wait(2.0), "connect handler never invoked catch-up drain"
        assert hub.op_event.wait(2.0), "pending hub op never published"
        assert (WS, "dev1") in rt._hub_workers
        frames = _op_frames(hub)
        assert frames, "no op batch reached dev1 without an upstream write"
        assert frames[-1]["ws"] == WS
        assert frames[-1]["envelopes"]
        assert any(
            datom["e"] == "cfg:catchup" and datom["a"] == "cfg:value"
            and datom["v"] == "pending"
            for env in frames[-1]["envelopes"]
            for datom in env.get("datoms") or [])

        # Direct helper invocation is synchronous and deterministic too; the
        # unacked cursor means the same pending batch is redelivered. A drain
        # skips a worker that is still busy, so the first one has to be over.
        assert finished.wait(2.0), "catch-up drain never ended"
        hub.published.clear()
        rt._drain_connected_device("dev1")
        assert _op_frames(hub), "direct reconnect drain did not republish pending op"
    finally:
        for worker in list(rt._hub_workers.values()):
            worker.close()
