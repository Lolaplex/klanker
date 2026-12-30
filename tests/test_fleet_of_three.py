"""A third computer of one person must not lose that person's workspaces."""
from __future__ import annotations

import pytest
from agents_workspace import Host


@pytest.fixture()
def third(tmp_path, monkeypatch):
    """The computer that holds a workspace of another computer, not paired to it."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    uid = host.ensure_owner_user().id
    host.create("w1", label="Plans")
    host.update_workspace("w1", sync_policy="synced", execution={"owner": "dev_first", "failover": "none"})
    return host, uid


def _role(host, uid):
    from klanker.ownership import read_user_workspaces

    return next((r["role"] for r in read_user_workspaces(host, uid) if r["workspace_id"] == "w1"), "")


def test_unknown_owner_device_does_not_replace_the_ownership(third):
    from klanker import ownership

    host, uid = third
    ownership.upsert_user_workspace(host, uid, "w1", role="owner", label="Plans")

    ownership.enroll_local_workspaces(host)

    assert _role(host, uid) == "owner"


def test_own_device_known_from_the_directory_proves_ownership_and_heals(third):
    from klanker import ownership

    host, uid = third
    ownership.upsert_user_workspace(host, uid, "w1", role="member", label="Plans")
    for name in ("first", "third"):
        ownership.upsert_user_machine(
            host, uid, f"host_{name}", credential_ids=[f"dev_{name}"], status="active")

    ownership.enroll_local_workspaces(host)

    assert _role(host, uid) == "owner"
    assert {"dev_first", "dev_third"} <= ownership.compile_workspace_devices(host, host.workspace("w1"))


@pytest.mark.parametrize("status", ["", "revoked"])
def test_device_of_somebody_else_or_a_revoked_one_proves_nothing(third, status):
    from klanker import ownership

    host, uid = third
    ownership.upsert_user_workspace(host, uid, "w1", role="member", label="Plans")
    if status:
        ownership.upsert_user_machine(
            host, uid, "host_first", credential_ids=["dev_first"], status=status)

    ownership.enroll_local_workspaces(host)

    assert _role(host, uid) == "member"
    assert ownership.compile_workspace_devices(host, host.workspace("w1")) == frozenset()
