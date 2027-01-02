"""Owner-fleet host-key trust for bidirectional user-plane sync."""

import json

import pytest

pytest.importorskip("agents_keys")
pytest.importorskip("agents_wire")

from agents_store import connect  # noqa: E402
from agents_store.ingest import ingest  # noqa: E402

from klanker.usersync import UserSync  # noqa: E402

UID = "u_fleet_owner"


def _write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def _signer_for(slug, host_dir):
    def sign_envelope(env, scope):
        from agents_keys.store import load, sign_b64url
        from agents_wire.signing import SIG_VERSION, signing_preimage, validate_auth

        key, did, _path = load(slug, host_dir=host_dir)
        sig = sign_b64url(key, signing_preimage(env, scope))
        return validate_auth({"v": SIG_VERSION, "signer": did, "sig": sig})

    return sign_envelope


def _signed_env(slug, host_dir, actor, seq, hlc, datoms, scope):
    env = {
        "v": 1,
        "actor": actor,
        "seq": seq,
        "hlc": hlc,
        "op": "assert",
        "note": None,
        "datoms": [
            {"e": e, "a": a, "v": v, "added": added}
            for e, a, v, added in datoms
        ],
    }
    return {**env, "auth": _signer_for(slug, host_dir)(env, scope)}


class _Fleet:
    def __init__(self, tmp_path, monkeypatch):
        from agents_keys.store import mint

        self.monkeypatch = monkeypatch
        self.tmp = tmp_path
        self.hub_host = tmp_path / "hub-host"
        self.spoke_host = tmp_path / "spoke-host"
        self.key_host = tmp_path / "key-host"
        for path in (self.hub_host, self.spoke_host, self.key_host):
            path.mkdir(parents=True, exist_ok=True)

        self.user_did = mint(UID, host_dir=self.hub_host)["did"]
        self.hub_did = mint("device", host_dir=self.hub_host)["did"]
        self.spoke_did = mint("device", host_dir=self.spoke_host)["did"]
        self.attacker_did = mint("key-attacker", host_dir=self.key_host)["did"]
        self.guest_did = mint("key-guest", host_dir=self.key_host)["did"]

        _write_json(self.hub_host / "clients" / "devices.json", {
            "devices": {
                "dev-spoke": {
                    "label": "spoke",
                    "host_id": "host-spoke",
                    "role": "host",
                    "pubkey_did": self.spoke_did,
                    "created_at": 1,
                    "last_seen": 1,
                },
                "dev-guest": {
                    "label": "guest",
                    "host_id": "host-guest",
                    "role": "ws_member",
                    "pubkey_did": self.guest_did,
                    "created_at": 1,
                    "last_seen": 1,
                },
            },
        })
        _write_json(self.spoke_host / "clients" / "hubs.json", {
            "hubs": {
                "hub": {
                    "hub_url": "inmemory://hub",
                    "device_id": "dev-spoke",
                    "owner_link": True,
                    "hub_did": self.hub_did,
                },
            },
        })

        self.hub_user_dir = tmp_path / "hub-user"
        self.spoke_user_dir = tmp_path / "spoke-user"
        for path in (self.hub_user_dir, self.spoke_user_dir):
            _write_json(path / "user.json", {"uid": UID, "did": self.user_did})

        self.h2s = []
        self.s2h = []
        self.use_hub()
        self.hub = UserSync(
            UID, self.hub_user_dir, "hubnode", "dev-spoke",
            lambda kind, payload: self.h2s.append((kind, payload)),
            peer_node="host-spoke",
        )
        self.use_spoke()
        self.spoke = UserSync(
            UID, self.spoke_user_dir, "dev-spoke", "hub",
            lambda kind, payload: self.s2h.append((kind, payload)),
            origin_only=True,
            local_node="host-spoke",
            peer_node="hubnode",
        )

    def use_hub(self):
        self.monkeypatch.setenv("AGENTS_HOST_DIR", str(self.hub_host))

    def use_spoke(self):
        self.monkeypatch.setenv("AGENTS_HOST_DIR", str(self.spoke_host))

    def drain_hub(self):
        self.use_hub()
        self.hub.drain()

    def drain_spoke(self):
        self.use_spoke()
        self.spoke.drain()

    def pump(self):
        rounds = 0
        while self.h2s or self.s2h:
            assert rounds < 10, "user frame storm"
            rounds += 1
            h2s, self.h2s = self.h2s, []
            s2h, self.s2h = self.s2h, []
            for kind, payload in h2s:
                self.use_spoke()
                getattr(self.spoke, {"user:op": "on_op", "user:ack": "on_ack"}[kind])(payload)
            for kind, payload in s2h:
                self.use_hub()
                getattr(self.hub, {"user:op": "on_op", "user:ack": "on_ack"}[kind])(payload)

    def close(self):
        self.hub.close()
        self.spoke.close()


@pytest.fixture
def owner_fleet(tmp_path, monkeypatch):
    fleet = _Fleet(tmp_path, monkeypatch)
    yield fleet
    fleet.close()


def _append(worker, datoms):
    from agents_wire.hlc import fresh_ord
    from klanker.oplog_auth import next_seq

    with worker._db:
        actor = worker.node_id
        result = ingest(
            worker.conn,
            actor,
            next_seq(worker.conn, actor),
            fresh_ord(worker.conn, worker.local_node),
            datoms,
        )
    assert result.refused == 0


def _rows(user_dir, attr):
    conn = connect(user_dir / "store.db")
    try:
        return [tuple(row) for row in conn.execute(
            "SELECT e, v FROM v_current WHERE a = ? ORDER BY e", (attr,))]
    finally:
        conn.close()


def _refusal_reasons(user_dir):
    conn = connect(user_dir / "store.db")
    try:
        return [row[0] for row in conn.execute("SELECT DISTINCT reason FROM refusal")]
    finally:
        conn.close()


def test_owner_fleet_bidirectional_host_signing_and_refusals(owner_fleet):
    from klanker.oplog_auth import publish_fleet_keys, store_fleet_key_directory

    fleet = owner_fleet
    spoke_key_names = sorted(p.name for p in (fleet.spoke_host / "keys").iterdir())
    assert spoke_key_names == ["device.ed25519"]

    fleet.use_hub()
    with fleet.hub._db:
        publish_fleet_keys(fleet.hub.conn, ws_members=set(), node=fleet.hub.local_node)
    _append(fleet.hub, [
        ("user_ws:wshared", "user_ws:label", "shared", True),
    ])
    fleet.drain_hub()
    fleet.pump()

    assert _rows(fleet.spoke_user_dir, "user_ws:label") == [
        ("user_ws:wshared", "shared")]
    with fleet.spoke._db:
        directory = store_fleet_key_directory(fleet.spoke.conn)
    active_hosts = {did for did, row in directory.items()
                    if row.get("active") and row.get("role") == "host"}
    assert {fleet.hub_did, fleet.spoke_did} <= active_hosts
    assert fleet.guest_did not in directory
    fleet.use_spoke()
    spoke_trust = fleet.spoke._user_op_trusted_signers()
    assert {fleet.hub_did, fleet.spoke_did} <= spoke_trust
    assert fleet.guest_did not in spoke_trust
    assert fleet.attacker_did not in spoke_trust
    fleet.use_hub()
    hub_trust = fleet.hub._user_op_trusted_signers()
    assert {fleet.hub_did, fleet.spoke_did} <= hub_trust
    assert fleet.guest_did not in hub_trust
    assert fleet.attacker_did not in hub_trust

    _append(fleet.spoke, [
        ("mem:spoke-note", "mem:text", "written-on-spoke", True),
    ])
    fleet.drain_spoke()
    fleet.pump()
    assert _rows(fleet.hub_user_dir, "mem:text") == [
        ("mem:spoke-note", "written-on-spoke")]

    _append(fleet.hub, [
        ("user_ws:wshared", "user_ws:label", "shared", False),
        ("user_ws:wshared", "user_ws:status", "deleted", True),
    ])
    fleet.drain_hub()
    fleet.pump()
    assert _rows(fleet.spoke_user_dir, "user_ws:label") == []
    assert _rows(fleet.spoke_user_dir, "user_ws:status") == [
        ("user_ws:wshared", "deleted")]

    scope = f"user:{UID}"
    hlc = "0000000009000.00000.host-spoke"
    attacker = _signed_env(
        "key-attacker", fleet.key_host, "dev-spoke", 901, hlc,
        [("mem:attacker", "mem:text", "attacker-write", True)], scope)
    fleet.use_spoke()
    fleet.spoke.on_op({"user": UID, "envelopes": [attacker], "batch_cursor": 901})
    assert "signer_mismatch" in _refusal_reasons(fleet.spoke_user_dir)
    assert ("mem:attacker", "attacker-write") not in _rows(fleet.spoke_user_dir, "mem:text")

    guest = _signed_env(
        "key-guest", fleet.key_host, "dev-guest", 902, hlc,
        [("mem:guest", "mem:text", "guest-write", True)], scope)
    fleet.spoke.on_op({"user": UID, "envelopes": [guest], "batch_cursor": 902})
    assert "signer_mismatch" in _refusal_reasons(fleet.spoke_user_dir)
    assert ("mem:guest", "guest-write") not in _rows(fleet.spoke_user_dir, "mem:text")

    unsigned = {
        "v": 1,
        "actor": "dev-spoke",
        "seq": 903,
        "hlc": hlc,
        "op": "assert",
        "note": None,
        "datoms": [{"e": "mem:unsigned", "a": "mem:text", "v": "unsigned-write", "added": True}],
    }
    fleet.spoke.on_op({"user": UID, "envelopes": [unsigned], "batch_cursor": 903})
    assert "unsigned_downgrade" in _refusal_reasons(fleet.spoke_user_dir)
    assert ("mem:unsigned", "unsigned-write") not in _rows(fleet.spoke_user_dir, "mem:text")


class _FakeHub:
    def __init__(self):
        self.user_op_handler = None
        self.user_ack_handler = None
        self.published = []

    def set_user_op_handler(self, fn):
        self.user_op_handler = fn

    def set_user_ack_handler(self, fn):
        self.user_ack_handler = fn

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))

    def connected_devices(self):
        return ["dev-spoke"]


def test_hub_worker_publishes_host_only_fleet_key_directory(owner_fleet):
    from agents_workspace import Host
    from klanker.oplog_auth import store_fleet_key_directory
    from klanker.usersync import UserSyncRuntime

    fleet = owner_fleet
    fleet.use_hub()
    host = Host.from_env()
    user = host.ensure_owner_user()
    host.user(user.id).init(sync_policy="synced", sync_hosts=["dev-spoke"])

    runtime = UserSyncRuntime()
    hub = _FakeHub()
    try:
        assert runtime.attach_hub(
            hub,
            {user.id: {"dir": user.dir, "hosts": frozenset(user.sync_hosts)}},
            "hubnode",
        ) is True
        hub.user_op_handler("dev-spoke", {"user": user.id, "envelopes": []})
        worker = runtime._hub_workers[(user.id, "dev-spoke")]
        with worker._db:
            directory = store_fleet_key_directory(worker.conn)
        active_hosts = {did for did, row in directory.items()
                        if row.get("active") and row.get("role") == "host"}
        assert active_hosts == {fleet.hub_did, fleet.spoke_did}
        assert fleet.guest_did not in directory
    finally:
        runtime.stop()
