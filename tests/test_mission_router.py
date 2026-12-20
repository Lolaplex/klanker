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


def test_exact_thread_matching_uses_thread_kind(conn, ws):
    out = mission_router.route_event(conn, ws, text="deep alpha work", thread_id="s1", artifact=True)
    mission = mission_store.get_mission(conn, out["mission_id"])
    assert any(l["kind"] == "thread" and l["ref"] == "s1" for l in mission["links"])
    assert not any(l["kind"] == "task" and l["ref"] == "s1" for l in mission["links"])
    # session_id is the legacy alias of the same thread namespace
    out2 = mission_router.route_event(conn, ws, text="more", session_id="s1")
    assert out2["mission_id"] == out["mission_id"]
    assert out2["reason"] == "existing-link"


def test_exact_pr_matching_and_ref_folding(conn, ws):
    out = mission_router.route_event(conn, ws, text="fix the parser", pr_ref="klanker#311", artifact=True)
    mid = out["mission_id"]
    mission = mission_store.get_mission(conn, mid)
    assert any(l["kind"] == "pr" and l["ref"] == "klanker#311" for l in mission["links"])
    # a later event carrying the same PR plus fresh refs attaches exactly,
    # and every other exact ref folds into the same mission
    out2 = mission_router.route_event(
        conn, ws, text="zzz qq unrelated", task_ref="task-9", pr_ref="klanker#311")
    assert out2["mission_id"] == mid
    assert out2["reason"] == "existing-link"
    kinds = {(l["kind"], l["ref"]) for l in mission_store.get_mission(conn, mid)["links"]}
    assert ("task", "task-9") in kinds
    assert ("pr", "klanker#311") in kinds


def test_no_thread_task_namespace_conflation(conn, ws):
    out = mission_router.route_event(conn, ws, text="alpha zeta thread", thread_id="abc123", artifact=True)
    mid_thread = out["mission_id"]
    # a task whose id string equals the thread id must never attach there
    out2 = mission_router.route_event(
        conn, ws, text="completely different xyzzy", task_ref="abc123", delegation=True)
    assert out2["mission_id"] != mid_thread
    kinds_t = {(l["kind"], l["ref"]) for l in mission_store.get_mission(conn, mid_thread)["links"]}
    assert ("task", "abc123") not in kinds_t
    kinds_d = {(l["kind"], l["ref"]) for l in mission_store.get_mission(conn, out2["mission_id"])["links"]}
    assert ("task", "abc123") in kinds_d


def test_all_exact_refs_attached_on_create(conn, ws):
    out = mission_router.route_event(
        conn, ws, text="multi ref work", thread_id="t1", task_ref="task-1",
        repo_ref="github.com/x/y", pr_ref="x/y#5", issue_ref="x/y#7", delegation=True)
    kinds = {(l["kind"], l["ref"]) for l in mission_store.get_mission(conn, out["mission_id"])["links"]}
    assert ("thread", "t1") in kinds
    assert ("task", "task-1") in kinds
    assert ("repo", "github.com/x/y") in kinds
    assert ("pr", "x/y#5") in kinds
    assert ("issue", "x/y#7") in kinds


@pytest.mark.parametrize("kind,kwarg,ref", [
    ("thread", "thread_id", "thread-exact-1"),
    ("repo", "repo_ref", "github.com/example/repo"),
    ("pr", "pr_ref", "example/repo#12"),
    ("issue", "issue_ref", "example/repo#34"),
])
def test_exact_ref_roundtrip_and_kind_mapping(conn, ws, kind, kwarg, ref):
    first = mission_router.route_event(
        conn, ws, text=f"{kind} exact work", artifact=True, **{kwarg: ref})
    mission = mission_store.get_mission(conn, first["mission_id"])
    assert any(l["kind"] == kind and l["ref"] == ref for l in mission["links"])
    assert not any(l["kind"] != kind and l["ref"] == ref for l in mission["links"])

    second = mission_router.route_event(
        conn, ws, text="zz qq unrelated follow-up", artifact=True, **{kwarg: ref})
    assert second["mission_id"] == first["mission_id"]
    assert second["created"] is False
    assert second["reason"] == "existing-link"


def test_suggest_missions_top5_deterministic(conn, ws):
    for i in range(7):
        mission_store.create_mission(
            conn, title=f"ledger bookkeeping part {i}", goal="reconcile the ledger books",
            workspace_id="w1", auto_managed=True)
    rows = mission_router.suggest_missions(conn, "reconcile the ledger books", limit=5)
    assert len(rows) == 5  # top-5 cap over seven candidates
    scores = [r["score"] for r in rows]
    assert scores == sorted(scores, reverse=True)
    again = mission_router.suggest_missions(conn, "reconcile the ledger books", limit=5)
    assert [r["mission_id"] for r in rows] == [r["mission_id"] for r in again]  # deterministic
    # disjoint text suggests nothing
    assert mission_router.suggest_missions(conn, "xyzzy quantum pasta", limit=5) == []


def test_semantic_attach_only_above_high_threshold(conn, ws):
    existing = mission_store.create_mission(
        conn, title="ledger reconciliation project", goal="reconcile the ledger books",
        workspace_id="w1", auto_managed=True)
    mid = existing["mission_id"]
    out = mission_router.route_event(
        conn, ws, text="reconcile the ledger books", session_id="s100", artifact=True)
    assert out["reason"] == "semantic-match"
    assert out["mission_id"] == mid
    assert out["created"] is False
    # weakly overlapping text stays below the threshold and mints fresh
    out2 = mission_router.route_event(
        conn, ws, text="xyzzy quantum cooking dinner pasta", session_id="s101", artifact=True)
    assert out2["created"] is True
    assert out2["mission_id"] != mid
    weak = mission_router.route_event(
        conn, ws, text="ledger abcdef ghijkl mnopq rstuv", session_id="s101b", artifact=True)
    assert weak["created"] is True
    assert weak["mission_id"] != mid
    one_token = mission_router.route_event(
        conn, ws, text="ledger", session_id="s101c", artifact=True)
    assert one_token["created"] is True
    assert one_token["mission_id"] != mid
    out3 = mission_router.route_event(
        conn, ws, text="the mission with this", session_id="s102", artifact=True)
    assert out3["created"] is True
    assert out3["mission_id"] != mid


def test_delegation_never_uses_semantic(conn, ws):
    mission_store.create_mission(
        conn, title="ledger reconciliation project", goal="reconcile the ledger books",
        workspace_id="w1", auto_managed=True)
    out = mission_router.route_event(
        conn, ws, text="reconcile the ledger books", task_ref="task-del-1", delegation=True)
    assert out["created"] is True
    assert out["reason"] == "delegation"


def test_done_mission_not_a_grouping_target(conn, ws):
    out = mission_router.route_event(conn, ws, text="thread work", thread_id="t1", artifact=True)
    mid = out["mission_id"]
    mission_store.update_mission(conn, mid, status="done")
    out2 = mission_router.route_event(conn, ws, text="more", thread_id="t1", artifact=True)
    assert out2["mission_id"] != mid
