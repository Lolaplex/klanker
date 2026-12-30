"""Chats ordered in the home chat report back there."""
import json
import re
import time

import pytest
from agents_relay import web
from agents_relay.workspaces import create_persona, list_personas
from agents_traces.assemble import assemble_messages, record_message
from agents_traces.store import TraceStore
from agents_workspace import Host

from klanker import chat_orders, chat_results, job_results, orchestrator_home, teams, workspace_tool


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(web, "active_sessions", lambda: [])
    chat_results._later.clear()
    row = Host.from_env()
    row.create("home", label="Home")
    row.create("site", label="Website")
    return row


@pytest.fixture
def home(host):
    return orchestrator_home.home_workspace(host)


@pytest.fixture
def site(host):
    return next(ws for ws in host.list_workspaces() if ws.label == "Website")


@pytest.fixture
def home_session(home, monkeypatch):
    session = orchestrator_home.home_session_id("u1")
    monkeypatch.setenv("AGENTS_PARENT_SESSION", session)
    _running_home(home, session, "please do it")
    return session


def _running_home(home, session, text):
    path = home.relay_state / "runs" / "run_home" / "request.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "session": session, "text": text, "workspace": str(home.id), "persona": "default",
        "user_id": "u1", "provider": "p1", "model": "m1", "started_at": time.time()}), "utf-8")


def _say(ws, session, role, text, *, persona="", extra=None):
    record_message(session, role, text, store=TraceStore(traces_dir=ws.traces), channel="web",
                   workspace=str(ws.id), user="web-user" if role == "user" else "", user_id="u1",
                   persona=persona, metadata_extra=extra or {})


def _orders(ws):
    return [json.loads(path.read_text("utf-8")) for path in sorted((ws.relay_state / "orders").glob("*.json"))]


def _delivered(host):
    """The server takes every waiting order."""
    chat_orders.deliver_due(host, lambda order, text: 200)


def _cards(home, session):
    rows = assemble_messages(session, store=TraceStore(traces_dir=home.traces))
    return [json.loads(row["content"].split("[result] ", 1)[1]) for row in rows if "[result] " in row["content"]]


def _start(host, site, **more):
    out = workspace_tool.run("chat.start", {"workspace": "Website", "text": "shorten it", "title": "Start page", **more})
    assert chat_results.deliver_finished(host) == 0  # still waits to be delivered
    _delivered(host)
    _say(site, out["session"], "user", "shorten it")
    return out["session"]


def test_a_finished_chat_leaves_a_card_and_wakes_nobody(host, home, site, home_session):
    session = _start(host, site)
    assert chat_results.deliver_finished(host) == 0
    _say(site, session, "assistant", "**Done**, 180 words.")
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 1
    assert _cards(home, home_session) == [{
        "session_id": session, "workspace": str(site.id), "workspace_label": "Website", "title": "Start page",
        "status": "done", "text": "Done, 180 words.", "members": []}]
    assert _orders(home) == []
    assert chat_results.deliver_finished(host) == 0


def test_something_left_to_do_wakes_the_home_chat_once(host, home, site, home_session):
    session = _start(host, site, then="put it online")
    _say(site, session, "assistant", "Done.")
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 1
    order, = _orders(home)
    assert order["session"] == home_session and order["workspace"] == str(home.id)
    assert order["persona"] == "default" and order["model"] == "m1" and order["user_id"] == "u1"
    assert order["text"].startswith("[chat-results] round 1\n")
    assert "put it online" in order["text"] and "Done." in order["text"]


def test_a_chain_of_follow_ups_ends(host, home, site, home_session, monkeypatch):
    monkeypatch.setenv("KLANKER_MAX_LEAD_WAVES", "2")
    _running_home(home, home_session, "[chat-results] round 1\n...")
    session = _start(host, site, then="again")
    _say(site, session, "assistant", "Done.")
    chat_results._later.clear()
    chat_results.deliver_finished(host)
    assert "last automatic round" in _orders(home)[0]["text"]


def test_a_chat_that_waits_or_still_works_does_not_report(host, home, site, home_session, monkeypatch):
    session = _start(host, site)
    _say(site, session, "assistant", "Which one?", extra={"question": {"question": "Which one?", "options": ["A"]}})
    assert chat_results.deliver_finished(host) == 0
    _say(site, session, "user", "A")
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 0
    _say(site, session, "assistant", "I handed it out.")
    chat_results._later.clear()
    job_results.remember_origin(site, "task1", {"session": session, "workspace": str(site.id), "text": "x"})
    assert chat_results.deliver_finished(host) == 0
    job_results.forget_origin(site, "task1")
    monkeypatch.setattr(web, "active_sessions", lambda: [(str(site.id), session)])
    assert chat_results.deliver_finished(host) == 0
    monkeypatch.setattr(web, "active_sessions", lambda: [])
    assert chat_results.deliver_finished(host) == 1


def test_a_chat_that_broke_off_wakes_the_home_chat(host, home, site, home_session):
    session = _start(host, site)
    _say(site, session, "assistant", "half", extra={"interrupted": "failed", "error": "no login"})
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 1
    card, = _cards(home, home_session)
    assert card["status"] == "failed" and card["text"] == "no login"
    assert "no login" in _orders(home)[0]["text"]


def test_a_chat_the_person_stopped_says_nothing(host, home, site, home_session):
    session = _start(host, site, then="put it online")
    _say(site, session, "assistant", "half", extra={"interrupted": True})
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 0
    assert _cards(home, home_session) == [] and _orders(home) == []
    assert not list((home.relay_state / "awaits").glob("*.json"))


def test_an_old_answer_is_not_the_result_of_a_new_order(host, home, site, home_session):
    _say(site, "ses_old", "user", "hello")
    record_message("ses_old", "assistant", "old answer", store=TraceStore(traces_dir=site.traces), channel="web",
                   workspace=str(site.id), ts="2026-01-01T10:00:00Z")
    order = {"session": "ses_old", "workspace": str(site.id), "user_id": "u1"}
    chat_results.remember(home, home_session, order, title="Old")
    assert chat_results.deliver_finished(host) == 0


def test_a_refused_order_is_not_awaited_any_more(host, home, site, home_session):
    workspace_tool.run("chat.start", {"workspace": "Website", "text": "x"})
    chat_orders.deliver_due(host, lambda order, text: 400)
    assert not list((home.relay_state / "awaits").glob("*.json"))


def test_the_home_chat_starts_a_team_from_known_and_new_agents(host, home, site, home_session):
    create_persona(site, "nora", {"name": "Nora", "role": "specialist", "system_append": "Writes short."})
    out = workspace_tool.run("team.start", {
        "workspace": "Website", "text": "shorten it", "title": "Start page",
        "members": "nora\n- Jörg Müller: checks the tone"})
    session = out["session"]
    assert out["members"] == ["nora", "joerg-mueller"]
    order, = _orders(home)
    assert order["persona"] == "nora" and order["session"] == session and order["workspace"] == str(site.id)
    made = next(row for row in list_personas(site) if row["id"] == "joerg-mueller")
    assert made["name"] == "Jörg Müller" and made["system_append"] == "checks the tone"
    rows = {row["id"]: row for row in workspace_tool.run("workspace.list", {})["workspaces"]}
    assert {row["id"] for row in rows[str(site.id)]["agents"]} >= {"nora", "joerg-mueller"}

    # The team is finished when its lead says so, not when somebody has answered.
    _delivered(host)
    _say(site, session, "user", "shorten it")
    _say(site, session, "assistant", "@Jörg please look", persona="nora")
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 0
    _say(site, session, "user", "[team] Nora spoke to you. Read the chat and answer.")
    _say(site, session, "assistant", "Fine.", persona="joerg-mueller")
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 0
    _say(site, session, "user", "[team] Everybody named has answered. Go on or give the user the result.")
    _say(site, session, "assistant", "180 words now.", persona="nora")
    chat_results._later.clear()
    assert chat_results.deliver_finished(host) == 1
    card, = _cards(home, home_session)
    assert card["text"] == "180 words now." and card["members"] == ["nora", "joerg-mueller"]


def test_team_start_refuses_what_makes_no_team(host, site, home_session):
    create_persona(site, "nora", {"name": "Nora", "role": "specialist"})
    for members, reason in (("nora", "no saved team"), ("nora\nghost", "unknown agent"), ("", "2 to 6"),
                            ("nora\nNora", "unique")):
        with pytest.raises(workspace_tool.WorkspaceToolError, match=re.escape(reason)):
            workspace_tool.run("team.start", {"workspace": "Website", "text": "x", "members": members})
    assert not _orders(orchestrator_home.home_workspace(host))
    create_persona(site, "ben", {"name": "Ben", "role": "specialist"})
    create_persona(site, "crew", {"name": "Crew", "role": "specialist",
                                  "team": {"members": ["ben", "nora"], "lead": "ben", "limit": 6}})
    out = workspace_tool.run("team.start", {"workspace": "Website", "text": "x", "members": "crew"})
    assert teams.team_id_for(site, out["session"]) == "crew"
