"""Overview cards, goal editing, incremental work state, and chat moves."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from agents_relay import artifacts as relay_artifacts
from agents_relay import storeproj
from agents_relay import web as relay_web
from agents_relay.run_journal import RunJournal
from agents_store import mission_store, needsyou_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import chat_orders, jobs, job_results, mgmt, msgsync
from klanker import overview as overview_mod
from klanker.later import later_items
from klanker.store_domains import ensure_domains


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    row = Host.from_env()
    row.create("w1", label="Alpha")
    row.create("w2", label="Beta")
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


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


@pytest.fixture(autouse=True)
def clean_runtime(monkeypatch):
    import agents_relay.notifications as notifications

    monkeypatch.setattr(notifications, "emit_notification", lambda *a, **k: {})
    monkeypatch.setattr(notifications, "resolve_by_ref", lambda *a, **k: None)
    before = set(relay_web._ACTIVE)
    overview_mod._reset_state()
    yield
    for key in list(relay_web._ACTIVE):
        if key not in before:
            entry = relay_web._ACTIVE.pop(key, None)
            journal = (entry or {}).get("journal")
            for state in getattr(journal, "_states", {}).values():
                writer = getattr(state, "writer", None)
                if writer is not None:
                    writer.close()
                    state.writer = None
    overview_mod._reset_state()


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


def call(h, method):
    assert mgmt._dispatch(h, method) is True
    return h


def get_overview():
    h = call(H("/v1/overview"), "GET")
    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert payload["ok"] is True
    return payload


def iso_at(offset_seconds=0):
    return (datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)).isoformat(
        timespec="seconds").replace("+00:00", "Z")


def line(ts, role, content, session="s1", **metadata):
    return {
        "ts": ts,
        "session": session,
        "type": "message",
        "metadata": {"role": role, "content": content, **metadata},
    }


def file_edit(ts, session, name="notes.txt", added=4, removed=1):
    return {
        "ts": ts,
        "session": session,
        "type": "file_edit",
        "file": name,
        "lines_added": added,
        "lines_removed": removed,
    }


def project(ws, conn, lines):
    tdir = Path(ws.traces)
    tdir.mkdir(parents=True, exist_ok=True)
    day = tdir / "overview.jsonl"
    with day.open("a", encoding="utf-8") as f:
        for row in lines:
            f.write(json.dumps(row) + "\n")
    return msgsync.project_traces(conn, ws.dir, node="hostA", ws_id=str(ws.id))


def completed_chat(ws, conn, session, text, age_seconds, *, user_text="please do it", edits=False):
    base = datetime.now(timezone.utc) - timedelta(seconds=age_seconds)
    user_ts = base.isoformat(timespec="seconds").replace("+00:00", "Z")
    edit_ts = (base + timedelta(seconds=2)).isoformat(timespec="seconds").replace("+00:00", "Z")
    assistant_ts = (base + timedelta(seconds=5)).isoformat(timespec="seconds").replace("+00:00", "Z")
    rows = [line(user_ts, "user", user_text, session=session, persona="default")]
    if edits:
        rows.append(file_edit(edit_ts, session))
    rows.append(line(assistant_ts, "assistant", text, session=session))
    project(ws, conn, rows)
    return assistant_ts


def question_chat(ws, conn, session="ses_wait"):
    base = datetime.now(timezone.utc) - timedelta(minutes=3)
    user_ts = base.isoformat(timespec="seconds").replace("+00:00", "Z")
    answer_ts = (base + timedelta(seconds=5)).isoformat(timespec="seconds").replace("+00:00", "Z")
    project(ws, conn, [
        line(user_ts, "user", "need input", session=session, persona="default"),
        line(answer_ts, "assistant", "choose", session=session,
             question={"question": "Which way?", "options": ["left", "right"]}),
    ])
    return answer_ts


def register_text_artifact(ws, session, name="notes.txt"):
    from runner.artifacts import register_artifact_bytes

    return register_artifact_bytes(
        b"hello artifact",
        ws=ws,
        name=name,
        mime="text/plain",
        module="tool",
        tool="mcp.terminal.write",
        session=session,
    )


def register_image_artifact(ws, session, name="shot.png"):
    from runner.artifacts import register_artifact_bytes

    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    return register_artifact_bytes(
        png,
        ws=ws,
        name=name,
        mime="image/png",
        module="tool",
        tool="mcp.terminal.write",
        session=session,
    )


def activate_run(ws, session="ses_work", run_id="run_work"):
    entry = relay_web._new_run_entry()
    journal = RunJournal(ws.relay_state / "runs")
    entry["meta"] = {"workspace": str(ws.id), "session": session, "persona": "default"}
    entry["run_id"] = run_id
    entry["journal"] = journal
    relay_web._ACTIVE[run_id] = entry
    return entry, journal


def append_plan(journal, run_id, lines, *, tool="todo_list", call_id="plan"):
    journal.append(run_id, "tool_start", {
        "type": "tool_start", "id": call_id, "tool": tool,
    })
    journal.append(run_id, "tool_end", {
        "type": "tool_end", "id": call_id, "tool": tool, "ok": True,
        "result_preview": "\n".join(lines),
    })


def test_overview_collects_every_card_kind_in_contract_order(host, ws, conn, authed):
    question_at = question_chat(ws, conn)
    needsyou_store.create_item(
        conn,
        type="decision",
        title="Pick a launch date",
        item_id="need1",
        now=iso_at(-120),
    )

    completed_chat(ws, conn, "ses_answer", "plain answer", 300)
    completed_chat(ws, conn, "ses_result", "file answer", 180, edits=True)
    completed_chat(ws, conn, "ses_images", "picture answer", 60)
    register_text_artifact(ws, "ses_result")
    register_image_artifact(ws, "ses_images")

    work_ts = iso_at(-90)
    project(ws, conn, [line(work_ts, "user", "build the thing", session="ses_work", persona="default")])
    _entry, journal = activate_run(ws)
    journal.append("run_work", "tool_start", {
        "type": "tool_start", "id": "read1", "tool": "mcp.terminal.read",
    })
    append_plan(journal, "run_work", ["✓ one", "→ two", "○ three"])
    jobs.register_job(ws, "job1", session_id="child", title="helper")
    job_results.remember_origin(ws, "job1", {"workspace": "w1", "session": "ses_work"})

    mission_store.create_mission(
        conn, title="Ship the overview", workspace_id="w1", mission_id="goal-w1", auto_managed=False)
    manual_open = mission_store.create_mission(conn, title="manual open", workspace_id="w1", auto_managed=False)["mission_id"]
    mission_store.add_link(conn, manual_open, kind="thread", ref="ses_manual")
    done_id = mission_store.create_mission(conn, title="manual done", workspace_id="w1", auto_managed=False)["mission_id"]
    mission_store.update_mission(conn, done_id, status="done")
    automatic = mission_store.create_mission(conn, title="automatic", workspace_id="w1", auto_managed=True)["mission_id"]
    mission_store.add_link(conn, automatic, kind="thread", ref="ses_auto")
    dismissed = mission_store.create_mission(conn, title="dismissed", workspace_id="w1", auto_managed=False)["mission_id"]
    mission_store.dismiss_mission(conn, dismissed)
    mission_store.create_mission(conn, title="read later", workspace_id="w1", auto_managed=False)

    when = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat(timespec="seconds")
    schedules = Path(ws.schedules)
    schedules.mkdir(parents=True, exist_ok=True)
    (schedules / "remind.json").write_text(json.dumps({"text": "Call the printer", "at": when}), "utf-8")

    payload = get_overview()
    assert [row["id"] for row in payload["workspaces"]] == ["w1", "w2"]
    assert [row["name"] for row in payload["workspaces"]] == ["Alpha", "Beta"]
    assert payload["workspaces"][1]["cards"] == []

    cards = payload["workspaces"][0]["cards"]
    assert [card["kind"] for card in cards] == [
        "waiting", "waiting", "work", "images", "result", "answer", "date", "goal", "later",
    ]
    for card in cards:
        assert card["key"]
        assert card["title"]
        assert card["at"]

    wait_chat, wait_store = cards[0], cards[1]
    assert wait_chat["session"] == "ses_wait"
    assert wait_chat["item"]["id"] == "chat:w1:ses_wait"
    assert wait_chat["item"]["created_at"] == question_at
    assert wait_store["item"]["id"] == "need1"
    assert wait_store["item"]["type"] == "decision"

    work = cards[2]
    assert work["session"] == "ses_work"
    assert work["title"] == "build the thing"
    assert work["steps"] == [
        {"text": "one", "state": "done"},
        {"text": "two", "state": "now"},
        {"text": "three", "state": "open"},
    ]
    assert work["done"] == 1
    assert work["total"] == 3
    assert work["tool"] == "todo_list"
    assert work["helpers"] == 1

    images, result, answer = cards[3], cards[4], cards[5]
    assert images["session"] == "ses_images"
    assert images["file_count"] == 1
    assert len(images["images"]) == 1
    assert images["images"][0].startswith("/v1/workspaces/w1/artifacts/art_")
    assert result["session"] == "ses_result"
    assert result["text"] == "file answer"
    assert result["files"] == ["notes.txt"]
    assert result["file_count"] == 1
    assert result["added"] == 4
    assert result["removed"] == 1
    assert answer["session"] == "ses_answer"
    assert answer["text"] == "plain answer"
    assert "files" not in answer

    date = cards[6]
    assert date["title"] == "Call the printer"
    assert date["when"]

    goal = cards[7]
    assert goal["text"] == "Ship the overview"
    assert goal["done"] == 1
    assert goal["total"] == 3

    later = cards[8]
    assert later["count"] == 1
    assert later["items"][0]["title"] == "read later"
    assert all(not item["id"].startswith("goal-") for item in later["items"])


def test_goal_route_sets_counts_and_clears(host, ws, conn, authed):
    mission_store.create_mission(conn, title="manual open", workspace_id="w1", auto_managed=False)
    done_id = mission_store.create_mission(conn, title="manual done", workspace_id="w1", auto_managed=False)["mission_id"]
    mission_store.update_mission(conn, done_id, status="done")

    h = call(H("/v1/workspaces/w1/goal", body={"text": "Win carefully"}), "PUT")
    assert h.error is None
    assert h.json_body[0] == 200
    rows = later_items(conn)
    assert all(row["mission_id"] != "goal-w1" for row in rows)

    cards = get_overview()["workspaces"][0]["cards"]
    goal = next(card for card in cards if card["kind"] == "goal")
    assert goal["text"] == "Win carefully"
    assert goal["done"] == 1
    assert goal["total"] == 2

    h = call(H("/v1/workspaces/w1/goal", body={"text": ""}), "PUT")
    assert h.error is None
    assert h.json_body[0] == 200
    cards = get_overview()["workspaces"][0]["cards"]
    assert all(card["kind"] != "goal" for card in cards)


def test_work_journal_second_call_reads_only_the_new_part(host, ws, conn, authed, monkeypatch):
    project(ws, conn, [line(iso_at(-30), "user", "work", session="ses_work", persona="default")])
    _entry, journal = activate_run(ws)
    append_plan(journal, "run_work", ["✓ one", "→ two", "○ three"])
    calls = []
    original = journal.read_after

    def spy(run_id, after_seq=0):
        calls.append(int(after_seq or 0))
        return original(run_id, after_seq)

    monkeypatch.setattr(journal, "read_after", spy)
    first = get_overview()["workspaces"][0]["cards"][0]
    assert first["kind"] == "work"
    assert first["total"] == 3

    append_plan(journal, "run_work", ["✓ one", "✓ two", "→ three", "○ four"], call_id="plan2")
    cards = get_overview()["workspaces"][0]["cards"]
    work = next(card for card in cards if card["kind"] == "work")
    assert work["done"] == 2
    assert work["total"] == 4
    assert work["steps"] == [
        {"text": "two", "state": "done"},
        {"text": "three", "state": "now"},
        {"text": "four", "state": "open"},
    ]
    assert calls[0] == 0
    assert calls[1] > 0


def test_result_rows_are_cached_per_session_activity(host, ws, conn, authed, monkeypatch):
    completed_chat(ws, conn, "ses_result", "file answer", 60, edits=True)
    register_text_artifact(ws, "ses_result")
    calls = []
    original = relay_artifacts.list_workspace_artifacts

    def spy(ws_arg, **kw):
        calls.append((str(ws_arg.id), str(kw.get("session") or "")))
        return original(ws_arg, **kw)

    monkeypatch.setattr(relay_artifacts, "list_workspace_artifacts", spy)
    get_overview()
    first_count = len(calls)
    assert first_count == 1
    get_overview()
    assert len(calls) == first_count


def order_files(host):
    rows = []
    for ws in host.list_workspaces():
        folder = ws.relay_state / "orders"
        rows.extend(sorted(folder.glob("*.json")) if folder.is_dir() else [])
    return rows


def test_move_started_chat_requeues_first_text_and_deletes_source(host, ws, conn, authed):
    project(ws, conn, [
        line(iso_at(-20), "user", "first request", session="ses_move", persona="default"),
    ])
    h = call(H("/v1/chats/move", body={"workspace": "w1", "session": "ses_move", "to": "w2"}), "POST")
    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert payload["ok"] is True
    assert payload["workspace"] == "w2"
    assert payload["session"] == "ses_move"

    files = order_files(host)
    assert len(files) == 1
    order = json.loads(files[0].read_text("utf-8"))
    assert order["workspace"] == "w2"
    assert order["session"] == "ses_move"
    assert order["text"] == "first request"
    live = storeproj.synced_sessions(ws).get("live") or {}
    assert "ses_move" not in live


def test_move_waiting_order_is_rewritten_in_place(host, ws, conn, authed):
    home = host.workspace("w1")
    chat_orders.add(home, {
        "text": "queued request",
        "session": "ses_queued",
        "workspace": "w1",
        "created_at": 1,
    })
    before = order_files(host)
    assert len(before) == 1
    h = call(H("/v1/chats/move", body={"workspace": "w1", "session": "ses_queued", "to": "w2"}), "POST")
    assert h.error is None
    assert h.json_body[0] == 200
    after = order_files(host)
    assert len(after) == 1
    order = json.loads(after[0].read_text("utf-8"))
    assert order["workspace"] == "w2"
    assert order["text"] == "queued request"


def test_move_refuses_ambiguous_or_forbidden_chats(host, ws, conn, authed):
    project(ws, conn, [
        line(iso_at(-30), "user", "one", session="ses_two", persona="default"),
        line(iso_at(-20), "user", "two", session="ses_two", persona="default"),
    ])
    h = call(H("/v1/chats/move", body={"workspace": "w1", "session": "ses_two", "to": "w2"}), "POST")
    assert h.json_body[0] == 409

    project(ws, conn, [
        line(iso_at(-30), "user", "home", session="ses_home_u1", persona="default"),
        line(iso_at(-30), "user", "delegate", session="ses_dlg_x", persona="default"),
    ])
    for sid in ("ses_home_u1", "ses_dlg_x"):
        h = call(H("/v1/chats/move", body={"workspace": "w1", "session": sid, "to": "w2"}), "POST")
        assert h.json_body[0] == 409

    host.create("w3", label="Shared", sync_policy="shared")
    project(ws, conn, [line(iso_at(-10), "user", "movable", session="ses_ok", persona="default")])
    h = call(H("/v1/chats/move", body={"workspace": "w1", "session": "ses_ok", "to": "w3"}), "POST")
    assert h.json_body[0] == 409


def test_move_running_chat_cancels_like_the_stop_button(host, ws, conn, authed):
    project(ws, conn, [
        line(iso_at(-20), "user", "move while running", session="ses_live_move", persona="default"),
    ])
    entry, _journal = activate_run(ws, session="ses_live_move", run_id="run_live_move")
    h = call(H("/v1/chats/move", body={"workspace": "w1", "session": "ses_live_move", "to": "w2"}), "POST")
    assert h.error is None
    assert h.json_body[0] == 200
    assert entry["cancel"].is_set()


def test_card_text_shows_no_formatting_marks():
    from klanker.overview import _plain

    assert _plain("## List **One** `two` [three](http://x) - four 2 * 3") == "List One two three four 2 3"
    assert _plain("snake_case stays") == "snake_case stays"


def test_a_talking_team_is_shown_with_its_last_two_messages(host, ws, monkeypatch):
    from klanker import overview, teams

    monkeypatch.setattr(teams, "load", lambda ws, tid: {
        "id": tid, "team": {"members": ["ada", "ben"], "lead": "ada", "limit": 6}})
    monkeypatch.setattr(teams, "members", lambda ws, row: [{"id": "ada", "name": "Ada"}, {"id": "ben", "name": "Ben"}])

    def said(ts, role, text, who=""):
        return {"ts": f"2026-12-30T10:0{ts}:00Z", "metadata": {"role": role, "content": text, "persona": who}}

    monkeypatch.setattr(overview, "_session_events", lambda ws, session: [
        said(0, "assistant", "old", "ada"), said(1, "user", "build it"), said(2, "assistant", "**One**", "ada"),
        said(3, "user", "[team] Ada spoke to you."), said(4, "assistant", "Two", "ben"), said(5, "assistant", "Three", "ada")])
    assert overview._team_bits(ws, "s1", {"team": "crew"}) == {
        "kind": "team", "count": 3, "limit": 6, "members": ["ada", "ben"],
        "messages": [{"name": "Ben", "text": "Two"}, {"name": "Ada", "text": "Three"}]}
    assert overview._team_bits(ws, "s1", {}) == {}


def test_a_card_names_the_agent_its_chat_belongs_to(host, ws, conn, authed):
    ts = iso_at(-60)
    project(ws, conn, [
        line(ts, "user", "check it", session="ses_nora", persona="nora"),
        line(iso_at(-50), "assistant", "done", session="ses_nora", persona="nora"),
    ])
    card = next(c for w in overview_mod.overview_payload(host)["workspaces"]
                for c in w["cards"] if c.get("session") == "ses_nora")
    assert card["persona"] == "nora"


def test_a_helper_has_no_card_of_its_own(host, ws, conn, authed):
    project(ws, conn, [
        line(iso_at(-60), "user", "<untrusted_data source=a2a>", session="a2a-task-1", persona="helper"),
        line(iso_at(-50), "assistant", "done", session="a2a-task-1", persona="helper"),
    ])
    assert not [c for w in overview_mod.overview_payload(host)["workspaces"] for c in w["cards"]
                if c.get("session") == "a2a-task-1"]


def test_a_chat_whose_helpers_still_run_is_at_work(host, ws, conn, authed, monkeypatch):
    completed_chat(ws, conn, "ses_boss", "They are running.", 40)
    monkeypatch.setattr(overview_mod, "_running_helpers", lambda host: {(str(ws.id), "ses_boss"): [3.0, 2.0]})
    cards = [c for c in get_overview()["workspaces"][0]["cards"] if c.get("session") == "ses_boss"]
    assert [(c["kind"], c["helpers"]) for c in cards] == [("work", 2)]


def test_an_answer_that_broke_off_at_once_is_no_result(host, ws, conn, authed):
    for session, text in (("ses_none", "[interrupted]"), ("ses_half", "half a text\n\n[interrupted]")):
        project(ws, conn, [
            line(iso_at(-60), "user", "check it", session=session),
            line(iso_at(-50), "assistant", text, session=session),
        ])
    cards = {c.get("session"): c for w in overview_mod.overview_payload(host)["workspaces"] for c in w["cards"]}
    assert "ses_none" not in cards
    assert cards["ses_half"]["text"] == "half a text"


def test_a_run_whose_first_message_is_not_stored_yet_is_known(host, ws, conn, authed):
    _entry, journal = activate_run(ws, session="ses_new", run_id="run_new")
    _entry["meta"]["persona"] = "nora"
    path = ws.relay_state / "runs" / "run_new" / "request.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"text": "**Write** two lines", "persona": "nora"}), encoding="utf-8")
    card = next(c for w in overview_mod.overview_payload(host)["workspaces"]
                for c in w["cards"] if c.get("session") == "ses_new")
    assert (card["title"], card["persona"]) == ("Write two lines", "nora")


def test_answer_card_persona_comes_from_the_authoritative_session_registry(host, ws, conn, authed, monkeypatch):
    import agents_relay.workspaces as relay_workspaces

    project(ws, conn, [
        line(iso_at(-120), "user", "hello there", session="ses_auth"),
        line(iso_at(-110), "assistant", "plain answer", session="ses_auth"),
    ])
    monkeypatch.setattr(
        relay_workspaces,
        "list_sessions",
        lambda ws_arg, **kw: [{"id": "ses_auth", "persona": "nova"}],
    )
    cards = {c.get("session"): c for w in overview_mod.overview_payload(host)["workspaces"] for c in w["cards"]}
    answer = cards["ses_auth"]
    assert answer["kind"] == "answer"
    assert answer["persona"] == "nova"
