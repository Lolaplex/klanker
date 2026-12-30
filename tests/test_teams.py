"""Team chats: persona teams passing the word in one ordinary chat."""
import json
import re

import pytest
from agents_store.db import connect
from agents_traces.assemble import record_message
from agents_traces.store import TraceStore
from agents_workspace import Host

from klanker import chat_orders, teams
from klanker.store_domains import ensure_domains


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    row = Host.from_env()
    row.create("w1")
    return row


@pytest.fixture
def ws(host):
    return host.workspace("w1")


def _persona(ws, pid, *, name="", accepts=True):
    pdir = ws.personas / pid
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "persona.json").write_text(json.dumps({
        "id": pid,
        "name": name or pid.title(),
        "role": "specialist",
        "accepts_messages": accepts,
        "system_append": f"{pid} works carefully.",
    }), encoding="utf-8")


def _team(ws, members=("ada", "ben"), *, lead="ada", limit=12, tid="crew"):
    for pid in members:
        _persona(ws, pid)
    pdir = ws.personas / tid
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "persona.json").write_text(json.dumps({
        "id": tid,
        "name": "Crew",
        "role": "specialist",
        "system_append": "Answer together, briefly.",
        "team": {"members": list(members), "lead": lead, "limit": limit},
    }), encoding="utf-8")
    return tid


def _orders(ws):
    return [json.loads(path.read_text("utf-8"))
            for path in sorted((ws.relay_state / "orders").glob("*.json"))]


def _take_orders(ws):
    rows = _orders(ws)
    for path in (ws.relay_state / "orders").glob("*.json"):
        path.unlink()
    return rows


def _running_request(ws, session):
    path = ws.relay_state / "runs" / "run_team" / "request.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "text": "build it",
        "session": session,
        "workspace": str(ws.id),
        "persona": "ada",
        "user_id": "u1",
        "provider": "p1",
        "model": "m1",
        "started_at": 1,
    }), encoding="utf-8")


def _msg(ws, session, role, text, minute, *, persona="", extra=None):
    kwargs = {"ts": f"2026-11-22T10:{minute:02d}:00Z"} if minute is not None else {}
    record_message(
        session,
        role,
        text,
        store=TraceStore(traces_dir=ws.traces),
        channel="web",
        workspace=str(ws.id),
        user="web-user" if role == "user" else "",
        user_id="u1",
        persona=persona,
        metadata_extra=extra or {},
        **kwargs,
    )


def _session_team(ws, session):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'session:team'",
            (f"session:{session}",)).fetchone()
        return row[0] if row else ""
    finally:
        conn.close()


def _start_team_chat(host, ws):
    tid = "crew" if (ws.personas / "crew" / "persona.json").exists() else _team(ws)
    out = teams.start(host, ws, tid, "build it", {})
    assert re.fullmatch(r"ses_[0-9a-f]{12}", out["session"])
    _running_request(ws, out["session"])
    _msg(ws, out["session"], "user", "build it", 0)
    first = _take_orders(ws)
    assert len(first) == 1 and first[0]["text"] == "build it"
    return out["session"]


def test_valid_manifest_and_load_errors(ws):
    tid = _team(ws, limit=2)
    row = teams.load(ws, tid)
    assert row["team"]["limit"] == 2
    assert teams.valid(row, ws) == ""
    bad = dict(row)
    bad["team"] = {"members": ["ada"], "lead": "ada", "limit": 2}
    assert "2 to 6" in teams.valid(bad, ws)
    bad = dict(row)
    bad["team"] = {"members": ["ada", "ben"], "lead": "cora", "limit": 2}
    assert "lead" in teams.valid(bad, ws)
    bad = dict(row)
    bad["team"] = {"members": ["ada", "ghost"], "lead": "ada", "limit": 2}
    assert "ghost" in teams.valid(bad, ws)
    bad = dict(row)
    bad["team"] = {"members": ["ada", "ben"], "lead": "ada", "limit": 99}
    assert "limit" in teams.valid(bad, ws)


def test_start_writes_team_and_lead_speaks_first(host, ws):
    tid = _team(ws)
    out = teams.start(host, ws, tid, "build it", {"provider": "p1", "model": "m1"})
    session = out["session"]
    assert re.fullmatch(r"ses_[0-9a-f]{12}", session)
    assert _session_team(ws, session) == "crew"
    orders = _orders(ws)
    assert len(orders) == 1
    assert orders[0]["persona"] == "ada"
    assert orders[0]["text"] == "build it"
    assert orders[0]["provider"] == "p1"
    assert orders[0]["model"] == "m1"

    sent = []
    assert chat_orders.deliver_due(host, lambda order, text: sent.append((order, text)) or 200) == 1
    assert sent[0][0]["persona"] == "ada"
    assert sent[0][1] == "build it"


def test_message_to_at_ben_goes_to_ben(host, ws):
    session = _start_team_chat(host, ws)
    assert teams.speaker_for(ws, session, "please ask @Ben") == "ben"
    assert teams.speaker_for(ws, session, "please ask @ben") == "ben"
    assert teams.speaker_for(ws, session, "plain message") == "ada"


def test_at_name_passes_the_word_and_only_one_speaks(host, ws):
    _team(ws, ("ada", "ben", "cora"))
    session = _start_team_chat(host, ws)
    _msg(ws, session, "assistant", "Ben first, then Cora. @Ben @Cora", 1, persona="ada")
    teams.after_turn(host, ws, session, "done")
    orders = _orders(ws)
    assert len(orders) == 1
    assert orders[0]["persona"] == "cora"
    assert orders[0]["text"] == "[team] Ada spoke to you. Read the chat and answer."


def test_without_a_name_the_word_goes_back_to_the_lead(host, ws):
    session = _start_team_chat(host, ws)
    _msg(ws, session, "assistant", "@Ben please look", 1, persona="ada")
    teams.after_turn(host, ws, session, "done")
    first = _take_orders(ws)
    assert first[0]["persona"] == "ben"
    _msg(ws, session, "user", first[0]["text"], 2)
    _msg(ws, session, "assistant", "I found nothing more.", 3, persona="ben")
    teams.after_turn(host, ws, session, "done")
    orders = _orders(ws)
    assert len(orders) == 1
    assert orders[0]["persona"] == "ada"
    assert orders[0]["text"] == "[team] Everybody named has answered. Go on or give the user the result."


def test_lead_without_a_name_ends_the_team_round(host, ws):
    session = _start_team_chat(host, ws)
    _msg(ws, session, "assistant", "Here is the result.", 1, persona="ada")
    teams.after_turn(host, ws, session, "done")
    assert _orders(ws) == []


def _say(host, ws, session, persona, text):
    """One answer; returns the order that follows, already spoken into the chat."""
    _msg(ws, session, "assistant", text, None, persona=persona)
    teams.after_turn(host, ws, session, "done")
    rows = _take_orders(ws)
    for row in rows:
        _msg(ws, session, "user", row["text"], None)
    return rows[0] if rows else None


def _last_question(ws, session):
    rows = [ev for ev in TraceStore(ws.traces).iter_events(session_id=session) if ev.type == "message"]
    return sorted(rows, key=lambda ev: ev.ts)[-1].metadata.get("question")


def test_at_the_limit_the_lead_checks_and_the_team_goes_on_without_the_person(host, ws):
    _team(ws, limit=2)
    session = _start_team_chat(host, ws)
    assert _say(host, ws, session, "ada", "@Ben please look")["persona"] == "ben"
    check = _say(host, ws, session, "ben", "Half of it is done. @Ada more?")
    assert check["persona"] == "ada" and check["text"].startswith(teams.CHECK)
    assert _last_question(ws, session) is None
    assert _say(host, ws, session, "ada", "@Ben the other half")["persona"] == "ben"


def test_a_lead_who_sees_no_progress_ends_the_team_at_the_check(host, ws):
    _team(ws, limit=2)
    session = _start_team_chat(host, ws)
    _say(host, ws, session, "ada", "@Ben please look")
    _say(host, ws, session, "ben", "@Ada again?")
    assert _say(host, ws, session, "ada", "That is it, one thing is open.") is None


def test_a_team_that_never_stops_gets_one_last_word(host, ws):
    _team(ws, limit=2)
    session = _start_team_chat(host, ws)
    speaker, said = "ada", 0
    while True:
        other = "Ben" if speaker == "ada" else "Ada"
        order = _say(host, ws, session, speaker, f"@{other} what do you think?")
        said += 1
        assert said < 20
        if order is None:
            break
        last = order
        speaker = order["persona"]
    assert last["text"].startswith(teams.LAST_WORD) and last["persona"] == "ada"
    assert said == 2 * teams.MAX_CHECKS + 1
    # The person can always go on.
    _msg(ws, session, "user", "Go on", None)
    assert _say(host, ws, session, "ada", "@Ben once more")["persona"] == "ben"


def test_names_with_umlauts_and_spaces_get_the_word(host, ws):
    _persona(ws, "joerg", name="Jörg Müller")
    _persona(ws, "jo", name="Jo")
    session = teams.start(host, ws, teams.for_chat(ws, ["jo", "joerg"]), "build it")["session"]
    for text in ("@Jörg Müller look", "well, @jörg, look", "@joerg."):
        assert teams.speaker_for(ws, session, text) == "joerg", text
    assert teams.speaker_for(ws, session, "mail a@joerg.test") == "jo"


def test_a_team_for_one_chat_needs_no_saved_team(host, ws):
    for pid in ("ada", "ben", "cora"):
        _persona(ws, pid)
    team_id = teams.for_chat(ws, ["ben", "ada"], how="Short answers.")
    session = teams.start(host, ws, team_id, "build it")["session"]
    assert _take_orders(ws)[0]["persona"] == "ben"
    assert teams.speaker_for(ws, session, "@Ada look") == "ada"
    brief = teams.brief(ws, session, "ben")
    assert "Ada / ada" in brief and "cora" not in brief and "Short answers." in brief
    with pytest.raises(ValueError, match="2 to 6"):
        teams.for_chat(ws, ["ada"])
    with pytest.raises(ValueError, match="ghost"):
        teams.for_chat(ws, ["ada", "ghost"])
    assert teams.load(ws, '{"members": 3}') is None


def test_enough_lets_the_lead_close_and_nobody_speaks_after(host, ws):
    _team(ws, limit=2)
    session = _start_team_chat(host, ws)
    _msg(ws, session, "assistant", "@Ben please look", 1, persona="ada")
    teams.after_turn(host, ws, session, "done")
    _take_orders(ws)
    _msg(ws, session, "user", "Enough", None)
    _msg(ws, session, "assistant", "Here it is. @Ben thank you", None, persona="ada")
    teams.after_turn(host, ws, session, "done")
    assert _orders(ws) == []
    # A restart in between is not a new word of the person.
    _msg(ws, session, "user", "[resume] Klanker restarted while you were working on this.", None)
    _msg(ws, session, "assistant", "The result. @Ben thank you", None, persona="ada")
    teams.after_turn(host, ws, session, "done")
    assert _orders(ws) == []


def test_a_failure_stops_the_team(host, ws):
    session = _start_team_chat(host, ws)
    _msg(ws, session, "assistant", "broken", 1, persona="ada",
         extra={"interrupted": "failed", "error": "boom"})
    teams.after_turn(host, ws, session, "done")
    assert _orders(ws) == []


def test_a_question_for_the_person_stops_the_team(host, ws):
    session = _start_team_chat(host, ws)
    question = {"question": "Which one?", "options": ["A", "B"]}
    _msg(ws, session, "assistant", "Which one?", 1, persona="ada", extra={"question": question})
    teams.after_turn(host, ws, session, "done")
    assert _orders(ws) == []


def test_a_person_message_drops_a_waiting_team_order(host, ws):
    session = _start_team_chat(host, ws)
    _msg(ws, session, "assistant", "@Ben please look", 1, persona="ada")
    teams.after_turn(host, ws, session, "done")
    assert len(_orders(ws)) == 1
    assert teams.prepare_turn(ws, session, "stop, I mean something else") == "ada"
    assert _orders(ws) == []


def test_brief_names_the_team_and_rules(host, ws):
    session = _start_team_chat(host, ws)
    text = teams.brief(ws, session, "ben")
    assert "Ben" in text
    assert "Ada" in text
    assert "lead" in text
    assert "Answer together, briefly." in text
    assert "@name" in text
    assert "whole chat" in text
    assert "writes files" in text or "writing" in text
    assert "You lead." in teams.brief(ws, session, "ada")
    assert "You lead." not in text


def test_synced_session_carries_team_and_hides_control_preview(host, ws):
    from klanker.msgsync import project_traces

    session = _start_team_chat(host, ws)
    _msg(ws, session, "user", "[team] Ada spoke to you. Read the chat and answer.", 1)
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        project_traces(conn, ws.dir, node="test-host", ws_id=str(ws.id))
    finally:
        conn.close()
    from agents_relay.storeproj import synced_sessions

    meta = (synced_sessions(ws).get("live") or {}).get(session) or {}
    assert meta.get("team") == "crew"
    assert meta.get("title") == "build it"
    assert not str(meta.get("last_message") or "").startswith("[team] ")


class _FakeHandler:
    relay_secret = ""

    def __init__(self, body):
        self.body = body
        self.sent = None
        self.error = None

    def _read_json(self):
        return self.body

    def _write_json(self, row, status):
        self.sent = (row, status)

    def send_error(self, status, text=""):
        self.error = (status, text)


def test_team_persona_post_route_validates_and_keeps_team_object(host, ws, monkeypatch):
    for pid in ("ada", "ben"):
        _persona(ws, pid)
    import klanker.mgmt as mgmt

    import agents_relay.http_adapter as relay_http

    monkeypatch.setattr(relay_http, "_check_secret", lambda h, secret, query: True)
    monkeypatch.setattr(mgmt, "_resolve_ws", lambda ref: ws)
    h = _FakeHandler({
        "id": "crew2",
        "name": "Crew Two",
        "role": "specialist",
        "system_append": "Work as one.",
        "team": {"members": ["ada", "ben"], "lead": "ada", "limit": 3},
    })
    # A valid team goes on to the ordinary persona route, body included.
    assert teams.persona_route(h, "POST", "/v1/workspaces/w1/personas", {}) is False
    assert h.error is None
    from agents_relay.workspaces import create_persona

    create_persona(ws, "crew2", h._klanker_unread_body)
    assert teams.load(ws, "crew2")["team"]["limit"] == 3


def test_team_persona_post_route_refuses_a_bad_limit(host, ws, monkeypatch):
    for pid in ("ada", "ben"):
        _persona(ws, pid)
    import klanker.mgmt as mgmt

    import agents_relay.http_adapter as relay_http

    monkeypatch.setattr(relay_http, "_check_secret", lambda h, secret, query: True)
    monkeypatch.setattr(mgmt, "_resolve_ws", lambda ref: ws)
    h = _FakeHandler({
        "id": "badcrew",
        "role": "specialist",
        "team": {"members": ["ada", "ben"], "lead": "ada", "limit": 99},
    })
    assert teams.persona_route(h, "POST", "/v1/workspaces/w1/personas", {}) is True
    assert h.sent is None
    assert h.error[0] == 400
    assert "limit" in h.error[1]
    assert teams.load(ws, "badcrew") is None


def test_turn_team_env_marks_speaker(host, ws, monkeypatch):
    from klanker import turn

    session = _start_team_chat(host, ws)
    monkeypatch.delenv("AGENTS_TEAM_CHAT", raising=False)
    monkeypatch.delenv("AGENTS_PERSONA", raising=False)
    monkeypatch.delenv("AGENTS_TEAM_BRIEF", raising=False)
    turn.apply_team_env(ws, ["--session", session, "--persona", "ben"])
    import os

    assert os.environ["AGENTS_TEAM_CHAT"] == "1"
    assert os.environ["AGENTS_PERSONA"] == "ben"
    assert "team chat" in os.environ["AGENTS_TEAM_BRIEF"]


def test_builtin_rows_are_marked_and_teams_are_not_specialists(host, ws):
    from klanker import staff
    from klanker.specialists import list_specialist_rows

    _team(ws)
    staff.ensure_builtin(ws, "helper")
    rows = list_specialist_rows(ws)
    helper = next(row for row in rows if row["id"] == "helper")
    assert helper["builtin"] is True
    assert all(row["id"] != "crew" for row in rows)


def test_a_team_stays_a_team_when_the_start_cleans_up_agent_roles(host):
    from agents_workspace.userplane import ensure_specialist_roles

    ws = host.workspace("w1")
    tid = _team(ws)
    ensure_specialist_roles(ws)
    row = teams.load(ws, tid)
    assert row and teams.valid(row, ws) == ""
    assert teams.load(ws, "ada") is None


def test_a_team_that_can_not_start_says_so_in_its_own_chat(host, ws):
    session = teams.start(host, ws, _team(ws), "build it")["session"]
    assert chat_orders.deliver_due(host, lambda *_a: 400) == 0
    said = [event for event in TraceStore(traces_dir=ws.traces).iter_events()
            if "could not be started" in str((event.metadata or {}).get("content"))]
    assert [event.session for event in said] == [session]
