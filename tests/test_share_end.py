"""One-time end of legacy multi-person workspace sharing."""

import json

from agents_workspace import Host
from agents_workspace.members import add_member, read_members_strict


def _fleet_host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_relay.devices import mint_device

    from klanker import ownership

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    owner = host.ensure_owner_user()
    ownership.upsert_user_machine(
        host, owner.id, "host_pc", credential_ids=["pc"], status="active")
    mint_device("pc", role="host", host_id="host_pc")
    return host, owner


def test_shared_workspace_with_foreign_member_ends_once(tmp_path, monkeypatch):
    from klanker import ownership, share_end

    host, owner = _fleet_host(tmp_path, monkeypatch)
    from agents_relay.devices import mint_device

    ownership.upsert_user_machine(
        host, owner.id, "host_laptop", credential_ids=["laptop"],
        status="active")
    mint_device("laptop", role="host", host_id="host_laptop")
    host.create("w1", label="Team")
    host.update_workspace(
        "w1",
        sync_policy="shared",
        sync_hosts=["pc", "laptop", "guest"],
        execution={
            "owner": "pc",
            "failover": "none",
            "guest_mode": "container",
            "allow_guest_local": True,
        },
    )
    ws = host.workspace("w1")
    add_member(ws, "pc", role="owner")
    add_member(ws, "laptop", role="member")
    add_member(ws, "guest", role="member")
    ownership.upsert_workspace_member(ws, owner.id, role="owner", status="active")
    ownership.upsert_workspace_member(ws, "u_foreign", role="member", status="active")
    memory = ws.dir / "memory" / "facts.md"
    memory.parent.mkdir(parents=True, exist_ok=True)
    memory.write_text("keep me\n", encoding="utf-8")

    revokes = []
    notifications = []
    monkeypatch.setattr(
        share_end,
        "emit_klanker_notification",
        lambda **kw: notifications.append(kw) or {"id": "n1"},
    )

    first = share_end.end_legacy_workspace_shares(
        host, send_revoke=lambda device, ws_id: revokes.append((device, ws_id)))

    assert first["ended"] == ["w1"]
    assert revokes == [("guest", "w1")]
    ws = host.workspace("w1")
    assert ws.sync_policy == "synced"
    assert set(ws.sync_hosts) == {"pc", "laptop"}
    assert "guest" not in set(ws.sync_hosts)
    assert not ws.is_shared()
    assert "guest_mode" not in ws.execution
    assert "allow_guest_local" not in ws.execution
    assert memory.read_text(encoding="utf-8") == "keep me\n"
    rows = {row["uid"]: row for row in ownership.read_workspace_members(ws)}
    assert rows["u_foreign"]["status"] == "revoked"
    assert rows[owner.id]["status"] == "active"
    assert read_members_strict(ws) == []
    assert ownership.compile_workspace_devices(host, ws) == {"pc", "laptop"}
    assert notifications == [{
        "type": "sharing-ended",
        "title": "Sharing Team has ended. Both sides keep their copy. "
                 "You can share it again with a person's user id.",
        "body": "",
        "workspace": "w1",
        "scope": "user",
        "source": "share-end",
        "ref_id": "w1",
        "dedupe_key": "share-end:w1",
    }]

    second = share_end.end_legacy_workspace_shares(
        host, send_revoke=lambda device, ws_id: revokes.append((device, ws_id)))
    assert second["ended"] == []
    assert revokes == [("guest", "w1")]
    assert len(notifications) == 1
    assert memory.read_text(encoding="utf-8") == "keep me\n"
    assert host.workspace("w1").sync_policy == "synced"


def test_shared_workspace_without_another_own_device_becomes_local(tmp_path, monkeypatch):
    from klanker import ownership, share_end

    host, owner = _fleet_host(tmp_path, monkeypatch)
    ownership.merge_user_device(host, owner.id, "pc", status="revoked")
    host.create("solo", label="Solo")
    host.update_workspace(
        "solo", sync_policy="shared", sync_hosts=["guest"],
        execution={"owner": "guest", "failover": "none"})
    ownership.upsert_workspace_member(
        host.workspace("solo"), "u_foreign", role="member", status="active")
    monkeypatch.setattr(share_end, "emit_klanker_notification", lambda **kw: {"id": "n"})

    revokes = []
    result = share_end.end_legacy_workspace_shares(
        host, send_revoke=lambda device, ws_id: revokes.append((device, ws_id)))

    assert result["ended"] == ["solo"]
    assert revokes == [("guest", "solo")]
    ws = host.workspace("solo")
    assert ws.sync_policy == "local"
    assert list(ws.sync_hosts) == []
    assert not ws.is_shared()
    row = ownership.read_workspace_members(ws)[0]
    assert row["uid"] == "u_foreign"
    assert row["status"] == "revoked"
