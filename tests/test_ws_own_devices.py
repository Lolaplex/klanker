"""Own devices never make a workspace shared; another user always does."""

import pytest
from agents_workspace import Host
from agents_workspace.members import add_member, read_members

from klanker import ownership
from klanker.wsprivacy import (announced_policy, only_own_devices,
                               settle_own_workspaces)
from klanker.wssync import reconcile_workspace_privacy, ws_grant_apply


@pytest.fixture
def fleet(tmp_path, monkeypatch):
    """A hub with its owner's PC and laptop, the laptop paired twice."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_relay.devices import mint_device

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    user = host.ensure_owner_user()
    uid = str(getattr(user, "id", user))
    hub = str(host.host_id())
    for host_id, creds in ((hub, []), ("host_pc", ["pc"]),
                           ("host_laptop", ["laptop", "laptop-old"])):
        ownership.upsert_user_machine(
            host, uid, host_id, credential_ids=creds, status="active")
    mint_device("pc", role="host")
    mint_device("laptop", role="host")
    host.create("w1")
    host.update_workspace("w1", sync_policy="synced",
                          sync_hosts=["pc", "laptop", "laptop-old", hub],
                          execution={"owner": "pc", "failover": "none"})
    return host


def _uid(host):
    return ownership.owner_uid(host, create=False)


def _mark_shared(host):
    """What the hub used to do to every synced workspace."""
    host.update_workspace("w1", sync_policy="shared")
    ws = host.workspace("w1")
    add_member(ws, "pc", role="owner")
    for device in (str(host.host_id()), "laptop-old"):
        add_member(ws, device, role="member")


def test_hub_and_replaced_pairings_are_not_guests(fleet):
    assert reconcile_workspace_privacy(fleet) == {}
    assert not fleet.workspace("w1").is_shared()


def test_wrongly_shared_workspace_is_corrected_once(fleet):
    _mark_shared(fleet)
    assert fleet.workspace("w1").is_shared()
    assert settle_own_workspaces(fleet) == ["w1"]
    ws = fleet.workspace("w1")
    assert ws.sync_policy == "synced" and not ws.is_shared()
    assert read_members(ws) == []
    assert settle_own_workspaces(fleet) == []
    assert reconcile_workspace_privacy(fleet) == {}


def test_revoked_own_device_is_still_not_another_person(fleet):
    ownership.upsert_user_machine(fleet, _uid(fleet), "host_old",
                                  credential_ids=["old"], status="revoked")
    _mark_shared(fleet)
    add_member(fleet.workspace("w1"), "old", role="member")
    assert settle_own_workspaces(fleet) == ["w1"]


def test_guest_keeps_the_workspace_shared(fleet):
    from agents_relay.devices import mint_device

    mint_device("guest", role="ws_member", allowlist=["w1"])
    ws_grant_apply("guest", "w1", "pc")
    assert settle_own_workspaces(fleet) == []
    assert fleet.workspace("w1").is_shared()


def test_accepted_invite_counts_before_the_guest_is_listed(fleet):
    from agents_relay.devices import mint_device

    _mark_shared(fleet)
    mint_device("guest", role="ws_member", allowlist=["w1"])
    assert settle_own_workspaces(fleet) == []


def test_unknown_device_keeps_the_workspace_shared(fleet):
    _mark_shared(fleet)
    ws = fleet.workspace("w1")
    fleet.update_workspace("w1", sync_hosts=[*ws.sync_hosts, "stranger"])
    assert settle_own_workspaces(fleet) == []


def test_member_with_another_user_keeps_it_shared(fleet):
    _mark_shared(fleet)
    ownership.upsert_workspace_member(
        fleet.workspace("w1"), "u_someone", role="member")
    assert settle_own_workspaces(fleet) == []


def test_workspace_joined_from_someone_else_stays_shared(fleet):
    _mark_shared(fleet)
    ownership.upsert_user_workspace(fleet, _uid(fleet), "w1", role="member")
    assert settle_own_workspaces(fleet) == []


def test_unreadable_member_list_keeps_it_shared(fleet):
    _mark_shared(fleet)
    fleet.workspace("w1").members.write_text("{broken")
    assert settle_own_workspaces(fleet) == []


def test_old_peer_cannot_mark_own_workspace_shared_again(fleet):
    ws = fleet.workspace("w1")
    hosts = list(ws.sync_hosts)
    assert announced_policy(fleet, ws, "shared", hosts) == "synced"
    assert announced_policy(fleet, ws, "shared", [*hosts, "guest"]) == "shared"
    assert only_own_devices(fleet, ws)
