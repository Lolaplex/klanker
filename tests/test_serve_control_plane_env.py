"""serve control-plane env: the boot entry workspace must not stay pinned."""

from __future__ import annotations

from klanker.serve_boot import (
    control_plane_unpin_keys,
    unpin_control_plane_workspace_env,
)


def test_unpin_keys_cover_workspace_selection_and_domains_but_not_host():
    keys = control_plane_unpin_keys()
    for expected in (
        "AGENTS_WORKSPACE",
        "AGENTS_WORKSPACE_ID",
        "AGENTS_WORKDIR",
        "AGENTS_WORKDIR_LOCK",
        "AGENTS_USER",
        "AGENTS_USER_DIR",
        "AGENTS_STORE_DB",
        "AGENTS_MEMORY_DIR",   # domain env — entry-ws paths must not leak either
        "AGENTS_RELAY_DIR",
        "AGENTS_PERSONAS_DIR",
        "AGENTS_TRACES_DIR",
    ):
        assert expected in keys, expected
    for host_level in (
        "AGENTS_HOST_DIR",
        "AGENTS_USERS_FILE",
        "AGENTS_KEYS_DIR",
    ):
        assert host_level not in keys, host_level


def test_unpin_removes_pins_and_preserves_host_infra():
    env = {
        "AGENTS_HOST_DIR": "/tmp/host",
        "AGENTS_USERS_FILE": "/tmp/host/users.json",
        "AGENTS_WORKSPACE": "bootws",
        "AGENTS_WORKDIR": "/tmp/host/workspaces/bootws/work",
        "AGENTS_WORKDIR_LOCK": "1",
        "AGENTS_MEMORY_DIR": "/tmp/host/workspaces/bootws/memory",
        "AGENTS_STORE_DB": "/tmp/host/workspaces/bootws/store.db",
        "UNRELATED": "keep",
    }
    removed = unpin_control_plane_workspace_env(env)
    assert "AGENTS_WORKSPACE" in removed
    assert "AGENTS_WORKDIR" in removed
    assert "AGENTS_MEMORY_DIR" in removed
    assert env == {
        "AGENTS_HOST_DIR": "/tmp/host",
        "AGENTS_USERS_FILE": "/tmp/host/users.json",
        "UNRELATED": "keep",
    }


def test_unpin_is_noop_without_pins():
    env = {"AGENTS_HOST_DIR": "/tmp/host"}
    assert unpin_control_plane_workspace_env(env) == []
    assert env == {"AGENTS_HOST_DIR": "/tmp/host"}


def test_delete_guard_regression_env_shape():
    """After unpinning, the relay delete guard cannot fire on the boot entry ws.

    The guard in both agents-relay and agents-workspace keys off
    ``os.environ['AGENTS_WORKSPACE']``; a serve process whose env went through
    the boot replacement + unpin must not carry it, while the real home
    workspace guard (agents-workspace ``home_workspace``) is unaffected.
    """
    env = {
        "AGENTS_HOST_DIR": "/tmp/host",
        "AGENTS_WORKSPACE": "bootws",
        "AGENTS_MEMORY_DIR": "/tmp/host/workspaces/bootws/memory",
    }
    unpin_control_plane_workspace_env(env)
    assert "AGENTS_WORKSPACE" not in env
    # Workspace-less resolution inputs are gone as a set, so nothing can
    # half-resolve a hybrid of home workspace + entry-ws domain overrides.
    assert "AGENTS_MEMORY_DIR" not in env
