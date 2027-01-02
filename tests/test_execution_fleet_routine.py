"""Fleet-aware schedule ownership regressions over real isolated stores."""
from __future__ import annotations

import json
import os

import pytest
from agents_workspace import Host

from klanker import ownership
from klanker.routine import (
    execution_owner_allows,
    perform_routine,
    user_execution_owner_allows,
)

SELF_DID = "did:key:zRoutineFleetSelf"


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


def _write_owner_link(host, device_id: str) -> None:
    path = host.clients / "hubs.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"hubs": {
        "hub-a": {
            "device_id": device_id,
            "owner_link": True,
            "hub_url": "https://hub.invalid",
        },
    }}), encoding="utf-8")


def _self_machine(host, uid: str, old: str, current: str) -> str:
    own = str(host.host_id())
    ownership.upsert_user_machine(
        host, uid, own,
        display_name="Routine Self",
        role="hub",
        host_kind="server",
        os="linux",
        pubkey=SELF_DID,
        credential_ids=[old, current],
        status="active",
    )
    _write_owner_link(host, current)
    return own


def _job() -> dict:
    return {"name": "fleet-routine", "cron": "* * * * *", "prompt": "check"}


def test_historical_owner_credential_executes_on_proven_same_machine(host_env):
    host = host_env
    user = host.ensure_owner_user()
    own = _self_machine(host, user.id, "dev_self_old", "dev_self_current")
    ws = host.create(
        "fleet-routines",
        sync_policy="synced",
        sync_hosts=["dev_self_current"],
        execution={"owner": "dev_self_old", "failover": "none"},
    )

    assert own
    assert execution_owner_allows(ws) is True
    fired = []
    result = perform_routine(
        _job(), force=True,
        turn=lambda _job: fired.append(True) or (0, "NO_UPDATE"),
        workspace=ws,
    )
    assert result["status"] == "no_update"
    assert fired == [True]


def test_revoked_owner_spelling_never_falls_back_to_local_execution(host_env):
    host = host_env
    user = host.ensure_owner_user()
    _self_machine(host, user.id, "dev_self_revoked", "dev_self_current")
    ownership.upsert_user_device(
        host, user.id, "dev_self_revoked", label="revoked spelling", status="revoked")
    ws = host.create(
        "fleet-routines",
        sync_policy="synced",
        sync_hosts=["dev_self_current"],
        execution={"owner": "dev_self_revoked", "failover": "none"},
    )

    assert execution_owner_allows(ws) is False
    with pytest.raises(PermissionError, match="execution is bound"):
        perform_routine(
            _job(), force=True,
            turn=lambda _job: (_ for _ in ()).throw(AssertionError("revoked owner executed")),
            workspace=ws,
        )


def test_ambiguous_owner_spelling_never_falls_back_to_local_execution(host_env):
    host = host_env
    user = host.ensure_owner_user()
    _self_machine(host, user.id, "dev_self_old", "dev_self_current")
    ownership.upsert_user_machine(
        host, user.id, "host_other_machine",
        display_name="Other Machine",
        role="host",
        os="linux",
        pubkey="did:key:zRoutineOther",
        credential_ids=["dev_self_old"],
        status="active",
    )
    ws = host.create(
        "fleet-routines",
        sync_policy="synced",
        sync_hosts=["dev_self_current"],
        execution={"owner": "dev_self_old", "failover": "none"},
    )

    assert execution_owner_allows(ws) is False


def test_reset_owner_alias_uses_workspace_scoped_owner_proof(host_env):
    host = host_env
    user = host.ensure_owner_user()
    own = str(host.host_id())
    reset = "host_reset_schedule"
    ownership.upsert_user_machine(
        host, user.id, own,
        display_name="Routine Self",
        role="hub",
        host_kind="server",
        os="linux",
        pubkey=SELF_DID,
        credential_ids=[],
        status="active",
    )
    ownership.upsert_user_machine(
        host, user.id, reset,
        display_name="Old Hub Reset",
        role="hub",
        host_kind="server",
        os="linux",
        pubkey=SELF_DID,
        credential_ids=[],
        status="active",
    )
    ws = host.create(
        "fleet-routines",
        sync_policy="synced",
        sync_hosts=[],
        execution={"owner": reset, "failover": "none"},
    )

    # DID+server shape alone is not enough (covered by dispatch routing), but
    # this workspace's explicit execution owner is the required scoped proof.
    assert execution_owner_allows(ws) is True
    result = perform_routine(
        _job(), force=True, turn=lambda _job: (0, "NO_UPDATE"), workspace=ws)
    assert result["status"] == "no_update"


def test_unprojected_stale_local_link_is_not_schedule_authority(host_env):
    host = host_env
    user = host.ensure_owner_user()
    _self_machine(host, user.id, "dev_projected_old", "dev_projected_current")
    path = host.clients / "hubs.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["hubs"]["hub-stale"] = {
        "device_id": "dev_stale_local_only",
        "owner_link": False,
        "hub_url": "https://hub.invalid",
    }
    path.write_text(json.dumps(data), encoding="utf-8")
    ws = host.create(
        "fleet-routines",
        sync_policy="synced",
        sync_hosts=["dev_projected_current"],
        execution={"owner": "dev_stale_local_only", "failover": "none"},
    )

    assert execution_owner_allows(ws) is False


def test_default_host_fallback_uses_same_fleet_resolution(host_env):
    host = host_env
    user = host.ensure_owner_user()
    _self_machine(host, user.id, "dev_default_old", "dev_default_current")
    ws = host.create(
        "fleet-routines",
        sync_policy="synced",
        sync_hosts=["dev_default_current"],
        default_host="dev_default_old",
    )

    assert str((ws.execution or {}).get("owner") or "") == ""
    assert execution_owner_allows(ws) is True

    ownership.upsert_user_device(
        host, user.id, "dev_default_old", label="revoked default", status="revoked")
    assert execution_owner_allows(ws) is False


def test_synced_user_schedule_revoked_only_spelling_has_no_executor(host_env):
    host = host_env
    user = host.ensure_owner_user()
    home = host.create("home")
    host.set_home_workspace(home.id)
    _self_machine(host, user.id, "dev_user_old", "dev_user_revoked")
    ownership.upsert_user_device(
        host, user.id, "dev_user_revoked", label="revoked current", status="revoked")
    host.update_user(
        user.id,
        sync_policy="synced",
        sync_hosts=["dev_user_revoked"],
    )
    user = host.user(user.id)

    assert user_execution_owner_allows(user) is False


def test_synced_user_schedule_historical_alias_collapses_to_same_machine(host_env):
    host = host_env
    user = host.ensure_owner_user()
    home = host.create("home")
    host.set_home_workspace(home.id)
    _self_machine(host, user.id, "0_dev_user_old", "z_dev_user_current")
    host.update_user(
        user.id,
        sync_policy="synced",
        sync_hosts=["0_dev_user_old", "z_dev_user_current"],
    )
    user = host.user(user.id)

    assert user_execution_owner_allows(user) is True


def test_ownerless_synced_workspace_uses_fleet_machine_identity_not_raw_rows(host_env):
    host = host_env
    user = host.ensure_owner_user()
    _self_machine(host, user.id, "dev_ws_old", "dev_ws_current")
    ws = host.create(
        "ownerless-fleet",
        sync_policy="synced",
        sync_hosts=["dev_ws_old", "dev_ws_current"],
    )

    assert execution_owner_allows(ws) is True

    ownership.upsert_user_device(
        host, user.id, "dev_ws_old", label="revoked member", status="revoked")
    assert execution_owner_allows(ws) is False
