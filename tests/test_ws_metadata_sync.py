"""klanker#276: portable workspace metadata rides ws:announce.

The relay transport is deliberately a fake here: the wire contract under
test is klanker's announce construction, hub desired-state merge, spoke
adoption, and the reconcile fingerprint.
"""
from __future__ import annotations

import json

import pytest


class _SpokeClient:
    hub_id = "hub1"
    device_id = "dev-b"

    def __init__(self):
        self.sent = []
        self.on_ws = None
        self.on_op = None
        self.on_ack = None
        self.on_hello = None

    def send(self, kind, payload):
        self.sent.append((kind, payload))


class _OwnerClient(_SpokeClient):
    device_id = "dev-a"


class _FakeHub:
    def __init__(self):
        self.ws_handler = None
        self.op_handler = None
        self.published = []

    def set_op_handler(self, h):
        self.op_handler = h

    def set_ack_handler(self, h):
        pass

    def set_ws_handler(self, h):
        self.ws_handler = h

    def set_connect_handler(self, h):
        pass

    def connected_devices(self):
        return []

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))


def _close_runtime(rt):
    for worker in rt._workers():
        try:
            worker.close()
        except Exception:  # noqa: BLE001
            pass


def _metadata(*, owner="dev-a", failover="standby", lease_sec=90):
    return {
        "default_host": "dev-a",
        "repos": [{
            "slug": "org/app",
            "url": "git@example.invalid:org/app.git",
            "checkout_mode": "worktree",
        }],
        "execution": {
            "owner": owner,
            "failover": failover,
            "lease_sec": lease_sec,
        },
        "default_persona": "builder",
        "isolation": "container",
    }


def _announce(meta, *, seq=1, label="shared-ws"):
    payload = {
        "ws": "w1",
        "label": label,
        "owner": str((meta.get("execution") or {}).get("owner") or "dev-a"),
        "sync_hosts": ["dev-a", "dev-b"],
        "sync_policy": "synced",
        "seq": seq,
    }
    payload.update(meta)
    return payload


def _host(monkeypatch, path):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(path))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    return host


def _own_fleet(host, *device_ids):
    """Prove the fake channel ids are active machines of this host's owner."""
    from klanker import ownership

    owner = host.ensure_owner_user()
    uid = str(getattr(owner, "id", owner))
    rows = {}
    devices_path = host.clients / "devices.json"
    if devices_path.is_file():
        try:
            rows = dict(json.loads(devices_path.read_text(encoding="utf-8")).get("devices") or {})
        except json.JSONDecodeError:
            rows = {}
    for device_id in device_ids:
        did = str(device_id)
        if not did:
            continue
        host_id = f"h-{did}"
        rows[did] = {"label": did, "host_id": host_id, "role": "host",
                     "created_at": 1, "last_seen": 1}
        ownership.upsert_user_machine(
            host, uid, host_id, credential_ids=[did], status="active")
    host.clients.mkdir(parents=True, exist_ok=True)
    devices_path.write_text(json.dumps({"devices": rows}), encoding="utf-8")
    return owner


def _announces(client):
    return [p for k, p in client.sent if k == "ws:announce"]


def test_adopting_spoke_applies_portable_metadata_on_first_announce(
        tmp_path, monkeypatch):
    host = _host(monkeypatch, tmp_path / "spoke-host")
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    try:
        client.on_ws("ws:announce", _announce(_metadata()))
        ws = host.workspace("w1")
        assert ws.default_host == "dev-a"
        assert [dict(r) for r in ws.repos] == _metadata()["repos"]
        assert ws.default_persona == "builder"
        assert (ws.personas / "builder" / "persona.json").is_file()
        assert ws.isolation == "container"
        execution = dict(ws.execution or {})
        assert execution["owner"] == "dev-a"
        assert execution["failover"] == "standby"
        assert execution["lease_sec"] == 90
        assert "path" not in ws.repos[0]
    finally:
        _close_runtime(rt)


def test_owner_execution_fields_win_but_host_local_execution_keys_survive(
        tmp_path, monkeypatch):
    host = _host(monkeypatch, tmp_path / "spoke-host")
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    try:
        client.on_ws("ws:announce", _announce(_metadata()))
        # A synced peer may carry local execution hardening/capability knobs.
        # The owner's next desired-state announce resets only the portable
        # owner-owned triple; those host-local keys must survive untouched.
        host.update_workspace(
            "w1",
            execution={
                "owner": "dev-local",
                "failover": "none",
                "lease_sec": 30,
                "allow_guest_local": True,
                "container_net": "bridge",
            })
        client.on_ws("ws:announce", _announce(_metadata(), seq=2))
        execution = dict(host.workspace("w1").execution or {})
        assert execution["owner"] == "dev-a"
        assert execution["failover"] == "standby"
        assert execution["lease_sec"] == 90
        assert execution["allow_guest_local"] is True
        assert execution["container_net"] == "bridge"
    finally:
        _close_runtime(rt)


def test_outgoing_announce_metadata_and_metadata_only_reconcile(
        tmp_path, monkeypatch):
    host = _host(monkeypatch, tmp_path / "owner-host")
    host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1",
        sync_policy="synced",
        sync_hosts=["dev-a", "dev-b"],
        default_host="dev-a",
        repos=_metadata()["repos"],
        isolation="container",
        execution={
            "owner": "dev-a",
            "failover": "none",
            "lease_sec": 45,
            "allow_guest_local": True,
            "container_net": "bridge",
        })
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _OwnerClient()
    rt.attach_client(client, [])
    try:
        rt._reconcile_shares()
        first = _announces(client)
        assert len(first) == 1
        payload = first[0]
        assert payload["default_host"] == "dev-a"
        assert payload["repos"] == _metadata()["repos"]
        assert payload["default_persona"] == "builder"
        assert payload["isolation"] == "container"
        assert payload["execution"] == {
            "owner": "dev-a", "failover": "none", "lease_sec": 45}
        # The portable wire object deliberately excludes host-local
        # execution hardening/container knobs and repo checkout paths.
        assert "allow_guest_local" not in payload["execution"]
        assert "container_net" not in payload["execution"]
        assert all("path" not in row for row in payload["repos"])
        assert len(json.dumps(payload)) < 4096

        host.update_workspace(
            "w1", execution={"failover": "standby", "lease_sec": 120})
        client.sent.clear()
        rt._reconcile_shares()
        second = _announces(client)
        assert len(second) == 1, (
            "metadata-only execution edit did not change the announce "
            "fingerprint")
        assert second[0]["execution"]["failover"] == "standby"
        assert second[0]["execution"]["lease_sec"] == 120

        # Host-local execution hardening is deliberately outside the portable
        # blob: editing it alone must not gossip a new desired-state frame.
        host.update_workspace(
            "w1", execution={"container_pids_limit": 128,
                             "container_memory": "1g"})
        client.sent.clear()
        rt._reconcile_shares()
        assert _announces(client) == []
    finally:
        _close_runtime(rt)


def test_metadata_fingerprint_survives_runtime_restart(
        tmp_path, monkeypatch):
    """Persisted share_state rows carry the blob digest: a restart neither
    replays unchanged metadata nor loses the next metadata-only diff."""
    host = _host(monkeypatch, tmp_path / "owner-host")
    host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _OwnerClient()
    rt.attach_client(client, [])
    try:
        rt._reconcile_shares()
        assert len(_announces(client)) == 1
    finally:
        _close_runtime(rt)

    rt2 = SyncRuntime()
    client2 = _OwnerClient()
    rt2.attach_client(client2, [])
    try:
        rt2._reconcile_shares()
        assert _announces(client2) == []
        host.update_workspace(
            "w1", execution={"failover": "standby", "lease_sec": 90})
        rt2._reconcile_shares()
        frames = _announces(client2)
        assert len(frames) == 1
        assert frames[0]["execution"]["failover"] == "standby"
    finally:
        _close_runtime(rt2)


def test_every_metadata_field_participates_in_reconcile_fingerprint(
        tmp_path, monkeypatch):
    """The card's critical fingerprint gate is not execution-only: repos,
    default_host, default_persona, and isolation each re-gossip alone."""
    host = _host(monkeypatch, tmp_path / "owner-host")
    ws = host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from klanker.wssync import SyncRuntime

    def set_persona(persona):
        path = ws.workspace_file
        meta = json.loads(path.read_text(encoding="utf-8"))
        meta["default_persona"] = persona
        path.write_text(json.dumps(meta), encoding="utf-8")

    rt = SyncRuntime()
    client = _OwnerClient()
    rt.attach_client(client, [])
    repos = [{"slug": "org/other", "url": "git@example.invalid:org/other.git",
              "checkout_mode": "shared"}]
    mutations = [
        ("default_host",
         lambda: host.update_workspace("w1", default_host="dev-b"), "dev-b"),
        ("repos",
         lambda: host.update_workspace("w1", repos=repos), repos),
        ("default_persona", lambda: set_persona("researcher"), "researcher"),
        ("isolation",
         lambda: host.update_workspace("w1", isolation="container"), "container"),
    ]
    try:
        rt._reconcile_shares()
        assert len(_announces(client)) == 1
        for field, apply, expected in mutations:
            apply()
            client.sent.clear()
            rt._reconcile_shares()
            frames = _announces(client)
            assert len(frames) == 1, f"{field}-only edit did not re-announce"
            assert frames[0][field] == expected
    finally:
        _close_runtime(rt)


def test_relay_patch_write_path_fires_metadata_reconcile_immediately(
        tmp_path, monkeypatch):
    """Cross-check the real PATCH write path, not just Host.update_workspace:
    agents_relay.patch_workspace invokes klanker's ws_policy_changed hook and
    the execution-only diff upstreams a fresh announce in the same turn."""
    host = _host(monkeypatch, tmp_path / "owner-host")
    host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from agents_relay import workspaces as relay_workspaces
    from klanker import mgmt
    from klanker import wssync

    rt = wssync.SyncRuntime()
    client = _OwnerClient()
    rt.attach_client(client, [])
    old_runtime = wssync._runtime()
    old_hook = relay_workspaces.ws_policy_changed_fn
    wssync._set_runtime(rt)
    relay_workspaces.ws_policy_changed_fn = mgmt.ws_policy_changed
    try:
        rt._reconcile_shares()
        assert len(_announces(client)) == 1
        client.sent.clear()
        relay_workspaces.patch_workspace(
            "w1", {"execution": {"failover": "standby", "lease_sec": 120}})
        frames = _announces(client)
        assert len(frames) == 1, (
            "PATCH /v1/workspaces execution edit did not fire the immediate "
            "ws_policy_changed reconcile")
        assert frames[0]["execution"] == {
            "owner": "dev-a", "failover": "standby", "lease_sec": 120}
    finally:
        relay_workspaces.ws_policy_changed_fn = old_hook
        wssync._set_runtime(old_runtime)
        _close_runtime(rt)


def test_hub_local_metadata_patch_fans_out_without_member_or_label_change(
        tmp_path, monkeypatch):
    """The hub-role reconcile diff also keys on the metadata blob. A PATCH
    local to the hub host must republish even when members/label/policy are
    byte-identical."""
    host = _host(monkeypatch, tmp_path / "hub-host")
    ws = host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        default_host="dev-a", repos=_metadata()["repos"],
        isolation="container",
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = _FakeHub()
    rt.attach_hub(hub, {
        "w1": {"dir": ws.dir, "hosts": frozenset({"dev-a", "dev-b"}),
               "label": "shared-ws", "policy": "synced"},
    }, "hubNode")
    try:
        rt._reconcile_shares()
        hub.published.clear()
        host.update_workspace(
            "w1", execution={"failover": "standby", "lease_sec": 120})
        rt._reconcile_shares()
        frames = [p for d, k, p in hub.published
                  if k == "ws:announce"]
        assert {d for d, k, _p in hub.published
                if k == "ws:announce"} == {"dev-a", "dev-b"}
        assert len(frames) == 2
        assert all(p["execution"]["failover"] == "standby" for p in frames)
        assert all(p["execution"]["lease_sec"] == 120 for p in frames)
    finally:
        _close_runtime(rt)


def test_hub_discovery_stores_metadata_fingerprint_no_republish_loop(
        tmp_path, monkeypatch):
    """A ws discovered by periodic hub reconcile records the metadata digest
    in _ws_lookup. Otherwise every tick miscompares the missing digest and
    republishes an unchanged desired-state frame forever."""
    host = _host(monkeypatch, tmp_path / "hub-host")
    ws = host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a"],
        default_host="dev-a", repos=_metadata()["repos"],
        isolation="container",
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = _FakeHub()
    rt.attach_hub(hub, {}, "hubNode")
    try:
        rt._reconcile_shares()
        assert [k for _d, k, _p in hub.published].count("ws:announce") == 1
        hub.published.clear()
        rt._reconcile_shares()
        assert [p for _d, k, p in hub.published if k == "ws:announce"] == []
    finally:
        _close_runtime(rt)


def test_non_owner_wire_metadata_cannot_mutate_hub_workspace(
        tmp_path, monkeypatch):
    """The wire execution triple is a claim, not an ownership transfer.
    Hub-side owner authority still drops a non-owner desired-state frame
    before any portable metadata is applied."""
    host = _host(monkeypatch, tmp_path / "hub-host")
    ws = host.create("w1", label="shared-ws", persona="builder")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        default_host="dev-a", isolation="local",
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = _FakeHub()
    rt.attach_hub(hub, {
        "w1": {"dir": ws.dir, "hosts": frozenset({"dev-a", "dev-b"}),
               "label": "shared-ws", "policy": "synced"},
    }, "hubNode")
    try:
        hostile = {
            "ws": "w1", "label": "hostile", "owner": "dev-b",
            "sync_hosts": ["dev-b"], "sync_policy": "synced", "seq": 1,
            "default_host": "dev-b", "repos": [],
            "execution": {"owner": "dev-b", "failover": "standby",
                          "lease_sec": 900},
            "default_persona": "other", "isolation": "container",
        }
        rt._hub_announce(hub, "dev-b", "w1", hostile)
        after = host.workspace("w1")
        assert after.label == "shared-ws"
        assert after.default_host == "dev-a"
        assert after.execution["owner"] == "dev-a"
        assert after.execution["failover"] == "none"
        assert after.default_persona == "builder"
        assert after.isolation == "local"
        assert hub.published == []
    finally:
        _close_runtime(rt)


def test_execution_change_roundtrips_owner_hub_spoke(tmp_path, monkeypatch):
    """Focused two-host gate: owner metadata edit is merged on the hub and
    adopted by the spoke on the next announce roundtrip."""
    owner_host = _host(monkeypatch, tmp_path / "owner-host")
    _own_fleet(owner_host, "dev-a", "dev-b")
    owner_host.create("w1", label="shared-ws", persona="builder")
    owner_host.update_workspace(
        "w1",
        sync_policy="synced",
        sync_hosts=["dev-a", "dev-b"],
        default_host="dev-a",
        repos=_metadata()["repos"],
        isolation="container",
        execution={"owner": "dev-a", "failover": "none", "lease_sec": 45})
    from klanker.wssync import SyncRuntime

    owner_rt = SyncRuntime()
    owner_client = _OwnerClient()
    owner_rt.attach_client(owner_client, [])
    hub_rt = None
    spoke_rt = None
    try:
        owner_rt._reconcile_shares()
        initial = _announces(owner_client)[-1]

        hub_host = _host(monkeypatch, tmp_path / "hub-host")
        _own_fleet(hub_host, "dev-a", "dev-b")
        hub_rt = SyncRuntime()
        hub = _FakeHub()
        hub_rt.attach_hub(hub, {}, "hubNode")
        hub.ws_handler("dev-a", "ws:announce", dict(initial))
        down1 = [p for d, k, p in hub.published
                 if d == "dev-b" and k == "ws:announce"][-1]
        hub_ws = hub_host.workspace("w1")
        assert hub_ws.default_host == "dev-a"
        assert [dict(r) for r in hub_ws.repos] == _metadata()["repos"]
        assert hub_ws.default_persona == "builder"
        assert hub_ws.isolation == "container"
        assert down1["default_persona"] == "builder"
        assert down1["isolation"] == "container"

        spoke_host = _host(monkeypatch, tmp_path / "spoke-host")
        _own_fleet(spoke_host, "dev-a", "dev-b")
        spoke_rt = SyncRuntime()
        spoke = _SpokeClient()
        spoke_rt.attach_client(spoke, [])
        spoke.on_ws("ws:announce", dict(down1))
        assert dict(spoke_host.workspace("w1").execution or {})["lease_sec"] == 45

        monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "owner-host"))
        owner_host.update_workspace(
            "w1", execution={"failover": "standby", "lease_sec": 120})
        owner_client.sent.clear()
        owner_rt._reconcile_shares()
        upstream2 = _announces(owner_client)[-1]
        assert upstream2["execution"]["lease_sec"] == 120

        monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "hub-host"))
        hub.published.clear()
        hub.ws_handler("dev-a", "ws:announce", dict(upstream2))
        down2 = [p for d, k, p in hub.published
                 if d == "dev-b" and k == "ws:announce"][-1]
        assert down2["execution"]["failover"] == "standby"
        assert down2["execution"]["lease_sec"] == 120
        assert dict(hub_host.workspace("w1").execution or {})["lease_sec"] == 120

        monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "spoke-host"))
        spoke.on_ws("ws:announce", dict(down2))
        execution = dict(spoke_host.workspace("w1").execution or {})
        assert execution["owner"] == "dev-a"
        assert execution["failover"] == "standby"
        assert execution["lease_sec"] == 120
    finally:
        _close_runtime(owner_rt)
        if hub_rt is not None:
            _close_runtime(hub_rt)
        if spoke_rt is not None:
            _close_runtime(spoke_rt)


@pytest.mark.parametrize("bad_key,bad_value", [
    ("path", "C:/host-local/checkout"),
    ("worktree", "C:/host-local/checkout"),
])
def test_repos_host_local_path_keys_reject_the_announce(
        tmp_path, monkeypatch, bad_key, bad_value):
    host = _host(monkeypatch, tmp_path / "spoke-host")
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    meta = _metadata()
    meta["repos"][0][bad_key] = bad_value
    try:
        client.on_ws("ws:announce", _announce(meta))
        assert not host.workspace_exists("w1")
    finally:
        _close_runtime(rt)


def test_legacy_announce_without_metadata_still_adopts(tmp_path, monkeypatch):
    """Mixed-version interop: pre-#276 frames remain valid. They apply the
    old ownership tuple and simply leave the new metadata at local defaults."""
    host = _host(monkeypatch, tmp_path / "spoke-host")
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    try:
        client.on_ws("ws:announce", {
            "ws": "w1", "label": "legacy", "owner": "dev-a",
            "sync_hosts": ["dev-a", "dev-b"], "sync_policy": "synced",
            "seq": 1})
        ws = host.workspace("w1")
        assert ws.label == "legacy"
        assert ws.sync_policy == "synced"
        assert dict(ws.execution or {})["owner"] == "dev-a"
        assert ws.default_persona == "default"
    finally:
        _close_runtime(rt)


def test_explicit_collision_adoption_applies_the_same_metadata(
        tmp_path, monkeypatch):
    """A collision stores the WHOLE desired frame. When the operator later
    adopts it explicitly, metadata must come from that stored frame — not
    wait for the hub to happen to re-announce (klanker#186 + #276)."""
    host = _host(monkeypatch, tmp_path / "spoke-host")
    ws = host.create("w1", label="independent-local")
    custom = ws.memory / "notes.md"
    custom.parent.mkdir(parents=True, exist_ok=True)
    custom.write_text("local work\n", encoding="utf-8")
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    try:
        client.on_ws("ws:announce", _announce(_metadata()))
        assert host.workspace("w1").label == "independent-local"
        assert rt.pending_collisions("w1")
        # The explicit operator act is flipping the room into sync mode;
        # adopt_pending_collision then applies the stored desired frame.
        host.update_workspace("w1", sync_policy="synced", sync_hosts=[])
        assert rt.adopt_pending_collision("w1", "hub1") is True
        ws = host.workspace("w1")
        assert ws.default_host == "dev-a"
        assert [dict(r) for r in ws.repos] == _metadata()["repos"]
        assert ws.default_persona == "builder"
        assert ws.isolation == "container"
        execution = dict(ws.execution or {})
        assert execution["failover"] == "standby"
        assert execution["lease_sec"] == 90
    finally:
        _close_runtime(rt)


@pytest.mark.parametrize("mutate", [
    lambda m: m.pop("default_host"),
    lambda m: m["execution"].update({"container_net": "bridge"}),
    lambda m: m.update({"default_persona": "bad/../persona"}),
    lambda m: m["execution"].update({"lease_sec": 14}),
    lambda m: m["execution"].update({"owner": "not a peer"}),
    lambda m: m.update({"default_host": "not a host"}),
    lambda m: m["repos"].append(dict(m["repos"][0])),
])
def test_malformed_metadata_rejects_the_whole_announce(
        tmp_path, monkeypatch, mutate):
    """Metadata is one atomic desired-state blob: partial frames, host-local
    execution keys, bad persona ids, or bad lease values are never half-applied."""
    host = _host(monkeypatch, tmp_path / "spoke-host")
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    meta = _metadata()
    mutate(meta)
    try:
        client.on_ws("ws:announce", _announce(meta))
        assert not host.workspace_exists("w1")
    finally:
        _close_runtime(rt)
