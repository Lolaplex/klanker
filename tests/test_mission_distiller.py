"""MISSION-2: incremental distiller lifecycle."""
import time

import pytest
from agents_store.db import connect
from agents_store import mission_store
from agents_workspace import Host

from klanker import mission_distiller
from klanker.store_domains import ensure_domains


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    return host.create("w1")


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


def _mission(conn, **kw):
    return mission_store.create_mission(conn, title="m", workspace_id="w1", **kw)["mission_id"]


def test_transition_adds_milestone_and_summary(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="running", summary="half way")
    mission = mission_store.get_mission(conn, mid)
    assert any(m["evidence_ref"] == "task-1" for m in mission["milestones"])
    assert mission["summary"]["next_action"] == "task task-1 running"
    assert mission["meta"]["status"] == "active"


def test_auto_close_when_all_tasks_terminal(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_store.add_link(conn, mid, kind="task", ref="task-2")
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="first done")
    assert out["closed"] is False  # task-2 still open
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-2", status="done", summary="second done")
    assert out["closed"] is True
    mission = mission_store.get_mission(conn, mid)
    assert mission["meta"]["status"] == "done"
    assert mission["meta"]["closed_at"]


def test_topic_with_its_own_chat_stays_open_for_the_lead(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="thread", ref="ses_lead")
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="round one")
    assert out["closed"] is False
    assert mission_store.get_mission(conn, mid)["meta"]["status"] == "active"


def test_status_lock_blocks_auto_close(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_store.lock_mission(conn, mid, status_locked=True)
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="done")
    assert out["locked"] is True
    assert out["closed"] is False
    mission = mission_store.get_mission(conn, mid)
    assert mission["meta"]["status"] == "active"
    # manual close still works — locks gate automatic writes only
    mission_store.update_mission(conn, mid, status="done", automatic=False)
    assert mission_store.get_mission(conn, mid)["meta"]["status"] == "done"


def test_sweep_archives_inactive_auto_managed(conn, ws):
    now = time.time()
    stale_stamp = now - 8 * 24 * 3600
    old = mission_store.create_mission(
        conn, title="old", workspace_id="w1", auto_managed=True, now=stale_stamp)["mission_id"]
    manual = mission_store.create_mission(
        conn, title="manual", workspace_id="w1", auto_managed=False, now=stale_stamp)["mission_id"]
    fresh = _mission(conn, auto_managed=True)
    rows = mission_distiller.sweep_inactive(conn, ws, now=now)
    by_id = {r["mission_id"]: r for r in rows}
    assert by_id.get(old, {}).get("archived") is True
    # manual missions are never auto-archived
    assert manual not in by_id
    assert fresh not in by_id
    assert mission_store.get_mission(conn, old)["meta"]["status"] == "archived"


def test_sweep_counts_recent_milestone_as_activity(conn, ws):
    now = time.time()
    stale = mission_store.create_mission(
        conn, title="stale meta", workspace_id="w1", auto_managed=True,
        now=now - 8 * 24 * 3600)["mission_id"]
    mission_store.add_milestone(
        conn, stale, kind="outcome", text="recent work", ts=now - 3600)
    assert mission_distiller.sweep_inactive(conn, ws, now=now) == []
    assert mission_store.get_mission(conn, stale)["meta"]["status"] == "active"


def test_lifecycle_sweep_skips_ownerless_shared_workspace(conn, ws):
    now = time.time()
    stale = mission_store.create_mission(
        conn, title="shared stale", workspace_id="w1", auto_managed=True,
        now=now - 8 * 24 * 3600)["mission_id"]
    ws.host.update_workspace("w1", sync_policy="shared", sync_hosts=["dev-other"])
    shared = ws.host.workspace("w1")
    assert mission_distiller.sweep_workspace_lifecycle(shared) == []
    assert mission_store.get_mission(conn, stale)["meta"]["status"] == "active"


def test_periodic_sweeper_archives_overdue_workspace_mission(conn, ws):
    now = time.time()
    stale = mission_store.create_mission(
        conn, title="stale", workspace_id="w1", auto_managed=True,
        now=now - 8 * 24 * 3600)["mission_id"]
    handle = mission_distiller.start_mission_sweeper(lambda: [ws], interval_sec=0.1)
    try:
        deadline = time.time() + 3
        status = ""
        while time.time() < deadline:
            status = str(mission_store.get_mission(conn, stale)["meta"]["status"] or "")
            if status == "archived":
                break
            time.sleep(0.03)
        assert status == "archived"
    finally:
        handle.stop()


def test_distill_emits_mission_updated(conn, ws):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="running", summary="x")
    rows = relay_events.replay_after(0, workspace="w1")
    assert any(r["kind"] == "mission.updated" and r["payload"]["mission_id"] == mid for r in rows)
    relay_events.reset_bus()


def test_no_close_when_task_failed(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_store.add_link(conn, mid, kind="task", ref="task-2")
    mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="first ok")
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-2", status="failed", summary="boom")
    assert out["closed"] is False
    assert out.get("close_skipped") == "failed-tasks"
    assert mission_store.get_mission(conn, mid)["meta"]["status"] == "active"


def test_no_close_when_task_cancelled_correction(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="cancelled", summary="aborted")
    assert out["closed"] is False
    assert out.get("close_skipped") == "failed-tasks"


def test_no_close_with_open_questions(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_store.set_summary(conn, mid, open_questions=["what about the edge case?"])
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="done")
    assert out["closed"] is False
    assert out.get("close_skipped") == "open-questions"
    assert mission_store.get_mission(conn, mid)["meta"]["status"] == "active"


def test_close_after_failed_then_successful_retry(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="failed", summary="first attempt failed")
    assert out.get("close_skipped") == "failed-tasks"
    # latest terminal milestone for the task is now a successful outcome
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="retry succeeded")
    assert out["closed"] is True
    assert mission_store.get_mission(conn, mid)["meta"]["status"] == "done"


def test_in_progress_tasks_skip_close_silently(conn, ws):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_store.add_link(conn, mid, kind="task", ref="task-2")
    out = mission_distiller.distill_task_transition(
        conn, ws, mission_id=mid, task_id="task-1", status="done", summary="one done")
    assert out["closed"] is False
    assert "close_skipped" not in out  # task-2 never observed terminal: still in progress
