"""Messages into visible helper jobs."""
import json

import pytest
from agents_workspace import Host

from klanker import delegation, job_results, jobs


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    row = Host.from_env()
    row.create("w1")
    return row


@pytest.fixture
def ws(host):
    return host.workspace("w1")


def _job(ws, status="running"):
    jobs.register_job(
        ws,
        "task-1",
        mission_id="m1",
        specialist_id="coder",
        title="first round",
        persona="coder",
        session_id="a2a-room",
        mode="background",
        status="running",
    )
    jobs.progress_job(ws, "task-1", turn_entry={
        "kind": "order", "session": "ses_origin", "text": "first round",
    })
    if status in jobs.TERMINAL_JOB_STATUSES:
        jobs.finish_job(ws, "task-1", status=status, turn_entry={
            "kind": "result", "status": status, "text": "first answer",
        })
    return jobs.supervisor_for(ws).get_run("task-1")


def test_message_to_finished_job_continues_with_its_memory(ws, monkeypatch):
    _job(ws, status="done")
    calls = []

    def fake_delegate(ws_arg, conn, **kwargs):
        calls.append((ws_arg, kwargs))
        return {"task_id": "task-2", "message_id": "msg-2"}

    monkeypatch.setattr(delegation, "delegate_task", fake_delegate)
    out = jobs.message_job(ws, "task-1", "one more thing")
    assert out == {"ok": True, "job_id": "task-1", "queued": False}
    assert calls[0][0] is ws
    assert calls[0][1]["continue_task"] == "task-1"
    assert calls[0][1]["task_brief"] == "one more thing"
    assert calls[0][1]["specialist"] == "coder"
    assert calls[0][1]["origin_session"] == "ses_origin"


def test_message_to_running_job_is_queued(ws):
    _job(ws, status="running")
    out = jobs.message_job(ws, "task-1", "next instruction")
    assert out == {"ok": True, "job_id": "task-1", "queued": True}
    assert jobs.pending_messages(ws, "task-1") == ["next instruction"]


def test_queued_message_goes_in_before_the_result_is_reported(host, ws, monkeypatch):
    _job(ws, status="done")
    jobs.queue_message(ws, "task-1", "next instruction")
    job_results.remember_origin(ws, "task-1", {
        "session": "ses_origin",
        "workspace": "w1",
        "persona": "default",
        "user_id": "u1",
    })
    calls = []

    def fake_delegate(ws_arg, conn, **kwargs):
        calls.append(kwargs)
        return {"task_id": "task-2", "message_id": "msg-2"}

    sent = []
    monkeypatch.setattr(delegation, "delegate_task", fake_delegate)
    assert job_results.deliver_ready(host, lambda origin, text: sent.append((origin, text)) or 200) == 0
    assert len(calls) == 1
    assert calls[0]["continue_task"] == "task-1"
    assert calls[0]["task_brief"] == "next instruction"
    assert calls[0]["origin_session"] == "ses_origin"
    assert sent == []
    assert jobs.pending_messages(ws, "task-1") == []
    assert not (ws.relay_state / "runs" / "task-1" / "origin.json").exists()
    assert (ws.relay_state / "runs" / "task-2" / "origin.json").exists()


def test_the_chat_hears_what_the_person_wrote_to_its_helper(host, ws, monkeypatch):
    _job(ws, status="done")
    jobs.queue_message(ws, "task-1", "only five rules")
    job_results.remember_origin(ws, "task-1", {"session": "ses_origin", "workspace": "w1"})

    def fake_delegate(ws_arg, conn, **kwargs):
        jobs.register_job(ws, "task-2", specialist_id="coder", title="only five rules", session_id="a2a-room")
        jobs.finish_job(ws, "task-2", status="done", turn_entry={
            "kind": "result", "status": "done", "text": "five rules"})
        return {"task_id": "task-2"}

    sent = []
    monkeypatch.setattr(delegation, "delegate_task", fake_delegate)
    send = lambda origin, text: sent.append(text) or 200  # noqa: E731
    assert job_results.deliver_ready(host, send) == 0
    assert job_results.deliver_ready(host, send) == 1
    assert '"person_wrote": "only five rules"' in sent[0]
