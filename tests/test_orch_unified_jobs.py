"""ORCH-1/ORCH-2: unified visible jobs + orchestrator turn boundary."""
import os
import json
import time

import pytest
from agents_keys.store import mint
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import delegation, mgmt, mission_router, routine, turn
from klanker.jobs import register_job, supervisor_for
from klanker.store_domains import ensure_domains


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    row = host.create("w1")
    mint("device")
    return row


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


def _mk_specialist(ws, pid="coder"):
    pdir = ws.personas / pid
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "persona.json").write_text(
        json.dumps({"id": pid, "name": pid.title(), "role": "specialist", "accepts_messages": True}),
        encoding="utf-8")


def _wait_event(kind: str, workspace="w1", timeout=5.0):
    from agents_relay import events as relay_events

    deadline = time.time() + timeout
    while time.time() < deadline:
        rows = [r for r in relay_events.replay_after(0, workspace=workspace) if r["kind"] == kind]
        if rows:
            return rows
        time.sleep(0.05)
    return []


def test_delegated_specialist_is_visible_unified_job_and_distills(ws, conn):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    _mk_specialist(ws)

    class Res:
        reply = "backend wired"
        returncode = 0

    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="wire the backend job lane",
        run_turn=lambda **kw: Res())

    rows = _wait_event("delegation.done")
    assert rows, "delegation supervision never finished"
    job_id = receipt["job_id"]
    job = supervisor_for(ws).get_run(job_id)
    assert job is not None
    assert job["mission_id"] == receipt["mission_id"]
    assert job["specialist_id"] == "coder"
    assert job["mode"] == "background"
    assert job["status"] == "done"
    assert job["title"] == "wire the backend job lane"
    assert job["turns"]

    events = [r["kind"] for r in relay_events.replay_after(0, workspace="w1")]
    assert "job.started" in events
    assert "job.progress" in events
    assert "job.done" in events

    mission = mission_store.get_mission(conn, receipt["mission_id"])
    assert any(str(m.get("evidence_ref") or "") == receipt["task_id"]
               for m in mission["milestones"])
    relay_events.reset_bus()


class H:
    def __init__(self, path, *, body=None, ctx=None):
        self.path = path
        self.relay_secret = "sec"
        self._body = body if body is not None else {}
        self._ctx = ctx or {"kind": "admin"}
        self.error = None
        self.json_body = None

    def _auth_ctx(self):
        return self._ctx

    def _read_json(self):
        return self._body

    def _write_json(self, payload, status):
        self.json_body = (status, payload)

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def test_post_v1_missions_creates_cleanly(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    h = H("/v1/missions", body={
        "workspace": "w1", "title": "Klanker backend", "goal": "orchestrate visible jobs",
        "auto_managed": False,
    })
    assert mgmt._dispatch(h, "POST") is True
    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    mission = payload["mission"]
    assert mission["workspace"] == "w1"
    assert mission["meta"]["title"] == "Klanker backend"
    assert mission["meta"]["goal"] == "orchestrate visible jobs"
    assert mission["meta"]["status"] == "active"

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn)
        assert mission_store.get_mission(conn, mission["mission_id"]) is not None
    finally:
        conn.close()


def test_recurring_routine_fire_spawns_mission_linked_trigger_job(ws):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    job = routine.add_routine(
        name="standing-ops", prompt="check standing ops", user="u",
        cron="* * * * *", ws=ws, specialist_id="coder")
    out = routine.perform_routine(
        job, force=True, turn=lambda _job: (0, "ops healthy"),
        deliver=lambda _user, _text: None, workspace=ws)

    assert out["status"] == "delivered"
    assert out["job_id"].startswith("routine-standing-ops-")
    assert out["trigger_id"] == "routine:standing-ops"
    assert out["mission_id"]
    row = supervisor_for(ws).get_run(out["job_id"])
    assert row is not None
    assert row["mission_id"] == out["mission_id"]
    assert row["specialist_id"] == "coder"
    assert row["trigger_id"] == "routine:standing-ops"
    assert row["status"] == "done"

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn)
        mission = mission_store.get_mission(conn, out["mission_id"])
        assert any(l["kind"] == "task" and l["ref"] == out["job_id"] for l in mission["links"])
        assert "coder" in mission["participants"]
        assert mission["meta"]["status"] == "active"
    finally:
        conn.close()
    kinds = [r["kind"] for r in relay_events.replay_after(0, workspace="w1")]
    assert "job.started" in kinds
    assert "job.done" in kinds
    relay_events.reset_bus()


def test_turn_orchestrator_mode_interactive_inline_and_background(ws, monkeypatch):
    monkeypatch.delenv("AGENTS_ORCHESTRATOR_MODE", raising=False)
    monkeypatch.delenv("KLANKER_ORCHESTRATOR_INLINE", raising=False)
    monkeypatch.delenv("KLANKER_RUN_MODE", raising=False)
    monkeypatch.delenv("KLANKER_SPECIALIST_ID", raising=False)
    args = ["--message", "hi", "--session", "ses_main"]

    assert turn.apply_orchestrator_mode(ws, args) == "lead"
    assert turn.is_dispatched_specialist_turn(ws, args) is False

    monkeypatch.setenv("KLANKER_ORCHESTRATOR_INLINE", "1")
    assert turn.apply_orchestrator_mode(ws, args) == "0"

    monkeypatch.delenv("KLANKER_ORCHESTRATOR_INLINE", raising=False)
    register_job(ws, "job_spec", mission_id="mis", specialist_id="coder",
                 title="specialist job", session_id="job_spec", mode="background")
    spec_args = ["--message", "work", "--session", "job_spec", "--persona", "coder"]
    assert turn.is_dispatched_specialist_turn(ws, spec_args) is True
    assert turn.apply_orchestrator_mode(ws, spec_args) == "0"


def test_foreign_agent_turn_is_set_up_like_a_built_in_one(ws, monkeypatch):
    for key in ("AGENTS_ORCHESTRATOR_MODE", "KLANKER_ORCHESTRATOR_INLINE", "KLANKER_RUN_MODE",
                "KLANKER_SPECIALIST_ID", "AGENTS_JOB_TASK_ID", "AGENTS_PARENT_SESSION",
                "AGENTS_JOB_CMD", "AGENTS_SPECIALIST_DISPATCH_CMD", "AGENTS_SESSION_BIND_CMD",
                "AGENTS_MODULES_DIR"):
        monkeypatch.setenv(key, "")  # restored after the test
        monkeypatch.delenv(key)
    monkeypatch.setenv("AGENTS_WORKSPACE", ws.id)

    turn.prepare(["acp-run", "--message", "hi", "--session", "ses_main"])
    assert os.environ["AGENTS_ORCHESTRATOR_MODE"] == "lead"
    assert os.environ["AGENTS_PARENT_SESSION"] == "ses_main"  # results come back into this chat
    assert "klanker.delegate_tool" in os.environ["AGENTS_SPECIALIST_DISPATCH_CMD"]

    monkeypatch.setenv("AGENTS_JOB_TASK_ID", "task-1")
    turn.prepare(["acp-run", "--message", "work", "--session", "a2a-task-1", "--persona", "coder"])
    assert os.environ["AGENTS_ORCHESTRATOR_MODE"] == "worker"


def test_turn_completion_routes_only_after_throwaway_threshold(ws, conn, monkeypatch):
    monkeypatch.delenv("KLANKER_RUN_MODE", raising=False)
    monkeypatch.delenv("KLANKER_SPECIALIST_ID", raising=False)
    mission_router.reset_turn_chains()
    args = ["--message", "what time is it?", "--session", "ses_chat"]

    first = turn.route_completed_turn(ws, args, 0)
    second = turn.route_completed_turn(ws, args, 0)
    assert first["mission_id"] is None
    assert second["mission_id"] is None
    assert mission_store.list_missions(conn) == []

    third = turn.route_completed_turn(ws, args, 0)
    assert third["mission_id"]
    mission = mission_store.get_mission(conn, third["mission_id"])
    assert mission is not None
    assert any(l["kind"] == "thread" and l["ref"] == "ses_chat" for l in mission["links"])
    mission_router.reset_turn_chains()
