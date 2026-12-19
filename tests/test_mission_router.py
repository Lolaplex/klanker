"""MISSION-2: deterministic-first mission grouping."""
import pytest
from agents_store.db import connect
from agents_store import mission_store
from agents_workspace import Host

from klanker import mission_router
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


@pytest.fixture(autouse=True)
def clean_chains():
    mission_router.reset_turn_chains()
    yield
    mission_router.reset_turn_chains()


def test_throwaway_qa_never_mints_mission(conn, ws):
    out = mission_router.route_event(conn, ws, text="what time is it?", session_id="s1")
    assert out["mission_id"] is None
    assert out["reason"] == "throwaway"
    out = mission_router.route_event(conn, ws, text="and the weather?", session_id="s1")
    assert out["mission_id"] is None
    assert mission_store.list_missions(conn) == []


def test_delegation_auto_creates_mission(conn, ws):
    out = mission_router.route_event(
        conn, ws, text="reconcile the ledger", task_ref="task-1", delegation=True)
    assert out["created"] is True
    assert out["reason"] == "delegation"
    mission = mission_store.get_mission(conn, out["mission_id"])
    assert mission is not None
    assert mission["meta"]["auto_managed"] is True
    assert any(l["ref"] == "task-1" and l["kind"] == "task" for l in mission["links"])
    # follow-up events on the same task attach to the same mission
    out2 = mission_router.route_event(conn, ws, text="more", task_ref="task-1")
    assert out2["mission_id"] == out["mission_id"]
    assert out2["created"] is False
    assert out2["reason"] == "existing-link"


def test_artifact_promotes(conn, ws):
    out = mission_router.route_event(conn, ws, text="build the report", session_id="s9", artifact=True)
    assert out["created"] is True
    assert out["reason"] == "artifact"


def test_connected_turns_promote_after_two(conn, ws):
    for i in range(2):
        out = mission_router.route_event(conn, ws, text=f"turn {i}", session_id="s3")
        assert out["mission_id"] is None
    out = mission_router.route_event(conn, ws, text="turn 3", session_id="s3")
    assert out["created"] is True
    assert out["reason"] == "connected-turns"
    # subsequent turns in the same session keep the mission
    out = mission_router.route_event(conn, ws, text="turn 4", session_id="s3")
    assert out["reason"] == "existing-link"


def test_explicit_pin_always_wins(conn, ws):
    out = mission_router.route_event(conn, ws, text="pin this", session_id="s4", pinned=True)
    assert out["created"] is True
    assert out["reason"] == "pinned"
    mission = mission_store.get_mission(conn, out["mission_id"])
    assert mission["meta"]["auto_managed"] is False
