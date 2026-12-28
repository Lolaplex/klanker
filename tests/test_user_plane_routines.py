"""Personal routine ownership, execution-room, and run-history contracts."""

from pathlib import Path

from agents_workspace import Host


def test_personal_routine_executes_in_home_but_claims_user_manifest(tmp_path):
    from klanker.routine import add_routine, job_path, perform_routine

    host = Host.from_env()
    home = host.create("home")
    host.set_home_workspace(home.id)
    job = add_routine(
        name="personal-check",
        prompt="check privately",
        user="web",
        cron="* * * * *",
        scope="user",
    )
    seen = {}

    def fake_turn(j):
        seen["job"] = dict(j)
        return 0, "NO_UPDATE"

    result = perform_routine(dict(job), force=True, turn=fake_turn)
    assert result["status"] == "no_update"
    assert seen["job"]["uid"] == host.ensure_owner_user().id
    assert "--scope user" in job["verb"]

    user_path = job_path("personal-check", scope="user")
    assert user_path.is_file()
    assert str(user_path).startswith(str(Path(host.ensure_owner_user().dir) / "schedules"))
    assert not (Path(home.schedules) / "personal-check.json").exists()

    from agents_store.db import connect
    from klanker.routine import list_schedule_runs

    conn = connect(host.ensure_owner_user().store_db)
    try:
        runs = list_schedule_runs(conn, name="personal-check", limit=5)
    finally:
        conn.close()
    assert runs
    assert runs[0]["status"] == "no_update"
    assert runs[0]["one_shot"] == "false"


def test_personal_routine_rejects_workspace_binding(tmp_path):
    from klanker.routine import add_routine

    ws = Host.from_env().create("bound")
    try:
        add_routine(name="bad", prompt="x", cron="* * * * *", scope="user", ws=ws)
    except ValueError as exc:
        assert "do not take a workspace" in str(exc)
    else:  # pragma: no cover - explicit failure oracle
        raise AssertionError("workspace-bound personal routine was accepted")


def test_synced_user_plane_without_proven_hosts_has_no_executor(tmp_path):
    from types import SimpleNamespace

    from klanker.routine import user_execution_owner_allows

    owner = Host.from_env().ensure_owner_user()
    synced_empty = SimpleNamespace(host=owner.host, sync_policy="synced", sync_hosts=())
    local_empty = SimpleNamespace(host=owner.host, sync_policy="local", sync_hosts=())
    assert user_execution_owner_allows(synced_empty) is False
    assert user_execution_owner_allows(local_empty) is True


def test_personal_schedules_follow_the_device_of_the_home_workspace(tmp_path):
    from types import SimpleNamespace

    from klanker.routine import user_execution_owner_allows

    host = Host.from_env()
    me = host.host_id()
    home = host.create("home")
    host.set_home_workspace(home.id)
    # "0-gone" sorts first and belongs to a device that no longer exists.
    user = SimpleNamespace(host=host, sync_policy="synced", sync_hosts=("0-gone", me))
    assert user_execution_owner_allows(user) is False
    host.update_workspace(home.id, execution={"owner": me})
    assert user_execution_owner_allows(user) is True
    host.update_workspace(home.id, execution={"owner": "other-device"})
    assert user_execution_owner_allows(user) is False



def test_personal_routine_notification_is_user_wide_not_home_scoped(tmp_path, monkeypatch):
    from klanker.routine import add_routine, perform_routine

    host = Host.from_env()
    home = host.create("home")
    host.set_home_workspace(home.id)
    job = add_routine(
        name="morning-briefing",
        prompt="brief me",
        user="web",
        cron="* * * * *",
        scope="user",
    )
    sent = []
    monkeypatch.setattr(
        "klanker.notifsync.emit_klanker_notification",
        lambda **kwargs: sent.append(kwargs) or {},
    )

    result = perform_routine(dict(job), force=True, turn=lambda _j: (0, "briefing body"))
    assert result["status"] == "local"
    assert sent
    assert sent[0]["scope"] == "user"
    assert sent[0]["workspace"] == ""

def test_personal_one_shot_projection_consumption_is_hash_pinned_not_cache_delete(tmp_path, monkeypatch):
    import hashlib
    import json

    from klanker.routine import add_routine, perform_routine

    host = Host.from_env()
    home = host.create("home")
    host.set_home_workspace(home.id)
    job = add_routine(
        name="personal-once",
        prompt="run once privately",
        user="web",
        at="2030-01-01T00:00:00Z",
        scope="user",
    )
    user = host.ensure_owner_user()
    schedules = Path(user.dir) / "schedules"
    projection = schedules / "projection" / "personal-once.json"
    projection.parent.mkdir(parents=True, exist_ok=True)
    projection.write_text(json.dumps(job, indent=2, sort_keys=True), encoding="utf-8")
    projected = dict(job)
    projected["_file"] = str(projection)
    calls = []
    monkeypatch.setattr(
        "klanker.routine._tombstone_projected_one_shot",
        lambda rel, expected_sha256, workspace: calls.append((rel, expected_sha256, workspace)),
    )

    result = perform_routine(projected, force=True, turn=lambda _job: (0, "NO_UPDATE"))

    assert result["status"] == "no_update"
    assert projection.is_file(), "generated cache was deleted before the replicated tombstone"
    assert calls
    rel, expected_sha256, schedule_owner = calls[0]
    assert rel == "personal-once.json"
    assert expected_sha256 == hashlib.sha256(projection.read_bytes()).hexdigest()
    assert Path(schedule_owner.dir) == Path(user.dir)


def test_personal_projection_loads_and_pause_adopts_canonical_source(tmp_path):
    import hashlib
    import json
    import time

    from klanker.routine import load_routine, pause_routine

    user = Host.from_env().ensure_owner_user()
    root = Path(user.dir) / "schedules"
    projection = root / "projection"
    projection.mkdir(parents=True, exist_ok=True)
    job = {
        "name": "replicated-personal",
        "kind": "routine",
        "prompt": "pause me from any owner device",
        "user": "web",
        "cron": "* * * * *",
        "scope": "user",
        "paused": False,
    }
    raw = (json.dumps(job, indent=2) + chr(10)).encode("utf-8")
    (projection / "replicated-personal.json").write_bytes(raw)
    now_ms = int(time.time() * 1000)
    (projection / "index.json").write_text(json.dumps({
        "version": 1,
        "files": {
            "replicated-personal.json": {
                "ord": f"{now_ms}.000000000000000001",
                "ms": now_ms,
                "deleted": False,
                "host": "peer-a",
                "sha256": hashlib.sha256(raw).hexdigest(),
                "size": len(raw),
                "mtime_ms": now_ms,
                "encoding": "utf-8",
            }
        },
    }), encoding="utf-8")

    loaded = load_routine("replicated-personal", scope="user")
    assert Path(loaded["_file"]) == projection / "replicated-personal.json"
    assert loaded["_ufile_sha256"] == hashlib.sha256(raw).hexdigest()

    paused = pause_routine("replicated-personal", scope="user")
    assert paused["paused"] is True
    canonical = root / "replicated-personal.json"
    assert canonical.is_file()
    assert json.loads(canonical.read_text(encoding="utf-8"))["paused"] is True


def test_personal_routine_cli_scope_roundtrip(tmp_path, capsys):
    import json as cli_json

    from klanker.__main__ import main

    assert main([
        "routine", "add", "--name", "cli-personal", "--prompt", "private cli check",
        "--cron", "* * * * *", "--scope", "user",
    ]) == 0
    created = cli_json.loads(capsys.readouterr().out)
    assert created["scope"] == "user"
    assert "--scope user" in created["verb"]

    assert main(["routine", "list", "--scope", "user"]) == 0
    listed = cli_json.loads(capsys.readouterr().out)
    assert [row["name"] for row in listed] == ["cli-personal"]

    assert main(["routine", "pause", "cli-personal", "--scope", "user"]) == 0
    paused = cli_json.loads(capsys.readouterr().out)
    assert paused["paused"] is True

    assert main(["routine", "remove", "cli-personal", "--scope", "user"]) == 0
    assert "Removed routine" in capsys.readouterr().out


def test_non_elected_personal_replica_is_observational_noop(tmp_path, monkeypatch):
    from agents_store.db import connect
    from klanker.routine import add_routine, list_schedule_runs, perform_routine

    host = Host.from_env()
    job = add_routine(
        name="replica-noop",
        prompt="do not run here",
        user="web",
        cron="* * * * *",
        scope="user",
    )
    monkeypatch.setattr("klanker.routine.user_execution_owner_allows", lambda _user=None: False)

    def forbidden_turn(_job):
        raise AssertionError("non-elected replica executed a personal routine")

    result = perform_routine(dict(job), force=True, turn=forbidden_turn)
    assert result["status"] == "skipped"
    assert result["reason"] == "not_execution_owner"
    assert result["artifact"] == ""
    conn = connect(host.ensure_owner_user().store_db)
    try:
        assert list_schedule_runs(conn, name="replica-noop", limit=5) == []
    finally:
        conn.close()

