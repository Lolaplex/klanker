"""User-wide workspace deletion tombstones and resurrection guards."""

from __future__ import annotations

from contextlib import contextmanager

from klanker.ownership import (
    read_user_workspaces,
    reconcile_user_wide_state,
    restore_user_workspace,
    tombstone_user_workspace,
)
from klanker.ws_lifecycle import install_workspace_lifecycle_hooks


def _host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    return host


def _create_pair(host, ws_id="wsx"):
    host.create("home")
    ws = host.create(ws_id)
    host.set_home_workspace("home")
    return ws


@contextmanager
def _lifecycle_hooks():
    from agents_workspace import Host

    original_delete = Host.delete
    original_restore = Host.restore_workspace
    original_purge = Host.purge_archived_workspace
    try:
        install_workspace_lifecycle_hooks()
        yield
    finally:
        Host.delete = original_delete
        Host.restore_workspace = original_restore
        Host.purge_archived_workspace = original_purge


def _catalog_row(host, uid: str, ws_id: str) -> dict:
    return next(row for row in read_user_workspaces(host, uid)
                if row["workspace_id"] == ws_id)


def test_archive_writes_user_tombstone_and_restore_reopens_it(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=[])

    with _lifecycle_hooks():
        archive_path = host.delete("wsx")
        row = _catalog_row(host, owner.id, "wsx")
        assert row["status"] == "archived"
        assert row["lifecycle_epoch"] > 0
        assert not host.workspace_exists("wsx")
        assert archive_path.exists()

        host.restore_workspace(archive_path.name)
        row = _catalog_row(host, owner.id, "wsx")
        assert row["status"] == "active"
        assert row["deleted_at"] == ""
        assert host.workspace_exists("wsx")


def test_hard_delete_and_purge_write_deleted_catalog_tombstones(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    _create_pair(host, "hardws")
    _create_pair(host, "purgews")
    host.update_workspace("hardws", sync_policy="synced", sync_hosts=[])
    host.update_workspace("purgews", sync_policy="synced", sync_hosts=[])

    with _lifecycle_hooks():
        host.delete("hardws", hard=True)
        row = _catalog_row(host, owner.id, "hardws")
        assert row["status"] == "deleted"
        assert row["deleted_at"]
        assert row["lifecycle_epoch"] > 0

        archive_path = host.delete("purgews")
        assert _catalog_row(host, owner.id, "purgews")["status"] == "archived"
        host.purge_archived_workspace(archive_path.name)
        row = _catalog_row(host, owner.id, "purgews")
        assert row["status"] == "deleted"
        assert row["deleted_at"]
        assert not archive_path.exists()


def test_reconcile_removes_blank_shell_and_never_resurrects_deleted_ws(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    _create_pair(host)
    host.update_workspace("wsx", sync_policy="synced", sync_hosts=[])

    with _lifecycle_hooks():
        host.delete("wsx", hard=True)
        assert _catalog_row(host, owner.id, "wsx")["status"] == "deleted"

        # Legacy/buggy state: an empty active directory with the condemned id.
        host.create("wsx", label="wsx", sync_policy="synced", sync_hosts=[])
        stats = reconcile_user_wide_state(host, node="test")
        assert "wsx" in stats["lifecycle_applied"]
        assert not host.workspace_exists("wsx")

        stats = reconcile_user_wide_state(host, node="test")
        assert "wsx" not in stats["created"]
        assert "wsx" not in stats["cataloged"]
        assert not host.workspace_exists("wsx")


def test_passive_enrollment_cannot_reactivate_tombstone_but_explicit_restore_can(
        tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    _create_pair(host)

    tombstone_user_workspace(host, owner.id, "wsx", status="deleted", epoch=100)
    from klanker.ownership import enroll_local_workspaces

    enroll_local_workspaces(host, node="test")
    row = _catalog_row(host, owner.id, "wsx")
    assert row["status"] == "deleted"
    assert row["lifecycle_epoch"] >= 100

    restore_user_workspace(host, owner.id, "wsx", node="test")
    row = _catalog_row(host, owner.id, "wsx")
    assert row["status"] == "active"
    assert row["deleted_at"] == ""
    assert row["lifecycle_epoch"] > 100


def test_stale_ws_announce_is_rejected_on_hub_for_deleted_workspace(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    owner = host.ensure_owner_user()
    tombstone_user_workspace(host, owner.id, "gone", status="deleted", node="test")

    from test_wssync import _FakeShareHub
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "gone", "label": "gone", "sync_hosts": ["dev-a"], "seq": 1,
    })

    assert not host.workspace_exists("gone")
    assert [p for p in hub.published if p[1] == "ws:announce"] == []
