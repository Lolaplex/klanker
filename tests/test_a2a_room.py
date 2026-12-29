"""Tests for a2a persona-room shared sessions and lead-worker team linkage."""

import pytest

from klanker.a2a_room import (
    A2ARoomStore,
    TeamNoExchangeError,
    TeamOrchestrator,
    a2a_conversation_key,
)


def test_conversation_key_order_independent_and_stripped():
    assert a2a_conversation_key("ada", "bob") == a2a_conversation_key("bob", "ada")
    assert a2a_conversation_key(" ada ", "bob") == "a2a:ada:bob"
    assert a2a_conversation_key("zoe", "amy") == "a2a:amy:zoe"


def test_shared_session_both_directions_and_history():
    store = A2ARoomStore()

    # >=2 messages each direction
    store.append_turn("ada", "bob", "hello bob 1")
    store.append_turn("bob", "ada", "hello ada 1")
    store.append_turn("ada", "bob", "hello bob 2")
    store.append_turn("bob", "ada", "hello ada 2")

    # all turns resolve to ONE ses_*
    session_ids = {t["session_id"] for t in store.history("ada", "bob")}
    assert len(session_ids) == 1
    session_id = next(iter(session_ids))
    assert session_id.startswith("ses_")
    assert store.resolve_session("bob", "ada") == session_id
    assert store.resolve_session("ada", "bob") == session_id

    # both personas see each other's prior turns — same thread either direction
    hist_a = store.history("ada", "bob")
    hist_b = store.history("bob", "ada")
    assert hist_a == hist_b
    assert len(hist_a) == 4

    senders = [t["sender"] for t in hist_a]
    assert senders.count("ada") == 2
    assert senders.count("bob") == 2

    # every turn carries msg_user_name = its sender
    for turn in hist_a:
        assert turn["msg_user_name"] == turn["sender"]
        assert turn["conversation_key"] == "a2a:ada:bob"

    # context assembly for either persona contains the other's prior turns
    assert any(t["sender"] == "bob" for t in hist_a)
    assert any(t["sender"] == "ada" for t in hist_b)


def test_distinct_pairs_get_distinct_sessions():
    store = A2ARoomStore()
    store.append_turn("ada", "bob", "x")
    store.append_turn("ada", "cleo", "y")
    assert store.resolve_session("ada", "bob") != store.resolve_session("ada", "cleo")
    assert len(store.history("ada", "cleo")) == 1


def test_team_orchestrator_parent_child_links_and_joined_outcome():
    orch = TeamOrchestrator()
    workers = [
        lambda task: f"done:{task}",
        lambda task: f"done:{task}",
        lambda task: f"done:{task}",
    ]
    outcome = orch.run(
        goal="ship feature",
        subtasks=["part-a", "part-b", "part-c"],
        workers=workers,
    )

    # >=2 child sessions, each explicitly linked to the lead
    spawns = [r for r in orch.trace_records if r["kind"] == "team:spawn"]
    assert len(spawns) == 3
    child_ids = {r["child_session_id"] for r in spawns}
    assert len(child_ids) == 3  # distinct sessions
    for rec in spawns:
        assert rec["parent_session_id"] == orch.lead_session_id
        assert rec["child_session_id"].startswith("ses_")

    # handoffs recorded with explicit linkage back to the lead
    handoffs = [r for r in orch.trace_records if r["kind"] == "team:handoff"]
    assert len(handoffs) == 3
    for rec in handoffs:
        assert rec["parent_session_id"] == orch.lead_session_id
        assert rec["child_session_id"] in child_ids

    # joined into one lead outcome
    assert len(outcome["child_results"]) == 3
    assert outcome["lead_session_id"] == orch.lead_session_id
    assert "done:part-a" in outcome["joined"]
    assert "done:part-b" in outcome["joined"]
    assert "done:part-c" in outcome["joined"]


def test_team_no_exchange_falsifier():
    """Parallel sessions with zero exchanged results must fail the oracle."""
    orch = TeamOrchestrator()
    silent = lambda task: None  # noqa: E731
    with pytest.raises(TeamNoExchangeError):
        orch.run(
            goal="nothing exchanged",
            subtasks=["a", "b"],
            workers=[silent, silent],
        )


def test_team_partial_exchange_passes_oracle():
    orch = TeamOrchestrator()
    outcome = orch.run(
        goal="partial",
        subtasks=["a", "b"],
        workers=[lambda task: "result-a", lambda task: None],
    )
    assert len(outcome["child_results"]) == 1
    assert outcome["joined"] == "result-a"


def test_team_requires_two_subtasks():
    orch = TeamOrchestrator()
    with pytest.raises(ValueError):
        orch.run(goal="solo", subtasks=["only"], workers=[lambda t: "x"])
