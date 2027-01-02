"""Execution-fleet projection: machines, historical bindings, channel credentials."""
from __future__ import annotations

import json
import os

import pytest
from agents_workspace import Host

from klanker import ownership


@pytest.fixture()
def host_env(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith(("AGENTS_", "KLANKER_")):
            monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    return host


def _write_machine_replay(host, uid: str, host_id: str, *, credential_ids=(), status="active", pubkey="did:key:z-shared", role="host", host_kind=""):
    attrs = {
        "user_machine:host_id": host_id,
        "user_machine:display_name": f"Machine {host_id}",
        "user_machine:role": role,
        "user_machine:host_kind": host_kind,
        "user_machine:os": "linux",
        "user_machine:pubkey": pubkey,
        "user_machine:credential_ids": list(credential_ids),
        "user_machine:status": status,
        "user_machine:sync_mode": "full",
        "user_machine:excluded_workspaces": [],
    }
    return ownership.upsert_store_record(
        ownership.user_store_path(host, uid),
        ownership.user_machine_entity(uid, host_id),
        attrs,
        node="old-writer",
    )


def _write_device_replay(host, uid: str, device_id: str, *, status="active"):
    attrs = {
        "user_device:device_id": device_id,
        "user_device:label": device_id,
        "user_device:status": status,
        "user_device:sync_mode": "full",
        "user_device:excluded_workspaces": [],
    }
    return ownership.upsert_store_record(
        ownership.user_store_path(host, uid),
        ownership.user_device_entity(uid, device_id),
        attrs,
        node="old-writer",
    )


def _write_hubs(host, rows: dict) -> None:
    path = host.clients / "hubs.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"hubs": rows}), encoding="utf-8")


def _seed_bug_shape(host, uid: str):
    own = str(host.host_id())
    _write_machine_replay(
        host, uid, "host_mac",
        credential_ids=["mac-alias-a", "mac-alias-b", "dev-mac-paired"])
    _write_machine_replay(host, uid, "host_pc", credential_ids=["dev-pc-paired"])
    for host_id in (own, "host_hub_alpha", "host_hub_beta", "host_hub_gamma"):
        _write_machine_replay(host, uid, host_id, credential_ids=[], role="hub", host_kind="server")
    ownership.upsert_user_device(host, uid, "dev-mac-paired", label="Mac paired")
    ownership.upsert_user_device(host, uid, "dev-pc-paired", label="PC paired")
    # Even a legacy row spelled exactly like a credentialless machine host_id
    # is ambiguous evidence: the canonical host_id is execution identity, not
    # a channel credential.
    ownership.upsert_user_device(host, uid, "host_hub_alpha", label="legacy host spelling")
    return own


def test_repeated_reconcile_projects_only_eligible_channel_credentials(host_env):
    host = host_env
    owner = host.ensure_owner_user()
    uid = owner.id
    own = _seed_bug_shape(host, uid)
    bad = {"mac-alias-a", "mac-alias-b", own, "host_hub_alpha", "host_hub_beta", "host_hub_gamma"}
    good = {"dev-mac-paired", "dev-pc-paired"}
    host.update_user(uid, sync_policy="synced", sync_hosts=sorted(bad | good))
    ws = host.create("fleetws", sync_policy="synced", sync_hosts=[])

    first = ownership.reconcile_user_sync_hosts(host, force=True)
    assert set(first["hosts"]) == good
    assert set(host.user(uid).sync_hosts) == good
    second = ownership.reconcile_user_sync_hosts(host, force=True)
    assert second["changed"] is False
    assert set(second["hosts"]) == good

    rows = ownership.read_user_devices_with_machines(host, uid)
    assert {row["device_id"] for row in rows if row.get("eligible")} == good
    assert {row["device_id"] for row in rows if row.get("status") == "historical"} == {"mac-alias-a", "mac-alias-b"}
    assert ownership.compile_workspace_devices(host, ws) == frozenset(good)
    ownership.project_workspace_devices(host, ws, ownership.compile_workspace_devices(host, ws), cataloged=True)
    assert set(host.workspace("fleetws").sync_hosts or ()) == good

    projection = ownership.project_user_fleet(host, uid)
    channel_ids = {row["device_id"] for row in projection["channel_credentials"]}
    target_ids = {row["host_id"] for row in projection["execution_targets"]}
    machines = {row["host_id"]: row for row in projection["machines"]}
    blocked = projection["blocked"]
    assert channel_ids == good
    assert {"host_mac", "host_pc", own} <= target_ids
    targets = {row["host_id"]: row for row in projection["execution_targets"]}
    assert set(targets["host_mac"]["binding_ids"]) == {"mac-alias-a", "mac-alias-b", "dev-mac-paired"}
    assert targets["host_mac"]["eligible_channel_ids"] == ["dev-mac-paired"]
    assert set(targets[own]["host_id_aliases"]) == {"host_hub_alpha", "host_hub_beta", "host_hub_gamma"}
    assert not target_ids.intersection({"host_hub_alpha", "host_hub_beta", "host_hub_gamma"})
    assert set(machines[own].get("host_id_aliases") or []) == {"host_hub_alpha", "host_hub_beta", "host_hub_gamma"}
    assert set(machines["host_mac"]["credential_ids"]) == {"mac-alias-a", "mac-alias-b", "dev-mac-paired"}
    assert blocked["mac-alias-a"] == "alias-only-binding"
    assert blocked["mac-alias-b"] == "alias-only-binding"
    assert blocked[own] == "credentialless-host-id"
    assert blocked["host_hub_alpha"] == "credentialless-host-id"

    rows_after = {row["host_id"]: row for row in ownership.read_user_machines(host, uid)}
    assert set(rows_after["host_mac"]["credential_ids"]) == {"mac-alias-a", "mac-alias-b", "dev-mac-paired"}
    assert rows_after[own]["status"] == "active"


def test_offline_spoke_owner_link_and_replicated_credential_survive(host_env):
    host = host_env
    owner = host.ensure_owner_user()
    uid = owner.id
    _write_machine_replay(host, uid, "host_pc", credential_ids=["dev-pc"])
    _write_machine_replay(host, uid, str(host.host_id()), credential_ids=["dev-self"])
    ownership.upsert_user_device(host, uid, "dev-pc", label="PC")
    _write_hubs(host, {
        "hub-main": {"hub_url": "https://hub.example.test", "device_id": "dev-self",
                     "owner_link": True, "label": "hub"},
    })
    host.update_user(uid, sync_policy="synced", sync_hosts=["dev-pc", "dev-self"])

    ownership.reconcile_user_device_directory(host, strict=True)
    result = ownership.reconcile_user_sync_hosts(host, force=True)

    assert set(result["hosts"]) == {"dev-pc", "dev-self"}
    assert ownership.reconcile_user_sync_hosts(host, force=True)["changed"] is False
    rows = ownership.read_user_devices_with_machines(host, uid)
    assert {row["device_id"] for row in rows} == {"dev-pc", "dev-self"}
    by_id = {row["device_id"]: row for row in rows}
    assert by_id["dev-self"]["channel_evidence"] == "owner-link"
    assert by_id["dev-pc"]["channel_evidence"] == "replicated-credential"


def test_legacy_standalone_user_device_rows_remain_channel_credentials(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    ownership.upsert_user_device(host, uid, "dev-legacy", label="Legacy")
    host.update_user(uid, sync_policy="synced", sync_hosts=["dev-legacy"])

    rows = ownership.read_user_devices_with_machines(host, uid)

    assert {row["device_id"] for row in rows} == {"dev-legacy"}
    assert rows[0]["channel_evidence"] == "legacy-credential"
    projection = ownership.project_user_fleet(host, uid)
    target = next(row for row in projection["execution_targets"] if row.get("legacy_channel_machine"))
    assert target["host_id"] == "dev-legacy"
    assert target["binding_ids"] == ["dev-legacy"]
    assert target["eligible_channel_ids"] == ["dev-legacy"]
    assert ownership.reconcile_user_sync_hosts(host, force=True)["hosts"] == ["dev-legacy"]


def test_local_ipc_never_becomes_a_channel_even_with_legacy_row(host_env):
    from agents_relay.devices import mint_device

    host = host_env
    uid = host.ensure_owner_user().id
    own = str(host.host_id())
    mint_device("dev-loop", label="klanker-desktop-loop", host_id=own, role="host", local_ipc=True)
    _write_machine_replay(host, uid, own, credential_ids=["dev-loop"])
    ownership.upsert_user_device(host, uid, "dev-loop", label="loop")
    host.update_user(uid, sync_policy="synced", sync_hosts=["dev-loop"])
    ws = host.create("loopback-closed", sync_policy="synced", sync_hosts=["dev-loop"])

    result = ownership.reconcile_user_sync_hosts(host, force=True)
    projection = ownership.project_user_fleet(host, uid)

    assert result["hosts"] == []
    assert projection["blocked"]["dev-loop"] == "local-ipc"
    assert "dev-loop" not in {row["device_id"] for row in projection["channel_credentials"]}
    assert ownership.compile_workspace_devices(host, ws) == frozenset()


def test_non_loopback_self_credential_remains_a_channel(host_env):
    from agents_relay.devices import mint_device

    host = host_env
    uid = host.ensure_owner_user().id
    own = str(host.host_id())
    mint_device("dev-self-net", label="Self paired", host_id=own, role="host")

    projection = ownership.project_user_fleet(host, uid)

    row = next(row for row in projection["channel_credentials"] if row["device_id"] == "dev-self-net")
    assert row["eligible"] is True
    assert row["host_id"] == own
    assert "dev-self-net" not in projection["blocked"]


def test_revoke_one_credential_does_not_revoke_machine_or_sibling(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_mac", credential_ids=["dev-mac-a", "dev-mac-b"])
    ownership.upsert_user_device(host, uid, "dev-mac-a")
    ownership.upsert_user_device(host, uid, "dev-mac-b")
    ws = host.create("granular", sync_policy="synced", sync_hosts=[])

    ownership.revoke_user_device_everywhere(host, "dev-mac-a")
    rows = {row["device_id"]: row for row in ownership.read_user_devices_with_machines(host, uid)}
    machine = next(row for row in ownership.read_user_machines(host, uid) if row["host_id"] == "host_mac")

    assert rows["dev-mac-a"]["status"] == "revoked"
    assert rows["dev-mac-b"]["status"] == "active"
    assert machine["status"] == "active"
    assert ownership.compile_workspace_devices(host, ws) == frozenset({"dev-mac-b"})

    ownership.merge_user_machine(host, uid, "host_mac", status="revoked")
    assert ownership.compile_workspace_devices(host, ws) == frozenset()
    machine = next(row for row in ownership.read_user_machines(host, uid) if row["host_id"] == "host_mac")
    assert set(machine["credential_ids"]) == {"dev-mac-a", "dev-mac-b"}


def test_ambiguous_binding_fails_closed_without_mass_revocation(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_a", credential_ids=["dev-contested", "dev-a"])
    _write_machine_replay(host, uid, "host_b", credential_ids=["dev-contested"])
    ownership.upsert_user_device(host, uid, "dev-contested")
    ownership.upsert_user_device(host, uid, "dev-a")
    host.update_user(uid, sync_policy="synced", sync_hosts=["dev-contested", "dev-a"])

    result = ownership.reconcile_user_sync_hosts(host, force=True)
    projection = ownership.project_user_fleet(host, uid)

    assert result["hosts"] == ["dev-a"]
    assert projection["blocked"]["dev-contested"] == "ambiguous-machine-binding"
    machine_a = next(row for row in ownership.read_user_machines(host, uid) if row["host_id"] == "host_a")
    machine_b = next(row for row in ownership.read_user_machines(host, uid) if row["host_id"] == "host_b")
    assert machine_a["status"] == machine_b["status"] == "active"
    assert "dev-contested" in machine_a["credential_ids"]
    assert "dev-contested" in machine_b["credential_ids"]


def test_multi_user_shared_workspace_exclusions_and_no_did_merge(host_env):
    host = host_env
    owner = host.ensure_owner_user()
    uid = owner.id
    guest_uid = "u_guest123456"
    host.user(guest_uid).init(sync_policy="synced", sync_hosts=["dev-guest"])
    _write_machine_replay(host, uid, "host_owner", credential_ids=["dev-owner"], pubkey="did:key:z-same")
    _write_machine_replay(host, guest_uid, "host_guest", credential_ids=["dev-guest"], pubkey="did:key:z-same")
    ownership.upsert_user_device(host, uid, "dev-owner")
    ownership.upsert_user_device(host, guest_uid, "dev-guest")
    ws = host.create("sharedws", sync_policy="shared", sync_hosts=[])
    ownership.upsert_workspace_member(ws, guest_uid, role="member", granted_by=uid)

    assert ownership.compile_workspace_devices(host, ws) == frozenset({"dev-owner", "dev-guest"})
    ownership.merge_user_device(host, uid, "dev-owner", excluded_workspaces=["sharedws"])
    assert ownership.compile_workspace_devices(host, ws) == frozenset({"dev-guest"})

    ownership.reconcile_user_sync_hosts(host, force=True)
    assert set(host.user(uid).sync_hosts) == {"dev-owner"}
    owner_rows = ownership.read_user_devices_with_machines(host, uid)
    guest_rows = ownership.read_user_devices_with_machines(host, guest_uid)
    assert {row["device_id"] for row in owner_rows} == {"dev-owner"}
    assert {row["device_id"] for row in guest_rows} == {"dev-guest"}


def test_unique_machine_binding_is_offline_channel_evidence(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_remote", credential_ids=["dev-remote-offline"])
    host.update_user(uid, sync_policy="synced", sync_hosts=["dev-remote-offline"])

    result = ownership.reconcile_user_sync_hosts(host, force=True)
    projection = ownership.project_user_fleet(host, uid)

    assert result["hosts"] == ["dev-remote-offline"]
    row = projection["channel_credentials"][0]
    assert row["device_id"] == "dev-remote-offline"
    assert row["eligible"] is True
    assert row["channel_evidence"] == "machine-binding"


def test_multi_binding_old_replay_without_confirmation_stays_historical(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_old", credential_ids=["old-alias-a", "old-alias-b"])
    host.update_user(uid, sync_policy="synced", sync_hosts=["old-alias-a", "old-alias-b"])

    result = ownership.reconcile_user_sync_hosts(host, force=True)
    projection = ownership.project_user_fleet(host, uid)

    assert result["hosts"] == []
    assert projection["channel_credentials"] == []
    assert projection["blocked"]["old-alias-a"] == "alias-only-binding"
    assert projection["blocked"]["old-alias-b"] == "alias-only-binding"
    assert {row["device_id"] for row in projection["historical_credentials"]} == {"old-alias-a", "old-alias-b"}
    machine = next(row for row in ownership.read_user_machines(host, uid) if row["host_id"] == "host_old")
    assert machine["status"] == "active"
    assert set(machine["credential_ids"]) == {"old-alias-a", "old-alias-b"}


def test_cross_user_credential_reclaim_conflicts_closed_not_merged(host_env):
    host = host_env
    owner = host.ensure_owner_user()
    uid = owner.id
    guest_uid = "u_guest123456"
    host.user(guest_uid).init(sync_policy="synced", sync_hosts=[])
    ownership.upsert_user_device(host, uid, "dev-contested-owner")
    _write_machine_replay(host, uid, "host_owner", credential_ids=["dev-contested-owner"], pubkey="did:key:z-owner")
    _write_machine_replay(host, guest_uid, "host_guest_claim", credential_ids=["dev-contested-owner"], pubkey="did:key:z-guest")
    ws = host.create("conflictws", sync_policy="shared", sync_hosts=[])
    ownership.upsert_workspace_member(ws, guest_uid, role="member", granted_by=uid)

    assert "dev-contested-owner" not in ownership.compile_workspace_devices(host, ws)
    owner_machine = next(row for row in ownership.read_user_machines(host, uid) if row["host_id"] == "host_owner")
    guest_machine = next(row for row in ownership.read_user_machines(host, guest_uid) if row["host_id"] == "host_guest_claim")
    assert owner_machine["display_name"] != guest_machine["display_name"]
    assert owner_machine["credential_ids"] == ["dev-contested-owner"]
    assert guest_machine["credential_ids"] == ["dev-contested-owner"]


def test_explicit_revocation_wins_over_single_machine_replay(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_revoked", credential_ids=["dev-revoked-single"])
    ownership.upsert_user_device(host, uid, "dev-revoked-single", status="revoked")

    projection = ownership.project_user_fleet(host, uid)

    assert projection["blocked"]["dev-revoked-single"] == "revoked"
    row = next(row for row in projection["channel_credentials"] if row["device_id"] == "dev-revoked-single")
    assert row["eligible"] is False
    assert row["status"] == "revoked"


def test_explicit_negative_evidence_wins_over_ambiguous_old_replay(host_env):
    from agents_relay.devices import mint_device

    host = host_env
    uid = host.ensure_owner_user().id
    own = str(host.host_id())
    _write_machine_replay(host, uid, "host_a", credential_ids=["dev-loop-ambiguous"])
    _write_machine_replay(host, uid, "host_b", credential_ids=["dev-loop-ambiguous"])
    mint_device("dev-loop-ambiguous", label="klanker-desktop-loop", host_id=own, role="host", local_ipc=True)
    _write_machine_replay(host, uid, "host_c", credential_ids=["dev-revoked-ambiguous"])
    _write_machine_replay(host, uid, "host_d", credential_ids=["dev-revoked-ambiguous"])
    ownership.upsert_user_device(host, uid, "dev-revoked-ambiguous", status="revoked")

    projection = ownership.project_user_fleet(host, uid)

    assert projection["blocked"]["dev-loop-ambiguous"] == "local-ipc"
    assert projection["blocked"]["dev-revoked-ambiguous"] == "revoked"


def test_revoked_aliases_do_not_machine_certify_the_survivor(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_mac", credential_ids=["old-a", "old-b", "dev-current"])
    ownership.upsert_user_device(host, uid, "old-a", status="revoked")
    ownership.upsert_user_device(host, uid, "old-b", status="revoked")
    host.update_user(uid, sync_policy="synced", sync_hosts=["old-a", "old-b", "dev-current"])

    result = ownership.reconcile_user_sync_hosts(host, force=True)
    projection = ownership.project_user_fleet(host, uid)

    assert result["hosts"] == []
    assert projection["blocked"]["dev-current"] == "alias-only-binding"
    assert "dev-current" not in {row["device_id"] for row in projection["channel_credentials"]}
    assert "dev-current" in {row["device_id"] for row in projection["historical_credentials"]}
    assert projection["blocked"]["old-a"] == "revoked"
    assert projection["blocked"]["old-b"] == "revoked"

    # Survivor-count is not authority, but an explicit replicated credential
    # row still is.  That is the genuine legacy/offline compatibility path.
    ownership.upsert_user_device(host, uid, "dev-current", label="current")
    proven = ownership.project_user_fleet(host, uid)
    row = next(row for row in proven["channel_credentials"] if row["device_id"] == "dev-current")
    assert row["eligible"] is True
    assert row["channel_evidence"] == "replicated-credential"

    from klanker.fleet import compile_fleet_projection

    pruned = compile_fleet_projection(
        uid,
        [{
            "host_id": "host_pruned_history",
            "credential_ids": ["dev-survivor"],
            "revoked_credential_ids": ["old-pruned-alias"],
            "status": "active",
        }],
        [],
        own_host_id="host_other",
    )
    assert pruned["blocked"]["dev-survivor"] == "alias-only-binding"


def test_inactive_machine_and_credential_statuses_never_become_active(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_inactive", credential_ids=["dev-inactive-machine"], status="inactive")
    _write_machine_replay(host, uid, "host_control", credential_ids=["dev-inactive-control"])
    _write_device_replay(host, uid, "dev-inactive-control", status="inactive")
    _write_machine_replay(host, uid, "host_revoked_ts", credential_ids=["dev-revoked-ts"])
    ownership.merge_user_machine(host, uid, "host_revoked_ts", revoked_at="2024-01-01T00:00:00Z")
    ownership.upsert_user_device(host, uid, "dev-control-revoked-ts")
    ownership.merge_user_device(host, uid, "dev-control-revoked-ts", revoked_at="2024-01-01T00:00:00Z")
    _write_machine_replay(host, uid, "host_dismissed_ts", credential_ids=[])
    ownership.merge_user_machine(host, uid, "host_dismissed_ts", dismissed_at="2024-01-01T00:00:00Z")

    projection = ownership.project_user_fleet(host, uid)

    assert projection["blocked"]["dev-inactive-machine"] == "inactive-machine"
    assert projection["blocked"]["dev-inactive-control"] == "inactive-credential"
    assert projection["blocked"]["dev-revoked-ts"] == "revoked"
    assert projection["blocked"]["dev-control-revoked-ts"] == "revoked"
    eligible = {row["device_id"] for row in projection["channel_credentials"] if row.get("eligible")}
    assert "dev-inactive-machine" not in eligible
    assert "dev-inactive-control" not in eligible
    assert "dev-revoked-ts" not in eligible
    assert "dev-control-revoked-ts" not in eligible
    target_ids = {row["host_id"] for row in projection["execution_targets"]}
    assert "host_inactive" not in target_ids
    assert "host_revoked_ts" not in target_ids
    assert "host_dismissed_ts" not in target_ids
    machines = {row["host_id"]: row for row in projection["machines"]}
    assert machines["host_revoked_ts"]["status"] == "revoked"
    assert machines["host_dismissed_ts"]["dismissed"] is True


def test_reset_alias_requires_current_self_server_shape(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    own = str(host.host_id())
    _write_machine_replay(host, uid, own, credential_ids=[], role="host", host_kind="desktop")
    _write_machine_replay(host, uid, "host_hub_reset", credential_ids=[], role="hub", host_kind="server")

    rows = {row["host_id"]: row for row in ownership.list_user_machines(host, uid)}
    projection = ownership.project_user_fleet(host, uid)
    projected = {row["host_id"]: row for row in projection["machines"]}

    assert not rows[own].get("host_id_aliases")
    assert not projected[own].get("host_id_aliases")
    assert not projected["host_hub_reset"].get("execution_alias_of")


def test_reset_alias_scan_does_not_trust_derived_is_server_over_host_kind():
    from klanker.fleet import compile_fleet_projection

    rows = [
        {
            "host_id": "host_own", "role": "hub", "host_kind": "desktop",
            "is_server": True, "pubkey": "did:key:z-shape", "credential_ids": [],
            "status": "active",
        },
        {
            "host_id": "host_reset", "role": "hub", "host_kind": "server",
            "pubkey": "did:key:z-shape", "credential_ids": [], "status": "active",
        },
    ]
    projection = compile_fleet_projection("u_owner", rows, [], own_host_id="host_own")
    by_id = {row["host_id"]: row for row in projection["machines"]}
    assert not by_id["host_own"].get("host_id_aliases")
    assert not by_id["host_reset"].get("execution_alias_of")


def test_reset_alias_scan_rejects_revoked_dismissed_and_untrusted_self():
    from klanker.fleet import compile_fleet_projection

    own = "host_own"
    did = "did:key:z-resettable"

    def machine(host_id, **overrides):
        row = {
            "host_id": host_id,
            "display_name": host_id,
            "role": "hub",
            "host_kind": "server",
            "is_server": True,
            "pubkey": did,
            "credential_ids": [],
            "status": "active",
            "dismissed": False,
        }
        row.update(overrides)
        return row

    positive = compile_fleet_projection(
        "u_owner", [machine(own), machine("host_reset")], [], own_host_id=own)
    assert positive["machines"][1].get("execution_alias_of") or positive["machines"][0].get("host_id_aliases")

    for self_patch, reset_patch in (
        ({"status": "revoked"}, {}),
        ({"revoked_at": "2024-01-01T00:00:00Z"}, {}),
        ({"dismissed": True}, {}),
        ({"dismissed_at": "2024-01-01T00:00:00Z"}, {}),
        ({}, {"status": "revoked"}),
        ({}, {"revoked_at": "2024-01-01T00:00:00Z"}),
        ({}, {"dismissed": True}),
        ({}, {"dismissed_at": "2024-01-01T00:00:00Z"}),
    ):
        projection = compile_fleet_projection(
            "u_owner",
            [machine(own, **self_patch), machine("host_reset", **reset_patch)],
            [],
            own_host_id=own,
        )
        rows = {row["host_id"]: row for row in projection["machines"]}
        assert not rows[own].get("host_id_aliases")
        assert not rows["host_reset"].get("execution_alias_of")

    impostor = compile_fleet_projection(
        "u_owner", [machine("host_impostor", is_self=True)], [], own_host_id=own)
    assert impostor["machines"][0]["is_self"] is False


def test_reset_host_ids_are_typed_aliases_not_credential_ids(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    own = _seed_bug_shape(host, uid)

    rows = {row["host_id"]: row for row in ownership.list_user_machines(host, uid)}
    self_row = rows[own]

    assert set(self_row.get("host_id_aliases") or []) == {"host_hub_alpha", "host_hub_beta", "host_hub_gamma"}
    assert not set(self_row.get("credential_ids") or []).intersection(
        {"host_hub_alpha", "host_hub_beta", "host_hub_gamma"})
    assert all("host_hub_" not in str(cid) for cid in self_row.get("credential_ids") or [])

    from klanker import mgmt

    api_rows = {row["host_id"]: row for row in mgmt._canonical_machine_rows(host, uid, strict=True)}
    assert {"host_mac", "host_pc", own} <= set(api_rows)
    assert not set(api_rows).intersection({"host_hub_alpha", "host_hub_beta", "host_hub_gamma"})
    assert api_rows["host_mac"]["device_id"] == "dev-mac-paired"
    assert api_rows["host_mac"]["eligible_channel_ids"] == ["dev-mac-paired"]
    assert set(api_rows["host_mac"]["binding_ids"]) == {"mac-alias-a", "mac-alias-b", "dev-mac-paired"}
    assert set(api_rows[own]["host_id_aliases"]) == {"host_hub_alpha", "host_hub_beta", "host_hub_gamma"}
    assert not set(api_rows[own]["credential_ids"]).intersection({"host_hub_alpha", "host_hub_beta", "host_hub_gamma"})


def test_workspace_host_payload_aliases_are_scoped_and_never_machine_aliases(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    own = _seed_bug_shape(host, uid)
    ws = host.create(
        "pickerws",
        sync_policy="synced",
        sync_hosts=[
            "mac-alias-a", "mac-alias-b", "dev-mac-paired", "dev-pc-paired",
            own, "host_hub_alpha", "host_hub_beta", "host_hub_gamma",
        ],
        default_host="mac-alias-a",
        execution={"owner": "host_hub_alpha", "failover": "none", "lease_sec": 45},
    )
    payload = {
        "owner": "host_hub_alpha",
        "default_host": "mac-alias-a",
        "hosts": [
            {"device_id": "mac-alias-a", "host_id": "", "aliases": ["mac-alias-a"], "label": "mac-alias-a", "online": False, "status": "offline", "leases": []},
            {"device_id": "mac-alias-b", "host_id": "", "aliases": ["mac-alias-b"], "label": "mac-alias-b", "online": False, "status": "offline", "leases": []},
            {"device_id": "dev-mac-paired", "host_id": "host_mac", "aliases": ["dev-mac-paired", "host_mac"], "label": "Mac", "online": True, "status": "online", "leases": [{"session": "s1"}]},
            {"device_id": "dev-pc-paired", "host_id": "host_pc", "aliases": ["dev-pc-paired", "host_pc"], "label": "PC", "online": False, "status": "offline", "leases": []},
            {"device_id": own, "host_id": own, "aliases": [own], "label": "Hub", "self": True, "online": True, "status": "online", "leases": []},
            {"device_id": "host_hub_alpha", "host_id": "host_hub_alpha", "aliases": ["host_hub_alpha"], "label": "old hub", "online": False, "status": "offline", "leases": []},
            {"device_id": "host_hub_beta", "host_id": "host_hub_beta", "aliases": ["host_hub_beta"], "label": "old hub", "online": False, "status": "offline", "leases": []},
        ],
    }

    out = ownership.project_workspace_host_payload(host, payload, ws=ws)
    rows = {str(row.get("host_id") or ""): row for row in out["hosts"]}

    assert set(rows) == {"host_mac", "host_pc", own}
    mac = rows["host_mac"]
    assert mac["device_id"] == "dev-mac-paired"
    assert "machine_aliases" not in mac
    assert set(mac["aliases"]) == {"host_mac", "mac-alias-a", "dev-mac-paired"}
    assert "mac-alias-b" not in mac["aliases"]
    assert mac["leases"] == [{"session": "s1"}]
    hub = rows[own]
    assert set(hub["aliases"]) == {own, "host_hub_alpha"}
    assert "host_hub_beta" not in hub["aliases"]
    assert all(not str(row.get("device_id") or "").startswith("host_hub_") for row in out["hosts"])
    assert all(isinstance(row.get("aliases"), list) and all(isinstance(x, str) for x in row["aliases"]) for row in out["hosts"])


def test_atomic_workspace_admission_does_not_reopen_alias_only_legacy_rows(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _seed_bug_shape(host, uid)
    ws = host.create(
        "admissionws",
        sync_policy="synced",
        sync_hosts=["mac-alias-a", "dev-mac-paired", "host_hub_alpha"],
    )

    assert ownership.install_atomic_workspace_admission() is True
    assert ws.allows_device("dev-mac-paired") is True
    assert ws.allows_device("mac-alias-a") is False
    assert ws.allows_device("host_hub_alpha") is False


def test_workspace_host_payload_never_selects_binding_only_aliases(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_builder", credential_ids=["builder-old-credential", "builder-other-credential"])
    ws = host.create(
        "bindingpicker",
        sync_policy="synced",
        sync_hosts=[],
        execution={"owner": "builder-old-credential", "failover": "none"},
    )
    payload = {
        "workspace": ws.id,
        "owner": "builder-old-credential",
        "hosts": [{
            "device_id": "builder-old-credential",
            "host_id": "",
            "aliases": ["builder-old-credential"],
            "label": "old builder credential",
            "online": False,
            "status": "offline",
            "leases": [],
        }],
    }

    out = ownership.project_workspace_host_payload(host, payload, ws=ws)

    assert len(out["hosts"]) == 1
    row = out["hosts"][0]
    assert row["host_id"] == "host_builder"
    assert row["device_id"] == "host_builder"
    assert row["aliases"] == ["builder-old-credential", "host_builder"]


def test_workspace_host_payload_does_not_trust_self_claims(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _seed_bug_shape(host, uid)
    ws = host.create("selfspoof", sync_policy="synced", sync_hosts=[])
    ownership.merge_user_device(host, uid, "dev-mac-paired", excluded_workspaces=[ws.id])
    payload = {
        "workspace": ws.id,
        "hosts": [{
            "device_id": "mac-alias-a",
            "host_id": "",
            "aliases": ["mac-alias-a"],
            "label": "spoofed self",
            "self": True,
            "online": True,
            "status": "online",
            "leases": [],
        }],
    }

    out = ownership.project_workspace_host_payload(host, payload, ws=ws)

    assert out["hosts"] == []


def test_workspace_host_payload_drops_ambiguous_owner_credential_rows(host_env):
    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_a", credential_ids=["dev-contested"])
    _write_machine_replay(host, uid, "host_b", credential_ids=["dev-contested"])
    ws = host.create("ambiguouspicker", sync_policy="synced", sync_hosts=["dev-contested"])
    payload = {"workspace": "ambiguouspicker", "hosts": [
        {"device_id": "dev-contested", "host_id": "", "aliases": ["dev-contested"], "label": "contested", "online": False, "leases": []},
    ]}

    out = ownership.project_workspace_host_payload(host, payload, ws=ws)

    assert out["hosts"] == []
    assert ownership.project_user_fleet(host, uid)["blocked"]["dev-contested"] == "ambiguous-machine-binding"


def test_legacy_machine_aliases_wire_field_is_never_copied(host_env):
    host = host_env
    host.ensure_owner_user()
    payload = {"hosts": [
        {"device_id": "guest-dev", "host_id": "", "machine_aliases": ["guest-dev", "secret-sibling"], "label": "guest"},
    ]}

    out = ownership.project_workspace_host_payload(host, payload)

    assert out["hosts"][0]["aliases"] == ["guest-dev"]
    assert "machine_aliases" not in out["hosts"][0]
    assert "secret-sibling" not in out["hosts"][0]["aliases"]


def test_importing_ownership_does_not_patch_relay_host_payload():
    import agents_relay.http_adapter as adapter

    original = adapter._ws_hosts_payload
    assert not getattr(original, "_klanker_fleet_projection", False)


def test_reset_hub_rows_do_not_drive_hub_topology(host_env):
    from klanker import mgmt

    host = host_env
    uid = host.ensure_owner_user().id
    _seed_bug_shape(host, uid)

    profile = mgmt.hub_profile_payload(host)

    assert profile["has_server_hub"] is False


def test_stale_host_matching_includes_projected_aliases():
    from klanker import mgmt

    payload = {"hosts": [{
        "device_id": "old-alias",
        "host_id": "host_mac",
        "aliases": ["old-alias", "dev-current"],
        "label": "old-alias",
        "online": False,
        "status": "offline",
        "leases": [],
    }]}

    out = mgmt._mark_stale_hosts(payload, {"old-alias": False, "dev-current": True})

    assert len(out["hosts"]) == 1


def test_owner_liveness_uses_machine_projection_not_only_credentials(host_env):
    from klanker import mgmt

    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_builder", credential_ids=[])
    _write_machine_replay(host, uid, "host_retired", credential_ids=[], status="revoked")
    _write_machine_replay(host, uid, "host_revoked_ts", credential_ids=[])
    ownership.merge_user_machine(host, uid, "host_revoked_ts", revoked_at="2024-01-01T00:00:00Z")
    _write_machine_replay(host, uid, "host_dismissed_ts", credential_ids=[])
    ownership.merge_user_machine(host, uid, "host_dismissed_ts", dismissed_at="2024-01-01T00:00:00Z")

    liveness = mgmt._owner_device_liveness(host)

    assert liveness["host_builder"] is True
    assert liveness["host_retired"] is False
    assert liveness["host_revoked_ts"] is False
    assert liveness["host_dismissed_ts"] is False


def test_canonical_machine_rows_hide_timestamp_dismissed_machines(host_env):
    from klanker import mgmt

    host = host_env
    uid = host.ensure_owner_user().id
    _write_machine_replay(host, uid, "host_dismissed_ts", credential_ids=[])
    ownership.merge_user_machine(host, uid, "host_dismissed_ts", dismissed_at="2024-01-01T00:00:00Z")

    rows = mgmt._canonical_machine_rows(host, uid, strict=True)

    assert "host_dismissed_ts" not in {row["host_id"] for row in rows}


def test_host_label_ord_marker_uses_update_host_config_without_dropping_keys(host_env):
    host = host_env
    host.dir.mkdir(parents=True, exist_ok=True)
    host.agents_json.write_text(json.dumps({"host_id": "host_test", "unrelated": 7}), encoding="utf-8")

    ownership._mark_host_label_ord(host, "2027-01-01T00:00:00Z/0001")

    data = json.loads(host.agents_json.read_text(encoding="utf-8"))
    assert data["unrelated"] == 7
    assert data["host_label_sync_ord"] == "2027-01-01T00:00:00Z/0001"
