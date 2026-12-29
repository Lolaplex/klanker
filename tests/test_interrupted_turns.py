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
