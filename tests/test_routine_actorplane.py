"""Routine execution-locality and memory-context provenance."""

import json


def _ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from agents_workspace.members import write_members

    host = Host.from_env()
    ws = host.create("wshared")
    host.update_workspace(
        "wshared", sync_policy="shared", sync_hosts=["dev-bob"],
        execution={"owner": host.host_id()})
    ws = host.workspace("wshared")
    uid = "u_bob000000001"
    write_members(ws, [{"id": "dev-bob", "role": "member", "user_id": uid}])
    return host, ws, uid


def _job(tmp_path, **extra):
    path = tmp_path / "routine.json"
    path.write_text(json.dumps({"name": "check"}), encoding="utf-8")
    return {"name": "check", "_file": str(path), "time": "00:00", **extra}


def test_actor_bound_routine_offline_skips_loudly_without_executing(tmp_path, monkeypatch):
    _host, ws, uid = _ws(tmp_path, monkeypatch)
    from klanker.routine import perform_routine

    calls = []
    monkeypatch.setattr("klanker.notifsync.emit_klanker_notification", lambda **kw: calls.append(kw) or {})
    job = _job(tmp_path, actor={"member_id": "dev-bob", "uid": uid})
    out = perform_routine(
        job,
        turn=lambda _job: (_ for _ in ()).throw(AssertionError("must not execute")),
        deliver=lambda *args: None,
        workspace=ws,
    )
    assert out["status"] == "skipped"
    assert out["reason"] == "actor_offline"
    assert out["memory_context"]["source"] == "none"
    assert calls


def test_ambient_routine_records_declared_none_memory_context(tmp_path, monkeypatch):
    _host, ws, _uid = _ws(tmp_path, monkeypatch)
    from klanker.routine import perform_routine

    job = _job(tmp_path)
    out = perform_routine(
        job,
        turn=lambda _job: (0, "NO_UPDATE"),
        deliver=lambda *args: None,
        workspace=ws,
        force=True,
    )
    assert out["status"] == "no_update"
    assert out["memory_context"] == {
        "uid": None,
        "plane_dir": None,
        "source": "none",
        "declared_planeless": False,
    }
    artifact = out["artifact"]
    assert artifact
    from pathlib import Path

    assert '"source":"none"' in Path(artifact).read_text(encoding="utf-8")
