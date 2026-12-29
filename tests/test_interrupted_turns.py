from __future__ import annotations

import json
import threading
import time
from types import SimpleNamespace

import pytest

from klanker import interrupted_turns as it


@pytest.fixture()
def run_env(tmp_path, monkeypatch):
    from agents_relay.run_journal import RunJournal
    from agents_relay.run_supervisor import RunSupervisor
    from agents_traces.store import TraceStore

    monkeypatch.setattr(it, "_shutting_down", threading.Event())
    ws = SimpleNamespace(id="alpha", traces=str(tmp_path / "traces"), relay_state=tmp_path / "relay")
    monkeypatch.setattr(it, "_workspace", lambda ref: ws)
    runs = tmp_path / "relay" / "runs"
    journal, supervisor = RunJournal(runs), RunSupervisor(runs)
    entry = {"journal": journal, "supervisor": supervisor,
             "meta": {"session": "s1", "workspace": "alpha", "persona": "default", "mode": "interactive"}}
    supervisor.register("r1", pid=0, ws_id="alpha", session_id="s1")
    it.remember("r1", entry, SimpleNamespace(message="bau das"), {"turn_mode": "ask", "actor": {"x": 1}})

    def messages():
        return [
            (ev.metadata["role"], ev.metadata["content"], ev.metadata.get("interrupted"))
            for ev in TraceStore(traces_dir=tmp_path / "traces").iter_events(session_id="s1")
            if ev.type == "message"
        ]

    yield SimpleNamespace(ws=ws, entry=entry, journal=journal, messages=messages,
                          host=SimpleNamespace(list_workspaces=lambda: [ws]),
                          request=runs / "r1" / "request.json")
    journal.close()


def _say(env, text):
    env.journal.append("r1", "delta", {"type": "delta", "text": text})


def test_stopped_turn_keeps_question_and_partial_answer(run_env):
    _say(run_env, "Teil ")
    _say(run_env, "eins")
    it.settle("r1", run_env.entry, status="canceled")
    assert run_env.messages() == [
        ("user", "bau das", None), ("assistant", "Teil eins\n\n[interrupted]", "stopped")]
    assert not run_env.request.exists()


def test_finished_turn_records_nothing(run_env):
    it.settle("r1", run_env.entry, status="done")
    assert run_env.messages() == []
    assert not run_env.request.exists()


def test_answered_turn_is_not_answered_twice(run_env):
    from agents_traces.assemble import record_message
    from agents_traces.store import TraceStore

    store = TraceStore(traces_dir=run_env.ws.traces)
    record_message("s1", "user", "bau das", store=store)
    record_message("s1", "assistant", "fertig", store=store)
    it.settle("r1", run_env.entry, status="failed")
    assert [row[1] for row in run_env.messages()] == ["bau das", "fertig"]


def test_restart_records_and_continues_once(run_env, monkeypatch):
    sent = []
    monkeypatch.setattr(it, "_resume", lambda request, base_url, token: sent.append(request))
    _say(run_env, "halb")
    it.note_shutdown()
    it.settle("r1", run_env.entry, status="canceled")
    assert run_env.messages() == [], "a dying server leaves the turn to the next one"
    assert it.recover_on_boot(run_env.host, base_url="http://x", token="") == 1
    assert it.recover_on_boot(run_env.host, base_url="http://x", token="") == 0
    assert run_env.messages()[-1] == ("assistant", "halb\n\n[interrupted]", "restart")
    assert sent[0]["session"] == "s1" and sent[0]["turn_mode"] == "ask" and "actor" not in sent[0]


@pytest.mark.parametrize("change", [
    {"started_at": time.time() - it.RESUME_WINDOW_SEC - 60},
    {"text": it.RESUME_TEXT},
])
def test_old_or_already_continued_turns_are_only_recorded(run_env, monkeypatch, change):
    monkeypatch.setattr(it, "_resume", lambda *a: pytest.fail("must not continue"))
    row = json.loads(run_env.request.read_text("utf-8"))
    run_env.request.write_text(json.dumps({**row, **change}), "utf-8")
    assert it.recover_on_boot(run_env.host, base_url="http://x", token="") == 0
    assert run_env.messages()[-1][2] == "restart"


def test_surviving_worker_is_left_alone(run_env, monkeypatch):
    import os

    monkeypatch.setattr(it, "_resume", lambda *a: pytest.fail("must not continue"))
    run_env.entry["supervisor"].update_pid("r1", os.getpid())
    assert it.recover_on_boot(run_env.host, base_url="http://x", token="") == 0
    assert run_env.request.exists() and run_env.messages() == []


def test_own_api_is_called_with_the_relay_secret(tmp_path, monkeypatch):
    from klanker.serve_boot import local_api

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    monkeypatch.setenv("RELAY_WEB_TOKEN", "for-the-browser")
    monkeypatch.setenv("RELAY_SECRET", "for-the-api")
    assert local_api(8787) == {"base_url": "http://127.0.0.1:8787", "token": "for-the-api"}
    monkeypatch.delenv("RELAY_SECRET")
    assert local_api(8787)["token"] == "for-the-browser"


def _hit_limit(env, resets_in, text="Limit reached"):
    env.journal.append("r1", "usage_limit", {
        "type": "usage_limit", "text": text, "resets_at": time.time() + resets_in if resets_in else 0})
    it.settle("r1", env.entry, status="done")


def _again(env, text):
    it.remember("r1", env.entry, SimpleNamespace(message=text), {})


def test_a_limit_is_kept_and_the_chat_goes_on_when_it_is_over(run_env, monkeypatch):
    _say(run_env, "halb")
    _hit_limit(run_env, 600)
    assert run_env.messages()[-1] == ("assistant", "halb\n\n[interrupted]", "limit")
    due = it.waiting_until(run_env.ws, "s1")
    assert 600 <= due - time.time() <= 660
    sent = []
    send = lambda request, text: sent.append((request["session"], request["turn_mode"], text)) or 409
    assert it.continue_due(run_env.host, send) == 0 and sent == []
    monkeypatch.setattr(it.time, "time", lambda now=due + 1: now)
    assert it.continue_due(run_env.host, send) == 0, "a busy chat is asked again"
    assert it.continue_due(run_env.host, lambda *a: (send(*a), _again(run_env, it.LIMIT_TEXT), 200)[2]) == 1
    assert sent[-1] == ("s1", "ask", it.LIMIT_TEXT)
    assert it.continue_due(run_env.host, send) == 0, "once is enough"


@pytest.mark.parametrize("resets_in", [0, 3 * 24 * 3600])
def test_without_a_near_end_only_the_person_goes_on(run_env, resets_in):
    _hit_limit(run_env, resets_in)
    assert run_env.messages()[-1][2] == "limit"
    assert it.waiting_until(run_env.ws, "s1") == 0


def test_a_new_message_or_a_no_ends_the_waiting(run_env):
    for end in (lambda: _again(run_env, "etwas anderes"), lambda: it.stop_waiting(run_env.ws, "s1")):
        _again(run_env, "bau das")
        _hit_limit(run_env, 600)
        assert it.waiting_until(run_env.ws, "s1")
        end()
        assert it.waiting_until(run_env.ws, "s1") == 0


def test_a_limit_that_never_ends_is_not_asked_forever(run_env):
    text, rounds = "bau das", 0
    while rounds < 20:
        _again(run_env, text)
        _hit_limit(run_env, 60)
        if not it.waiting_until(run_env.ws, "s1"):
            break
        text, rounds = it.LIMIT_TEXT, rounds + 1
    assert rounds == it.LIMIT_TRIES


def test_an_answer_the_agent_stored_itself_still_waits(run_env):
    from agents_traces.assemble import record_message
    from agents_traces.store import TraceStore

    store = TraceStore(traces_dir=run_env.ws.traces)
    record_message("s1", "user", "bau das", store=store)
    record_message("s1", "assistant", "halb", store=store, metadata_extra={"interrupted": "limit"})
    _hit_limit(run_env, 600)
    assert [row[1] for row in run_env.messages()] == ["bau das", "halb"]
    assert it.waiting_until(run_env.ws, "s1")
