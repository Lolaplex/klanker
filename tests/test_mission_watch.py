"""Serve-local mission.updated cross-process watcher."""
import time

import pytest
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker.mission_watch import (
    MissionWatchState,
    emit_current_mission_changed,
    mission_projection_signature,
    scan_mission_events,
)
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


def _mission(conn, title="mission"):
    return mission_store.create_mission(conn, title=title, workspace_id="w1")["mission_id"]


def test_initial_scan_baselines_without_backlog_flood(conn, ws):
    from agents_relay import events as relay_events

    _mission(conn, "already there")
    relay_events.reset_bus()
    assert scan_mission_events("w1", ws.dir, MissionWatchState()) == 1
    assert relay_events.replay_after(0, workspace="w1") == []


def test_watcher_bridges_detached_store_write_once(conn, ws):
    from agents_relay import events as relay_events

    mid = _mission(conn)
    state = MissionWatchState()
    assert scan_mission_events("w1", ws.dir, state) == 1
    relay_events.reset_bus()

    # A detached supervisor writes straight to the store and cannot reach
    # this process' in-memory bus.
    mission_store.add_milestone(conn, mid, kind="outcome", text="detached finished", ts=time.time())
    assert scan_mission_events("w1", ws.dir, state) == 1
    assert scan_mission_events("w1", ws.dir, state) == 1

    rows = [r for r in relay_events.replay_after(0, workspace="w1") if r["kind"] == "mission.updated"]
    assert len(rows) == 1
    assert rows[0]["payload"]["mission_id"] == mid
    assert rows[0]["payload"]["reason"] == "store-scan"
    assert rows[0]["payload"]["status"] == "active"


def test_watcher_bridges_new_mission_created_detached(conn, ws):
    from agents_relay import events as relay_events

    state = MissionWatchState()
    assert scan_mission_events("w1", ws.dir, state) == 0
    relay_events.reset_bus()
    mid = _mission(conn, "detached mission")

    assert scan_mission_events("w1", ws.dir, state) == 1
    rows = [r for r in relay_events.replay_after(0, workspace="w1") if r["kind"] == "mission.updated"]
    assert len(rows) == 1
    assert rows[0]["payload"]["mission_id"] == mid


def test_watcher_does_not_duplicate_direct_manual_emission(conn, ws):
    from agents_relay import events as relay_events

    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    state = MissionWatchState()
    assert scan_mission_events("w1", ws.dir, state) == 1
    relay_events.reset_bus()

    mission_store.add_milestone(conn, mid, kind="note", text="half way", ts=time.time())
    emit_current_mission_changed(conn, "w1", mid, reason="task-transition")
    assert scan_mission_events("w1", ws.dir, state) == 1

    rows = [r for r in relay_events.replay_after(0, workspace="w1") if r["kind"] == "mission.updated"]
    assert len(rows) == 1
    assert rows[0]["payload"]["mission_id"] == mid
    assert rows[0]["payload"]["reason"] == "task-transition"


def test_projection_signature_ignores_cardinality_row_order(conn):
    mid = _mission(conn)
    mission_store.add_link(conn, mid, kind="task", ref="task-1")
    mission_store.add_link(conn, mid, kind="artifact", ref="artifact-1")
    mission = mission_store.get_mission(conn, mid)
    reordered = dict(mission)
    reordered["links"] = list(reversed(mission["links"]))
    assert mission_projection_signature(mission) == mission_projection_signature(reordered)
