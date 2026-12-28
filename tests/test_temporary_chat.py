"""What a temporary chat may not leave behind on the Klanker side."""
from __future__ import annotations

import json
import threading
from types import SimpleNamespace

import pytest

from klanker import fast_turn, remote_dispatch, turn, turn_modes
from klanker.session import session_bind_gate

SID = "ses_tmpabc12345"


@pytest.fixture
def temporary(monkeypatch):
    monkeypatch.setenv("AGENTS_TEMPORARY", "1")
    monkeypatch.setenv("AGENTS_APPROVAL_RULES", "")
    monkeypatch.delenv("AGENTS_JOB_TASK_ID", raising=False)


def test_tools_that_keep_something_are_denied(temporary):
    import os

    from runner.approval_policy import load_rules, strongest_rule

    turn_modes.apply_temporary_policy()
    assert json.loads(os.environ["AGENTS_APPROVAL_RULES"])
    rules = load_rules()
    for name in ("mcp.memory.add", "mcp.schedule.add", "specialist.delegate"):
        assert strongest_rule(rules, [f"tool:{name}"])[0].decision == "deny"
    assert not strongest_rule(rules, ["tool:mcp.memory.search"])[0]


def test_the_path_that_writes_into_the_workspace_is_not_taken(monkeypatch):
    monkeypatch.setattr(fast_turn, "_inproc_fast_enabled", lambda: True)
    params = SimpleNamespace(session=SID, message="hi")
    assert fast_turn.try_fast_turn(params, None, threading.Event(), None) is False


def test_no_device_is_noted_for_it(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path))
    assert session_bind_gate(SID, "mcp.terminal.run")["bound"] is True
    assert not list(tmp_path.rglob("store.db"))


def test_it_never_becomes_a_topic_and_hands_out_no_work(temporary):
    args = ["--session", SID, "--message", "plan my big project", "--channel", "web"]
    assert turn.route_completed_turn(object(), args, 0)["mission_id"] is None
    assert turn.apply_orchestrator_mode(object(), args) == "0"


def test_it_stays_on_this_computer(monkeypatch):
    monkeypatch.setattr(remote_dispatch, "_ws_obj", lambda _ws: SimpleNamespace(default_host="dev_other"))
    monkeypatch.setattr(remote_dispatch, "_session_state", lambda *_a: {})
    monkeypatch.setattr(remote_dispatch, "_owner_applies", lambda _ws: False)
    assert remote_dispatch._resolve_target("ses_normal12345", "w") == "dev_other"
    assert remote_dispatch._resolve_target(SID, "w") == ""
