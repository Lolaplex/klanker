"""Serve-boot user-split migration gating.

These tests use a relay test double that exposes the one property the
production relay has: ``main`` blocks while the background init thread runs.
They assert the migration gate decides whether sync runtimes are attached
and started; they do not test relay HTTP itself.
"""

import os
import sys
import threading
import types

import pytest

from agents_workspace import Host


class _FakeHub:
    def publish(self, *_args, **_kwargs):
        return 0

    def connected_devices(self):
        return []


class _FakeSyncRuntime:
    instances = []

    def __init__(self):
        self.excluded = set()
        self.attached_ws = None
        self.started = False
        _FakeSyncRuntime.instances.append(self)

    def exclude_workspaces(self, ids):
        self.excluded.update(str(x) for x in ids)

    def attach_hub(self, hub, ws_map, node_id):
        self.attached_ws = set(ws_map)

    def attach_client(self, *_args, **_kwargs):
        pass

    def start(self):
        self.started = True

    def stop(self):
        pass


class _FakeUserRuntime:
    instances = []

    def __init__(self):
        self.attached_users = None
        self.started = False
        _FakeUserRuntime.instances.append(self)

    def attach_hub(self, hub, user_map, node_id):
        self.attached_users = set(user_map)

    def attach_client(self, *_args, **_kwargs):
        pass

    def start(self):
        self.started = True

    def stop(self):
        pass


@pytest.fixture
def serve_boot_double(monkeypatch):
    """Install fake relay + sync runtimes. Returns observation dict.

    serve intentionally rewrites the long-lived process environment. In
    production that is the point; in this in-process test double it would
    leak resolver domain paths into every later test, so the fixture
    restores the complete environment itself (monkeypatch only tracks its
    own edits, not serve_boot's direct mutation).
    """
    env_before = dict(os.environ)
    obs = {"init_done": threading.Event(), "relay_argv": None}
    _FakeSyncRuntime.instances = []
    _FakeUserRuntime.instances = []

    relay_pkg = types.ModuleType("agents_relay")
    relay_main_mod = types.ModuleType("agents_relay.__main__")

    def relay_main(argv):
        obs["relay_argv"] = list(argv)
        assert obs["init_done"].wait(4.0), "serve background init did not finish"
        return 0

    relay_main_mod.main = relay_main
    relay_pkg.__main__ = relay_main_mod

    channel_mod = types.ModuleType("agents_relay.channel")
    channel_mod.hub = lambda: _FakeHub()
    channel_client_mod = types.ModuleType("agents_relay.channel_client")
    channel_client_mod.CLIENT_HOOKS = []
    channel_client_mod.on_client = (
        lambda fn: channel_client_mod.CLIENT_HOOKS.append(fn))
    channel_client_mod.run_hub_channels = lambda: []
    channel_client_mod._blob_fetch_provider = None
    channel_client_mod.set_blob_fetch_provider = (
        lambda fn: setattr(channel_client_mod, "_blob_fetch_provider", fn) or fn)
    http_adapter_mod = types.ModuleType("agents_relay.http_adapter")
    http_adapter_mod.blob_fetch_fn = None
    artifacts_mod = types.ModuleType("agents_relay.artifacts")
    artifacts_mod.artifact_fetch_fn = None
    artifacts_mod.set_artifact_fetch_hook = (
        lambda fn: setattr(artifacts_mod, "artifact_fetch_fn", fn) or fn)
    workspaces_mod = types.ModuleType("agents_relay.workspaces")

    relay_pkg.channel = channel_mod
    relay_pkg.channel_client = channel_client_mod
    relay_pkg.http_adapter = http_adapter_mod
    relay_pkg.artifacts = artifacts_mod
    relay_pkg.workspaces = workspaces_mod

    for name, mod in {
        "agents_relay": relay_pkg,
        "agents_relay.__main__": relay_main_mod,
        "agents_relay.channel": channel_mod,
        "agents_relay.channel_client": channel_client_mod,
        "agents_relay.http_adapter": http_adapter_mod,
        "agents_relay.artifacts": artifacts_mod,
        "agents_relay.workspaces": workspaces_mod,
    }.items():
        monkeypatch.setitem(sys.modules, name, mod)

    import klanker.serve_boot as serve_boot
    import klanker.wssync as wssync
    import klanker.usersync as usersync

    monkeypatch.setattr(serve_boot, "module_available",
                        lambda module: module == "agents_relay")
    monkeypatch.setattr(wssync, "SyncRuntime", _FakeSyncRuntime)
    monkeypatch.setattr(usersync, "UserSyncRuntime", _FakeUserRuntime)
    # serve stores the runtime it starts in the module; take the fakes back.
    monkeypatch.setattr(wssync, "_RUNTIME", None)
    monkeypatch.setattr(usersync, "_RUNTIME", None)
    monkeypatch.setattr("klanker.mgmt.install", lambda: True)
    # serve deliberately exports user-plane env for the entry workspace;
    # agents-workspace warns about those test/debug overrides when scanning
    # multiple workspaces, and pytest promotes that warning to an error in
    # the background thread. The gate under test is unrelated to warnings.
    monkeypatch.setattr(
        "agents_workspace.workspace._warn_domain_overrides",
        lambda *_args, **_kwargs: None)

    def _face_done():
        obs["init_done"].set()
        return True

    monkeypatch.setattr(
        "klanker.persona_appearance.install_persona_face", _face_done)
    obs["sync_instances"] = _FakeSyncRuntime.instances
    obs["user_instances"] = _FakeUserRuntime.instances
    try:
        yield obs
    finally:
        os.environ.clear()
        os.environ.update(env_before)


def _host(monkeypatch, tmp_path, workspaces=("default",)):
    host_dir = tmp_path / "host"
    host = Host.open(host_dir)
    for ws_id in workspaces:
        host.create(ws_id, sync_policy="synced")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.delenv("AGENTS_WORKSPACE", raising=False)
    monkeypatch.setenv("KLANKER_USER_SPLIT_LOCK_WAIT_SEC", "1.5")
    monkeypatch.setenv("RELAY_WEB_TOKEN", "test-token")
    return host


def test_lock_released_runs_migration_and_starts_sync(
        monkeypatch, tmp_path, serve_boot_double):
    host = _host(monkeypatch, tmp_path)
    host.run.mkdir(parents=True, exist_ok=True)
    lock = host.run / "user-split.lock"
    lock.write_text(f"{os.getpid()}\npytest-held\n", encoding="utf-8")

    def release():
        import time

        time.sleep(0.15)
        lock.unlink(missing_ok=True)

    threading.Thread(target=release, daemon=True).start()
    calls = []
    import klanker.usermigrate as usermigrate

    real_run = usermigrate.run_auto_user_split
    monkeypatch.setattr(
        usermigrate, "run_auto_user_split",
        lambda *a, **kw: calls.append(True) or real_run(*a, **kw))

    from klanker.serve_boot import serve_command

    assert serve_command(no_telegram=True, no_auth=True) == 0
    assert calls, "migration did not run after the bounded lock wait"
    assert serve_boot_double["sync_instances"][0].started is True
    assert serve_boot_double["user_instances"][0].started is True


def test_lock_timeout_disables_workspace_and_user_sync(
        monkeypatch, tmp_path, serve_boot_double):
    host = _host(monkeypatch, tmp_path)
    # ws.env() is a replacement env. A foreign inherited user-plane override
    # must be removed, not survive merely because serve applies that env to
    # its long-lived process.
    monkeypatch.setenv("AGENTS_USER_DIR", str(tmp_path / "foreign-user"))
    host.run.mkdir(parents=True, exist_ok=True)
    (host.run / "user-split.lock").write_text(
        f"{os.getpid()}\npytest-held\n", encoding="utf-8")
    monkeypatch.setenv("KLANKER_USER_SPLIT_LOCK_WAIT_SEC", "0.1")
    calls = []
    import klanker.usermigrate as usermigrate

    monkeypatch.setattr(
        usermigrate, "run_auto_user_split",
        lambda *a, **kw: calls.append(True) or {})

    from klanker.serve_boot import serve_command

    assert serve_command(no_telegram=True, no_auth=True) == 0
    assert "AGENTS_USER_DIR" not in os.environ
    assert not calls, "migration ran despite the bounded wait timing out"
    assert serve_boot_double["sync_instances"]
    assert serve_boot_double["sync_instances"][0].started is False
    assert not serve_boot_double["user_instances"]


def test_partial_workspace_excluded_while_others_sync(
        monkeypatch, tmp_path, serve_boot_double):
    _host(monkeypatch, tmp_path, workspaces=("good", "bad"))
    import klanker.usermigrate as usermigrate

    monkeypatch.setattr(
        usermigrate, "run_auto_user_split",
        lambda *a, **kw: {
            "good": {"status": "migrated", "files_moved": 1,
                     "entities_scrubbed": 1},
            "bad": {"status": "partial", "files_moved": 1,
                    "entities_scrubbed": 0, "scrub": "failed"},
        })

    from klanker.serve_boot import serve_command

    assert serve_command(no_telegram=True, no_auth=True) == 0
    sync_rt = serve_boot_double["sync_instances"][0]
    assert sync_rt.started is True
    assert sync_rt.excluded == {"bad"}
    assert sync_rt.attached_ws == {"good"}
    # The owner user plane is one global store; any partial split blocks it
    # wholesale for this boot rather than replicating half-migrated memory.
    assert not serve_boot_double["user_instances"]


def test_delegation_watcher_started_and_stopped_with_serve(
        monkeypatch, tmp_path, serve_boot_double):
    _host(monkeypatch, tmp_path)
    import klanker.usermigrate as usermigrate

    monkeypatch.setattr(
        usermigrate, "run_auto_user_split",
        lambda *a, **kw: {"default": {"status": "skipped-shared"}})
    calls = []
    stopped = []

    class Handle:
        def stop(self):
            stopped.append(True)

    def fake_start(workspaces, **kwargs):
        calls.append({str(key): dict(value) for key, value in dict(workspaces).items()})
        return Handle()

    monkeypatch.setattr(
        "klanker.delegation_watch.start_delegation_event_watcher", fake_start)
    mission_calls = []

    class MissionHandle:
        def stop(self):
            mission_calls.append("stopped")

    def fake_mission_start(provider, **kwargs):
        mission_calls.append("started")
        return MissionHandle()

    monkeypatch.setattr(
        "klanker.mission_distiller.start_mission_sweeper", fake_mission_start)
    mission_watch_calls = []

    class MissionWatchHandle:
        def stop(self):
            mission_watch_calls.append("stopped")

    def fake_mission_watch(provider, **kwargs):
        assert callable(provider)
        mission_watch_calls.append("started")
        return MissionWatchHandle()

    monkeypatch.setattr(
        "klanker.mission_watch.start_mission_event_watcher", fake_mission_watch)

    from klanker.serve_boot import serve_command

    assert serve_command(no_telegram=True, no_auth=True) == 0
    assert calls and "default" in calls[0]
    assert stopped == [True]
    assert mission_calls == ["started", "stopped"]
    assert mission_watch_calls == ["started", "stopped"]
    assert os.environ["AGENTS_SPECIALIST_DISPATCH_CMD"] == (
        f'"{sys.executable}" -m klanker.delegate_tool')


def test_classify_user_split_result_malformed_rows_fail_closed():
    """Only explicit migration statuses are trustworthy. A missing/unknown
    status is not a weird kind of clean; it is a contract failure and stops
    workspace sync for the boot."""
    from klanker.serve_boot import classify_user_split_result

    assert classify_user_split_result({"w1": {"status": "migrated"}}) == (False, set())
    assert classify_user_split_result({"w1": {"status": "partial"}}) == (False, {"w1"})
    assert classify_user_split_result({"w1": {"status": "skipped-shared"}}) == (False, set())
    assert classify_user_split_result({"w1": {}}) == (True, set())
    assert classify_user_split_result({"w1": {"status": "unknown"}}) == (True, set())
    # dry-run is an explicit operator plan, but it is not a completed boot
    # migration; if it ever reaches serve it must fail closed too.
    assert classify_user_split_result({"w1": {"status": "dry-run"}}) == (True, set())
    assert classify_user_split_result({"w1": "migrated"}) == (True, set())


def test_emit_user_split_event_global_uses_empty_workspace(monkeypatch):
    """The relay event bus types workspace as str. Global migration events
    must use the empty-string global channel; None would raise inside the
    bus and the best-effort wrapper would silently swallow the notification."""
    import agents_relay.events as relay_events
    import klanker.serve_boot as serve_boot

    calls = []
    monkeypatch.setattr(
        relay_events, "emit_event",
        lambda kind, payload, *, workspace="": calls.append(
            (kind, payload, workspace)))
    serve_boot.emit_user_split_event({"action": "total_failure"})
    assert calls == [("migration.user_split",
                      {"action": "total_failure"}, "")]
