"""User-plane op-log replication and fail-closed host-device ACL tests."""

from __future__ import annotations

import json

import pytest
from agents_store import connect


def _write_pref(user_dir, node: str, value: str):
    from agents_store.ingest import ingest

    from klanker.store_domains import ensure_domains

    user_dir.mkdir(parents=True, exist_ok=True)
    conn = connect(user_dir / "store.db")
    ensure_domains(conn)
    # Direct ingest is enough for transport tests: deliver()/ops_since is the
    # contract under test, not wrapper grant policy.
    ingest(
        conn,
        f"notif@{node}:prefs",
        1,
        f"0000000000001.00000.{node}",
        [("notif_pref:user_prefs", "notif_pref:updated_at", value, True)],
    )
    return conn


def _pref_value(user_dir) -> str:
    conn = connect(user_dir / "store.db")
    try:
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = ?",
            ("notif_pref:user_prefs", "notif_pref:updated_at"),
        ).fetchone()
        return str(row[0]) if row else ""
    finally:
        conn.close()


class FakeUserLink:
    def __init__(self, uid: str, dir_a, dir_b):
        from klanker.usersync import UserSync

        self.a2b, self.b2a = [], []
        self.a = UserSync(
            uid, dir_a, "nodeA", "hub",
            lambda k, p: self.a2b.append((k, p)),
            origin_only=True,
        )
        self.b = UserSync(
            uid, dir_b, "nodeHub", "nodeA",
            lambda k, p: self.b2a.append((k, p)),
        )

    def pump(self):
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < 10, "user frame storm — ack/echo loop"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, payload in a2b:
                if kind == "user:op":
                    self.b.on_op(payload)
                elif kind == "user:ack":
                    self.b.on_ack(payload)
            for kind, payload in b2a:
                if kind == "user:op":
                    self.a.on_op(payload)
                elif kind == "user:ack":
                    self.a.on_ack(payload)

    def close(self):
        self.a.close()
        self.b.close()


@pytest.fixture
def user_link(tmp_path):
    link = FakeUserLink("u_test", tmp_path / "user-a", tmp_path / "user-hub")
    yield link
    link.close()


def test_user_spoke_to_hub_converges_with_user_frame_shape(user_link):
    conn = _write_pref(user_link.a.user_dir, "nodeA", "123.0")
    conn.close()

    user_link.a.drain()
    assert user_link.a2b
    kind, payload = user_link.a2b[0]
    assert kind == "user:op"
    assert payload["user"] == "u_test"
    assert "ws" not in payload

    user_link.pump()
    assert _pref_value(user_link.b.user_dir) == "123.0"
    assert user_link.a.book.acked("hub") > 0


def test_user_bidirectional_replication_has_no_echo_storm(user_link):
    conn = _write_pref(user_link.a.user_dir, "nodeA", "123.0")
    conn.close()
    user_link.a.drain()
    user_link.pump()
    user_link.b.drain()
    user_link.pump()
    assert _pref_value(user_link.b.user_dir) == "123.0"


def test_user_lost_frame_redelivers_until_ack(user_link):
    conn = _write_pref(user_link.a.user_dir, "nodeA", "123.0")
    conn.close()
    user_link.a.drain()
    user_link.a2b.clear()
    assert user_link.a.book.acked("hub") == 0
    user_link.a.drain()
    user_link.pump()
    assert _pref_value(user_link.b.user_dir) == "123.0"


class FakeUserClient:
    hub_id = "hub1"
    device_id = "dev-b"

    def __init__(self):
        self.sent = []
        self.on_user_op = None
        self.on_user_ack = None
        self.on_hello = None
        self.stopped = False

    def send(self, kind, payload):
        self.sent.append((kind, payload))

    def stop(self):
        self.stopped = True


class LegacyClient(FakeUserClient):
    def __init__(self):
        super().__init__()
        del self.on_user_op


class FakeUserHub:
    def __init__(self, connected=("dev-a", "dev-b")):
        self.user_op_handler = None
        self.user_ack_handler = None
        self.published = []
        self._connected = set(connected)

    def set_user_op_handler(self, fn):
        self.user_op_handler = fn

    def set_user_ack_handler(self, fn):
        self.user_ack_handler = fn

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, dict(payload)))
        return len(self.published)

    def connected_devices(self):
        return sorted(self._connected)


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


def _synced_owner(host, *, hosts=("dev-a", "dev-b")):
    user = host.ensure_owner_user()
    return host.user(user.id).init(sync_policy="synced", sync_hosts=list(hosts))


def test_runtime_attach_client_feature_detection_and_hello_composition(tmp_path):
    from klanker.usersync import UserSyncRuntime

    rt = UserSyncRuntime()
    legacy = LegacyClient()
    assert rt.attach_client(legacy, []) is False

    client = FakeUserClient()
    prior_calls = []
    client.on_hello = lambda payload: prior_calls.append(payload)
    assert rt.attach_client(client, []) is True
    client.on_hello({"reconnect": True})
    assert prior_calls == [{"reconnect": True}]
    rt.stop()


def test_reconcile_owner_user_sync_backfills_only_host_devices(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import reconcile_owner_user_sync, sync_users

    host = Host.from_env()
    owner = host.ensure_owner_user()
    assert owner.sync_policy == "local"
    _write_devices(host, {
        "dev-host-a": {"role": "host"},
        "dev-host-b": {"role": "host"},
        "dev-client": {"role": "client"},
        "dev-guest": {"role": "ws_member", "allowlist": []},
    })

    result = reconcile_owner_user_sync(host)
    assert result["changed"] is True
    assert result["hosts"] == ["dev-host-a", "dev-host-b"]
    owner = host.user(owner.id)
    assert owner.sync_policy == "synced"
    assert set(owner.sync_hosts) == {"dev-host-a", "dev-host-b"}
    assert sync_users()[owner.id]["hosts"] == frozenset({"dev-host-a", "dev-host-b"})

    # One-shot/idempotent: a second boot observes the non-empty synced
    # policy and performs no write or re-ordering churn.
    again = reconcile_owner_user_sync(host)
    assert again["changed"] is False
    assert again["reason"] == "already-configured"


def test_reconcile_owner_user_sync_handles_synced_empty_and_never_merges_nonempty(
        tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import reconcile_owner_user_sync

    host = Host.from_env()
    owner = host.ensure_owner_user()
    host.update_user(owner.id, sync_policy="synced", sync_hosts=[])
    _write_devices(host, {"dev-host": {"role": "host"}})
    result = reconcile_owner_user_sync(host)
    assert result["changed"] is True
    assert set(host.user(owner.id).sync_hosts) == {"dev-host"}

    # A non-empty synced set is operator state, not a backfill candidate:
    # newly paired hosts do not silently join through this boot reconcile.
    host.update_user(owner.id, sync_policy="synced", sync_hosts=["dev-existing"])
    _write_devices(host, {
        "dev-host": {"role": "host"},
        "dev-new": {"role": "host"},
    })
    result = reconcile_owner_user_sync(host)
    assert result["changed"] is False
    assert set(host.user(owner.id).sync_hosts) == {"dev-existing"}


def test_reconcile_owner_user_sync_no_host_devices_stays_local(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import reconcile_owner_user_sync

    host = Host.from_env()
    owner = host.ensure_owner_user()
    _write_devices(host, {
        "dev-client": {"role": "client"},
        "dev-guest": {"role": "ws_member", "allowlist": []},
    })
    result = reconcile_owner_user_sync(host)
    assert result["changed"] is False
    assert result["reason"] == "no-host-devices"
    assert host.user(owner.id).sync_policy == "local"


def test_sync_users_only_synced_nonempty_host_allowlist(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import sync_users

    host = Host.from_env()
    user = _synced_owner(host)
    rows = sync_users()
    assert user.id in rows
    assert rows[user.id]["hosts"] == frozenset({"dev-a", "dev-b"})

    host.user(user.id).init(sync_policy="local", sync_hosts=[])
    assert sync_users() == {}
    host.user(user.id).init(sync_policy="synced", sync_hosts=[])
    assert sync_users() == {}


def test_hub_user_acl_requires_synced_listed_host_device(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import UserSyncRuntime

    host = Host.from_env()
    user = _synced_owner(host)
    _write_devices(host, {
        "dev-a": {"role": "host"},
        "dev-b": {"role": "host"},
        "dev-client": {"role": "client"},
        "dev-guest": {"role": "ws_member", "allowlist": []},
    })
    rt = UserSyncRuntime()
    hub = FakeUserHub()
    assert rt.attach_hub(hub, {user.id: {"dir": user.dir, "hosts": frozenset(user.sync_hosts)}}, "hubNode") is True

    hub.user_op_handler("dev-client", {"user": user.id, "envelopes": []})
    assert rt._hub_workers == {}
    hub.user_op_handler("dev-guest", {"user": user.id, "envelopes": []})
    assert rt._hub_workers == {}
    hub.user_op_handler("dev-unknown", {"user": user.id, "envelopes": []})
    assert rt._hub_workers == {}

    hub.user_op_handler("dev-a", {"user": user.id, "envelopes": []})
    assert (user.id, "dev-a") in rt._hub_workers

    # Removing the device from user.json retires the live worker on reconcile.
    host.user(user.id).init(sync_policy="synced", sync_hosts=["dev-b"])
    rt._reconcile_hub_users()
    assert (user.id, "dev-a") not in rt._hub_workers
    rt.stop()


def test_hub_user_op_fans_out_only_to_connected_listed_host_devices(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import UserSyncRuntime

    host = Host.from_env()
    user = _synced_owner(host)
    _write_devices(host, {
        "dev-a": {"role": "host"},
        "dev-b": {"role": "host"},
        "dev-c": {"role": "client"},
    })
    rt = UserSyncRuntime()
    hub = FakeUserHub(connected=("dev-a", "dev-b", "dev-c"))
    rt.attach_hub(hub, {user.id: {"dir": user.dir, "hosts": frozenset(user.sync_hosts)}}, "hubNode")

    conn = _write_pref(user.dir, "h-dev-a", "321.0")
    conn.close()
    # Force the hub-side worker for dev-a to see the local op as inbound, then
    # drain its replicated journal toward other admitted user hosts.  The
    # sender's own h-dev-a projection origin must never echo back to dev-a.
    rt._drain_user_members(user.id)
    kinds = [(dev, kind) for dev, kind, _payload in hub.published]
    assert ("dev-b", "user:op") in kinds
    assert not any(dev == "dev-a" and kind == "user:op" for dev, kind, _ in hub.published)
    assert not any(dev == "dev-c" and kind.startswith("user:") for dev, kind, _ in hub.published)
    rt.stop()


def test_user_memory_file_replicates_as_store_projection(user_link):
    from klanker.migrate import project_memory

    memory = user_link.a.user_dir / "memory"
    memory.mkdir(parents=True, exist_ok=True)
    (memory / "notes.md").write_text("# notes\nremember this\n", encoding="utf-8")
    conn = connect(user_link.a.user_dir / "store.db")
    try:
        project_memory(conn, user_link.a.user_dir, node="nodeA")
    finally:
        conn.close()

    user_link.a.drain()
    user_link.pump()

    projected = user_link.b.user_dir / "memory" / "projection" / "notes.md"
    assert projected.is_file()
    text = projected.read_text(encoding="utf-8")
    assert "remember this" in text
    assert "generated from store.db" in text


def test_spoke_never_transmits_user_plane_when_device_not_listed(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import UserSyncRuntime

    host = Host.from_env()
    user = _synced_owner(host, hosts=("dev-b",))
    rt = UserSyncRuntime()

    admitted = FakeUserClient()
    assert rt.attach_client(admitted, [(user.id, user.dir)]) is True
    assert [w.uid for w in rt._client_workers["hub1"]] == [user.id]
    rt.detach_client("hub1")

    unlisted = FakeUserClient()
    unlisted.device_id = "dev-c"
    assert rt.attach_client(unlisted, [(user.id, user.dir)]) is True
    assert rt._client_workers["hub1"] == []
    assert not any(kind == "user:op" for kind, _payload in unlisted.sent)

    # Moving the allowlist away retires an already attached worker; moving it
    # back recreates one on reconcile.
    admitted = FakeUserClient()
    rt.attach_client(admitted, [(user.id, user.dir)])
    host.user(user.id).init(sync_policy="synced", sync_hosts=["dev-x"])
    rt._reconcile_client_users()
    assert rt._client_workers["hub1"] == []
    host.user(user.id).init(sync_policy="synced", sync_hosts=["dev-b"])
    rt._reconcile_client_users()
    assert [w.uid for w in rt._client_workers["hub1"]] == [user.id]
    rt.stop()


def _write_hubs(host, rows: dict) -> None:
    cdir = host.dir / "clients"
    cdir.mkdir(parents=True, exist_ok=True)
    (cdir / "hubs.json").write_text(json.dumps({"hubs": rows}), encoding="utf-8")


def test_reconcile_owner_link_unions_own_spoke_device_id(tmp_path, monkeypatch):
    """A pure spoke has no registry rows for itself — its sender ACL matches
    its own hub-link device id, so owner-marked links must join sync_hosts
    or the spoke receives fan-out but can never upload (relay side: the
    hub fan-out allowlist separately carries the spoke id)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import reconcile_owner_user_sync

    host = Host.from_env()
    owner = host.ensure_owner_user()
    # Pure spoke: empty device registry, one owner-marked hub link.
    _write_hubs(host, {
        "hub-main": {"hub_url": "https://hub:8787", "device_id": "dev-self",
                     "owner_link": True},
    })
    result = reconcile_owner_user_sync(host)
    assert result["changed"] is True
    assert list(host.user(owner.id).sync_hosts) == ["dev-self"]


def test_reconcile_owner_link_excludes_ws_member_and_legacy(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import reconcile_owner_user_sync

    host = Host.from_env()
    owner = host.ensure_owner_user()
    _write_hubs(host, {
        "hub-guest": {"hub_url": "https://other:8787",
                      "device_id": "dev-guest-cred", "owner_link": False},
        "hub-legacy": {"hub_url": "https://old:8787",
                       "device_id": "dev-legacy"},
        "hub-owner": {"hub_url": "https://hub:8787",
                      "device_id": "dev-self", "owner_link": True},
    })
    result = reconcile_owner_user_sync(host)
    assert result["changed"] is True
    # ws_member credentials never authorize the owner user plane; unmarked
    # legacy rows are ambiguous and stay out until re-linked.
    assert list(host.user(owner.id).sync_hosts) == ["dev-self"]


def test_reconcile_owner_link_unions_with_registry_hosts(tmp_path, monkeypatch):
    """Mixed hub+spoke host: registry host devices and own owner-link ids
    union into one fleet set."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.usersync import reconcile_owner_user_sync

    host = Host.from_env()
    owner = host.ensure_owner_user()
    _write_devices(host, {"dev-remote": {"role": "host"},
                          "dev-guest": {"role": "ws_member"}})
    _write_hubs(host, {"hub-up": {"hub_url": "https://up:8787",
                                  "device_id": "dev-self", "owner_link": True}})
    result = reconcile_owner_user_sync(host)
    assert result["changed"] is True
    assert set(host.user(owner.id).sync_hosts) == {"dev-remote", "dev-self"}


def _member_plane_host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from agents_workspace.members import write_members

    host = Host.from_env()
    owner = host.ensure_owner_user()
    guest = host.user("u_cypoe0000001").init(sync_policy="synced", sync_hosts=["dev-cypoe"])
    other = host.user("u_other0000001").init(sync_policy="synced", sync_hosts=["dev-cypoe"])
    ws = host.create("wshared")
    host.update_workspace("wshared", sync_policy="shared", sync_hosts=["dev-cypoe"])
    ws = host.workspace("wshared")
    write_members(ws, [{"id": "dev-cypoe", "role": "member", "user_id": guest.id}])
    _write_devices(host, {"dev-cypoe": {"role": "ws_member", "allowlist": ["wshared"]}})
    return host, owner, guest, other, ws


def test_ws_member_bound_to_uid_can_sync_exact_own_plane(tmp_path, monkeypatch):
    from klanker.usersync import UserSyncRuntime

    _host, _owner, guest, _other, _ws = _member_plane_host(tmp_path, monkeypatch)
    rt = UserSyncRuntime()
    assert rt._allows_user_device(guest.id, "dev-cypoe") is True

    hub = FakeUserHub(connected=("dev-cypoe",))
    rt.attach_hub(hub, {guest.id: {"dir": guest.dir, "hosts": frozenset(guest.sync_hosts)}}, "hubNode")
    conn = _write_pref(guest.dir, "h-other-origin", "456.0")
    conn.close()
    hub.user_op_handler("dev-cypoe", {"user": guest.id, "envelopes": [], "batch_cursor": 0})
    assert (guest.id, "dev-cypoe") in rt._hub_workers
    hub.user_ack_handler("dev-cypoe", {"user": guest.id, "cursor": 0})
    rt._drain_user_members(guest.id)
    assert any(dev == "dev-cypoe" and kind == "user:op" for dev, kind, _ in hub.published)
    rt.stop()


def test_ws_member_user_acl_negative_proofs_fail_closed(tmp_path, monkeypatch):
    from klanker.usersync import UserSyncRuntime

    host, owner, guest, other, ws = _member_plane_host(tmp_path, monkeypatch)
    rt = UserSyncRuntime()
    # Absolute owner guard, even when the device is forcibly listed on the owner plane.
    host.user(owner.id).init(sync_policy="synced", sync_hosts=["dev-cypoe"])
    assert rt._allows_user_device(owner.id, "dev-cypoe") is False
    # Cross-user binding never widens sideways.
    assert rt._allows_user_device(other.id, "dev-cypoe") is False
    # No member user_id binding is no proof.
    from agents_workspace.members import write_members

    write_members(ws, [{"id": "dev-cypoe", "role": "member"}])
    assert rt._allows_user_device(guest.id, "dev-cypoe") is False
    # Corrupt members.json is never partially trusted.
    ws.members.write_text("{not-json", encoding="utf-8")
    assert rt._allows_user_device(guest.id, "dev-cypoe") is False
    rt.stop()


def test_ws_member_owner_hello_remains_ignored(tmp_path, monkeypatch):
    _member_plane_host(tmp_path, monkeypatch)
    from klanker.usersync import UserSyncRuntime

    rt = UserSyncRuntime()
    calls = []
    monkeypatch.setattr(
        "klanker.usersync.converge_owner_hello",
        lambda *args, **kwargs: calls.append((args, kwargs)))
    rt._hub_owner_hello("dev-cypoe", {"owner_user": "u_owner0000001"})
    assert calls == []
    rt.stop()
