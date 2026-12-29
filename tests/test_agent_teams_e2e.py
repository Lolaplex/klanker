"""End-to-end team orchestration through the real delegation entrypoints.

Lead delegates through the real ``klanker.delegate_tool.main`` CLI seam,
children finish through the real ``klanker.delegation.finalize_delegation``,
and the joined outcome is delivered through the real
``klanker.job_results.deliver_ready`` — with explicit parent/child trace
linkage (``team:spawn`` / ``team:handoff`` / ``team:join``) in the workspace
trace store. Only the detached OS supervisor subprocess is stubbed; every
other step exercises production code.
"""
import json
import time
from types import SimpleNamespace

import pytest
from agents_keys.store import mint
from agents_store.db import connect
from agents_traces.models import TraceEvent
from agents_traces.store import TraceStore
from agents_workspace import Host

from klanker import delegation, delegate_tool, job_results
from klanker.jobs import finish_job
from klanker.store_domains import ensure_domains

LEAD = "ses_lead"


@pytest.fixture(autouse=True)
def clean_event_state():
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    delegation.reset_delegation_event_dedupe()
    yield
    delegation.reset_delegation_event_dedupe()
    relay_events.reset_bus()


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    row = Host.from_env()
    row.create("w1")
    mint("device")
    return row


@pytest.fixture
def ws(host):
    return host.workspace("w1")


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


def _mk_specialist(ws, pid):
    pdir = ws.personas / pid
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "persona.json").write_text(json.dumps({
        "id": pid,
        "name": pid.title(),
        "role": "specialist",
        "accepts_messages": True,
    }), encoding="utf-8")


@pytest.fixture
def lead_env(ws, monkeypatch):
    """Isolated host + active lead turn + env binding; supervisor spawn stubbed."""
    _mk_specialist(ws, "helper")
    _mk_specialist(ws, "reviewer")
    request = ws.relay_state / "runs" / "run_lead" / "request.json"
    request.parent.mkdir(parents=True, exist_ok=True)
    request.write_text(json.dumps({
        "session": LEAD,
        "text": "analyze and audit the codebase",
        "workspace": "w1",
        "provider": "p1",
        "model": "m1",
        "started_at": time.time(),
    }), "utf-8")
    monkeypatch.setenv("AGENTS_PARENT_SESSION", LEAD)
    monkeypatch.setenv("AGENTS_WORKSPACE", "w1")
    monkeypatch.setattr(
        delegate_tool, "spawn_delegate_supervisor",
        lambda _ws, _message_id: SimpleNamespace(pid=4321),
    )
    return ws


def _delegate(capsys, specialist, brief):
    rc = delegate_tool.main([specialist, brief, "--workspace-id", "w1"])
    out = capsys.readouterr()
    assert rc == 0, out.err
    receipt = json.loads(out.out.strip())
    assert receipt["ok"] is True
    return receipt


def _team_events(traces, session, kind):
    return [
        event for event in TraceStore(traces).get_events_for_session(session)
        if event.type == "team" and (event.metadata or {}).get("kind") == kind
    ]


def test_lead_delegates_two_specialists_and_traces_record_spawn_handoff_join(
    host, ws, conn, lead_env, capsys,
):
    one = _delegate(capsys, "helper", "Analyze module A")
    two = _delegate(capsys, "reviewer", "Audit module B")
    assert one["task_id"] != two["task_id"]

    # Spawn linkage on the lead: >=2 team:spawn events, 2 distinct a2a children.
    spawns = _team_events(ws.traces, LEAD, "team:spawn")
    assert len(spawns) >= 2
    for event in spawns:
        assert event.metadata["parent_session_id"] == LEAD
    child_ids = {event.metadata["child_session_id"] for event in spawns}
    assert len(child_ids) == 2
    assert all(sid.startswith("a2a-") for sid in child_ids)

    # Spawn linkage is mirrored into each child session's own trace.
    for child_sid in child_ids:
        child_spawns = _team_events(ws.traces, child_sid, "team:spawn")
        assert child_spawns, f"no team:spawn in child trace {child_sid}"
        assert any(
            event.metadata["parent_session_id"] == LEAD
            and event.metadata["child_session_id"] == child_sid
            for event in child_spawns
        )

    # Real child trace work: each child turn writes message events.
    store = TraceStore(ws.traces)
    from klanker.jobs import supervisor_for

    sup = supervisor_for(ws)
    session_of = {
        tid: str((sup.get_run(tid) or {}).get("session_id") or "")
        for tid in (one["task_id"], two["task_id"])
    }
    assert set(session_of.values()) == child_ids
    sid1, sid2 = session_of[one["task_id"]], session_of[two["task_id"]]
    for child_sid in (sid1, sid2):
        store.append(TraceEvent(
            session=child_sid, type="message",
            metadata={"role": "assistant", "text": f"working in {child_sid}"},
        ))

    # Child 1 finishes — the round is not complete yet.
    delegation.finalize_delegation(
        conn, ws, mission_id=one["mission_id"], task_id=one["task_id"],
        specialist="helper", state="done", reply="Module A analyzed: clean")

    # Falsifier mid-flight: no wake, no join while child 2 is still open.
    sent = []
    send = lambda origin, text: sent.append((origin, text)) or 200  # noqa: E731
    assert job_results.deliver_ready(host, send) == 0
    assert sent == []
    assert _team_events(ws.traces, LEAD, "team:join") == []

    # Child 2 finishes — all jobs of the lead's chat are terminal.
    delegation.finalize_delegation(
        conn, ws, mission_id=two["mission_id"], task_id=two["task_id"],
        specialist="reviewer", state="done", reply="Module B audited: 1 fix")

    assert job_results.deliver_ready(host, send) == 1
    assert len(sent) == 1
    origin, text = sent[0]
    assert origin["session"] == LEAD
    assert "[job-results] round 1" in text
    assert "Module A analyzed: clean" in text
    assert "Module B audited: 1 fix" in text

    # Handoff linkage on the lead: 2 events, distinct children, both results.
    handoffs = _team_events(ws.traces, LEAD, "team:handoff")
    assert len(handoffs) == 2
    assert {event.metadata["child_session_id"] for event in handoffs} == {sid1, sid2}
    results = {str(event.metadata.get("result") or "") for event in handoffs}
    assert any("Module A analyzed: clean" in result for result in results)
    assert any("Module B audited: 1 fix" in result for result in results)

    # Joined outcome: exactly one team:join on the lead.
    joins = _team_events(ws.traces, LEAD, "team:join")
    assert len(joins) == 1
    join = joins[0].metadata
    assert join["parent_session_id"] == LEAD
    assert join["exchanged"] == 2
    assert set(join["child_session_ids"]) == {sid1, sid2}

    # Each child trace carries its own handoff linked back to the lead.
    for child_sid in (sid1, sid2):
        child_handoffs = _team_events(ws.traces, child_sid, "team:handoff")
        assert child_handoffs, f"no team:handoff in child trace {child_sid}"
        assert any(
            event.metadata["parent_session_id"] == LEAD
            and event.metadata["child_session_id"] == child_sid
            for event in child_handoffs
        )


def test_canceled_or_silent_children_emit_no_team_join(host, ws, conn, lead_env, capsys):
    # Canceled children: the user stopped them, nothing is reported, no join.
    one = _delegate(capsys, "helper", "Analyze module A")
    two = _delegate(capsys, "reviewer", "Audit module B")
    finish_job(ws, one["task_id"], status="canceled")
    finish_job(ws, two["task_id"], status="canceled")
    sent = []
    send = lambda origin, text: sent.append((origin, text)) or 200  # noqa: E731
    assert job_results.deliver_ready(host, send) == 0
    assert sent == []
    assert _team_events(ws.traces, LEAD, "team:join") == []

    # Silent children: terminal but empty results — the lead is woken (the
    # round ended) yet zero exchanged results means no team:join is recorded.
    three = _delegate(capsys, "helper", "Analyze module C")
    four = _delegate(capsys, "reviewer", "Audit module D")
    finish_job(ws, three["task_id"], status="done", step_summary="", error="")
    finish_job(ws, four["task_id"], status="done", step_summary="", error="")
    assert job_results.deliver_ready(host, send) == 1
    assert len(sent) == 1
    assert sent[0][0]["session"] == LEAD
    assert _team_events(ws.traces, LEAD, "team:join") == []

    # Failed children: an error is no result that was exchanged.
    five = _delegate(capsys, "helper", "Analyze module E")
    six = _delegate(capsys, "reviewer", "Audit module F")
    finish_job(ws, five["task_id"], status="failed", error="HTTP 401")
    finish_job(ws, six["task_id"], status="failed", error="HTTP 401")
    assert job_results.deliver_ready(host, send) == 1
    assert "HTTP 401" in sent[-1][1]
    assert _team_events(ws.traces, LEAD, "team:join") == []
