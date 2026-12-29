"""MISSION-2: deterministic-first mission grouping."""
import sys
import types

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


@pytest.fixture(autouse=True)
def clean_router_env(monkeypatch):
    monkeypatch.delenv("KLANKER_ROUTER_PROVIDER", raising=False)
    monkeypatch.delenv("KLANKER_ROUTER_MODEL", raising=False)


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



class _RouterCompletionRequest:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.model = kwargs.get("model")
        self.messages = kwargs.get("messages")
        self.extra = kwargs.get("extra")


class _RouterProvider:
    def __init__(self, response):
        self.response = response
        self.requests = []
        self.names = []

    def complete(self, req):
        self.requests.append(req)
        if isinstance(self.response, Exception):
            raise self.response
        return types.SimpleNamespace(text=self.response)


def _install_router_provider(monkeypatch, response):
    provider = _RouterProvider(response)
    providers_mod = types.ModuleType("runner.providers")
    providers_mod.CompletionRequest = _RouterCompletionRequest

    def get_provider(name):
        provider.names.append(name)
        return provider

    providers_mod.get_provider = get_provider
    runner_mod = types.ModuleType("runner")
    runner_mod.providers = providers_mod
    monkeypatch.setitem(sys.modules, "runner", runner_mod)
    monkeypatch.setitem(sys.modules, "runner.providers", providers_mod)
    return provider


def test_orchestrator_quick_reply_inline(conn, ws):
    out = mission_router.route_orchestrator_input(conn, ws, text="ok", use_llm=False)
    assert out == {
        "action": "inline",
        "mission_id": None,
        "mission_title": "",
        "session_id": "",
        "reason": "quick-reply",
        "via": "heuristic",
    }
    assert mission_store.list_missions(conn) == []


def test_orchestrator_deterministic_attach_mints_and_reuses_thread(conn, ws):
    existing = mission_store.create_mission(
        conn,
        title="ledger reconciliation project",
        goal="reconcile the ledger books",
        workspace_id="w1",
        auto_managed=True,
    )
    mid = existing["mission_id"]

    out = mission_router.route_orchestrator_input(
        conn, ws, text="reconcile the ledger books", use_llm=False)
    assert out["action"] == "attach"
    assert out["via"] == "heuristic"
    assert out["mission_id"] == mid
    assert out["mission_title"] == "ledger reconciliation project"
    assert out["session_id"].startswith("ses_")
    mission = mission_store.get_mission(conn, mid)
    assert any(l["kind"] == "thread" and l["ref"] == out["session_id"] for l in mission["links"])
    assert mission_router.primary_session_for_mission(mission) == out["session_id"]

    again = mission_router.route_orchestrator_input(
        conn, ws, text="reconcile the ledger books", use_llm=False)
    assert again["session_id"] == out["session_id"]


def test_orchestrator_llm_attach(conn, ws, monkeypatch):
    existing = mission_store.create_mission(
        conn,
        title="database migration",
        goal="schema migration rollout",
        workspace_id="w1",
        auto_managed=True,
    )
    mid = existing["mission_id"]
    _install_router_provider(
        monkeypatch,
        f'```json\n{{"action":"attach","mission_id":"{mid}","title":""}}\n```',
    )

    out = mission_router.route_orchestrator_input(
        conn,
        ws,
        text="please continue the migration thread",
        provider="fake-router",
        model="tiny-router",
    )
    assert out["action"] == "attach"
    assert out["via"] == "llm"
    assert out["mission_id"] == mid
    assert out["session_id"].startswith("ses_")
    mission = mission_store.get_mission(conn, mid)
    assert any(l["kind"] == "thread" and l["ref"] == out["session_id"] for l in mission["links"])


def test_orchestrator_llm_create(conn, ws, monkeypatch):
    provider = _install_router_provider(
        monkeypatch, '{"action":"create","mission_id":"","title":"Mission board websockets"}')
    text = "design and implement the websocket mission board"
    out = mission_router.route_orchestrator_input(
        conn, ws, text=text, provider="fake-router", model="tiny-router")
    assert out["action"] == "create"
    assert out["via"] == "llm"
    assert out["mission_title"] == "Mission board websockets"
    mission = mission_store.get_mission(conn, out["mission_id"])
    assert mission["meta"]["title"] == "Mission board websockets"
    assert any(l["kind"] == "thread" and l["ref"] == out["session_id"] for l in mission["links"])
    req = provider.requests[0]
    assert req.extra == {"stream": False, "temperature": 0, "max_tokens": 120}


def test_orchestrator_llm_inline(conn, ws, monkeypatch):
    _install_router_provider(monkeypatch, '{"action":"inline","mission_id":"","title":""}')
    out = mission_router.route_orchestrator_input(
        conn,
        ws,
        text="this is a long conversational reply that does not need durable tracking",
        provider="fake-router",
        model="tiny-router",
    )
    assert out["action"] == "inline"
    assert out["via"] == "llm"
    assert mission_store.list_missions(conn) == []


def test_orchestrator_llm_error_fails_open_to_fallback(conn, ws, monkeypatch):
    _install_router_provider(monkeypatch, RuntimeError("provider offline"))
    out = mission_router.route_orchestrator_input(
        conn,
        ws,
        text="build a durable implementation plan for the mission routing surface",
        provider="fake-router",
        model="tiny-router",
    )
    assert out["action"] == "create"
    assert out["via"] == "fallback"
    assert out["mission_id"] is not None
    assert out["session_id"].startswith("ses_")


def test_orchestrator_router_env_overrides_provider_and_model(conn, ws, monkeypatch):
    provider = _install_router_provider(monkeypatch, '{"action":"inline"}')
    monkeypatch.setenv("KLANKER_ROUTER_PROVIDER", "env-provider")
    monkeypatch.setenv("KLANKER_ROUTER_MODEL", "env-model")
    out = mission_router.route_orchestrator_input(
        conn,
        ws,
        text="this input is long enough to reach the configured llm triage path",
        provider="arg-provider",
        model="arg-model",
    )
    assert out["via"] == "llm"
    assert provider.names == ["env-provider"]
    assert provider.requests[0].model == "env-model"


def test_naming_the_workspace_is_no_reason_to_join_a_topic(conn, ws):
    mission_store.create_mission(
        conn, title="Baue im Workspace Default eine Suchseite mit Filtern",
        workspace_id="w1", auto_managed=True)
    rows = mission_router.suggest_missions(
        conn, "Baue im Workspace Default einen Kalender mit Erinnerungen", workspace_id="w1")
    assert not rows or rows[0]["score"] < mission_router.SEMANTIC_ATTACH_THRESHOLD


# --- WORKSPACE.md router card (icm-workspace-router-and-staged-missions) ---

from pathlib import Path

from klanker.workspace_router import (
    render_workspace_router_card,
    sync_workspace_router_card,
)


def _scaffold_topic(ws_dir: Path, topic_id: str, stages=("01_research", "02_build"), title=""):
    for stage in stages:
        stage_dir = ws_dir / "topics" / topic_id / stage
        stage_dir.mkdir(parents=True)
        (stage_dir / "CONTEXT.md").write_text(
            f"# {stage}\n\n## Inputs\n- x\n\n## Process\n- y\n\n## Outputs\n- out/summary.md\n\n## Check\n- z\n",
            encoding="utf-8")
    if title:
        (ws_dir / "topics" / topic_id / "README.md").write_text(f"# {title}\n", encoding="utf-8")


def test_router_card_capped_at_60_lines_with_many_topics(tmp_path):
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    for i in range(45):
        _scaffold_topic(ws_dir, f"topic{i:02d}", title=f"Topic number {i}")
    for extra in ("rules", "skills", "schedules", "calendars", "plugins"):
        (ws_dir / extra).mkdir()
        (ws_dir / extra / "f.md").write_text("x", encoding="utf-8")
    card = render_workspace_router_card(ws_dir)
    assert len(card.splitlines()) <= 60
    # custom cap is respected too
    small = render_workspace_router_card(ws_dir, max_lines=30)
    assert len(small.splitlines()) <= 30
    # overflow collapses to a pointer, never a content dump
    assert "more topics" in card


def test_router_card_empty_workspace_stays_capped(tmp_path):
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    card = render_workspace_router_card(ws_dir)
    assert len(card.splitlines()) <= 60
    assert "Staged topics" in card


def test_sync_router_card_idempotent_and_lists_stages(tmp_path):
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    _scaffold_topic(ws_dir, "alpha", stages=("01_research", "02_build"), title="Alpha mission")
    # stage one passed, stage two is the active one
    (ws_dir / "topics" / "alpha" / "01_research" / "check.md").write_text("pass", encoding="utf-8")

    target = sync_workspace_router_card(ws_dir)
    assert target == ws_dir / "WORKSPACE.md"
    card = target.read_text(encoding="utf-8")
    assert "alpha" in card
    assert "02_build" in card  # active stage, since 01 passed
    assert "CONTEXT.md" in card
    assert "check.md" in card

    first_bytes = target.read_bytes()
    first_mtime = target.stat().st_mtime_ns
    sync_workspace_router_card(ws_dir)
    assert target.read_bytes() == first_bytes
    assert target.stat().st_mtime_ns == first_mtime  # untouched when content unchanged

    # a surface change rewrites the card deterministically
    (ws_dir / "topics" / "alpha" / "02_build" / "check.md").write_text("pass", encoding="utf-8")
    sync_workspace_router_card(ws_dir)
    updated = target.read_text(encoding="utf-8")
    assert "done" in updated
    again = render_workspace_router_card(ws_dir)
    assert again == updated  # deterministic


def test_router_card_walk_test_cold_specialist(tmp_path):
    """A cold specialist reaches exact work in <= 3 file reads."""
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    _scaffold_topic(ws_dir, "beta", stages=("01_research", "02_spec"), title="Beta mission")
    out_dir = ws_dir / "topics" / "beta" / "01_research" / "out"
    out_dir.mkdir(parents=True)
    (out_dir / "summary.md").write_text("# exact work artifact\n", encoding="utf-8")

    sync_workspace_router_card(ws_dir)
    reads: list[Path] = []

    def cold_read(path: Path) -> str:
        reads.append(path)
        return path.read_text(encoding="utf-8")

    # read 1: the router card names the topic and its active stage
    card = cold_read(ws_dir / "WORKSPACE.md")
    assert "beta" in card
    assert "01_research" in card
    stage_dir = ws_dir / "topics" / "beta" / "01_research"

    # read 2: the stage contract tells the specialist what to do and check
    context = cold_read(stage_dir / "CONTEXT.md")
    for section in ("## Inputs", "## Process", "## Outputs", "## Check"):
        assert section in context

    # read 3: the verdict/artifact is exactly where the card pattern points
    artifact = cold_read(out_dir / "summary.md")
    assert "exact work artifact" in artifact

    assert len(reads) <= 3
