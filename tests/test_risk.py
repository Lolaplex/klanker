"""Which steps run, which are asked about, and what happens when nobody can be asked."""

from __future__ import annotations

import json
import os

import pytest

from klanker import risk
from klanker.hooks import turn_mode_action_classifier
from klanker.turn_modes import CHANGE_ACTION, HIGH_RISK_ACTION, MUTATING_ACTION, UNASKED_ACTION, apply_turn_mode_policy

TERMINAL = {"name": "mcp.terminal", "mutates": True}


@pytest.mark.parametrize("line", [
    "ls -la", "cat a.txt | grep x | wc -l", "git status", "git -C sub diff", "bash -c 'ls; pwd'",
    "find . -name '*.py'", "ls missing 2>/dev/null", "/bin/ls && git log",
])
def test_looking_never_waits(line: str) -> None:
    assert risk.only_looks([], line)


@pytest.mark.parametrize("line", [
    "ls\nrm a", "ls; rm a", "ls & rm a", "ls $(rm a)", "ls `rm a`", "cat a > b", "find . -delete",
    "find . -exec rm {} ;", "bash -c 'ls; rm a'", "bash script.sh", "git push", "git -C . push",
    "git -c core.pager=x log", "git diff --output=x", "sort -o a b", "rg --pre x y", "env rm a", "./ls",
    "bash -x -c ls", "git branch -D main", "ls 'unclosed", "cat a >/dev/nullx", "cat <(rm a)",
    "cat .env", "cat ~/.ssh/id_rsa", "grep x app/.env.local",
])
def test_everything_else_is_more_than_a_look(line: str) -> None:
    assert not risk.only_looks([], line)


@pytest.fixture
def judge(monkeypatch: pytest.MonkeyPatch):
    asked: list[dict] = []
    state = {"answer": "RUN"}

    def answer(prompt: str) -> str:
        asked.append(json.loads(prompt))
        if isinstance(state["answer"], Exception):
            raise state["answer"]
        return state["answer"]

    monkeypatch.setattr(risk, "_ask_model", answer)
    monkeypatch.setenv("KLANKER_TURN_MODE", "auto")
    monkeypatch.setenv("AGENTS_APPROVAL_CMD", "approve")
    risk.begin("tidy up")
    yield state, asked
    risk.begin("")


def _keys(*argv: str) -> list[str]:
    return turn_mode_action_classifier(TERMINAL, {"argv": ["run", *argv]})


def test_the_model_decides_what_is_not_a_mere_look(judge) -> None:
    state, asked = judge
    assert HIGH_RISK_ACTION not in _keys("ls")
    assert asked == []
    assert HIGH_RISK_ACTION not in _keys("npm", "test")
    assert asked[0]["task"] == "tidy up"
    state["answer"] = "ASK"
    assert HIGH_RISK_ACTION in _keys("gh", "repo", "delete", "x")


@pytest.mark.parametrize("answer", ["", "RUN, but ask first", "I think it is fine", "DO NOT RUN", RuntimeError("offline")])
def test_without_a_clear_yes_the_person_is_asked(judge, answer) -> None:
    judge[0]["answer"] = answer
    assert HIGH_RISK_ACTION in _keys("make", "x")


def test_deep_steps_are_asked_about_whatever_the_model_says(judge) -> None:
    assert HIGH_RISK_ACTION in _keys("sudo", "ls")
    assert HIGH_RISK_ACTION in _keys("bash", "-c", "echo hi; sudo rm a")
    assert HIGH_RISK_ACTION in turn_mode_action_classifier(TERMINAL, {"command": "echo $(sudo id)"})
    assert judge[1] == []


def test_the_judge_sees_the_script_that_would_run(judge, tmp_path, monkeypatch) -> None:
    (tmp_path / "x.py").write_text("print(1)")
    monkeypatch.setenv("AGENTS_WORKDIR", str(tmp_path))
    _keys("python3", "x.py")
    assert judge[1][0]["step"]["files"] == {"x.py": "print(1)"}


def test_nobody_to_ask_means_a_risky_step_does_not_run(judge, monkeypatch) -> None:
    from runner.approval import gate_module
    from runner.approval_policy import clear_action_classifiers, register_action_classifier

    for key in ("AGENTS_APPROVAL_CMD", "AGENTS_APPROVAL_RULES", "AGENTS_APPROVAL_MODE", "HARNESS_TURN_MODE"):
        monkeypatch.setitem(os.environ, key, "")
        monkeypatch.delenv(key)
    apply_turn_mode_policy([])
    clear_action_classifiers()
    register_action_classifier(turn_mode_action_classifier)
    try:
        assert gate_module(TERMINAL, {"argv": ["run", "npm", "test"]})[0]
        judge[0]["answer"] = "ASK"
        allowed, why = gate_module(TERMINAL, {"argv": ["run", "git", "push"]})
        assert not allowed and UNASKED_ACTION in why
    finally:
        clear_action_classifiers()


def test_the_strict_level_asks_before_changes_not_before_looks(judge, monkeypatch) -> None:
    monkeypatch.setenv("KLANKER_TURN_MODE", "ask")
    assert _keys("ls") == []
    assert _keys("npm", "test") == [CHANGE_ACTION]
    assert turn_mode_action_classifier({"name": "x", "mutates": True, "approval_ask": False}, {}) == []
    monkeypatch.setenv("KLANKER_TURN_MODE", "plan")
    assert _keys("git", "status") == []
    assert _keys("touch", "a") == [MUTATING_ACTION]
    assert judge[1] == []


def test_a_failure_of_the_check_counts_as_risky(judge, monkeypatch) -> None:
    monkeypatch.setattr(risk, "command_needs_yes", lambda *_a: 1 / 0)
    assert HIGH_RISK_ACTION in _keys("npm", "test")


def test_a_message_to_others_is_judged_and_a_reminder_is_not(judge) -> None:
    judge[0]["answer"] = "ASK"
    assert HIGH_RISK_ACTION in turn_mode_action_classifier({"name": "mcp.gateway.send", "mutates": True}, {"text": "hi"})
    assert HIGH_RISK_ACTION not in turn_mode_action_classifier({"name": "mcp.schedule.add", "mutates": True}, {})


@pytest.mark.parametrize("args", [{"command": "rm a"}, {"cmd": "rm a"}, "rm a", {"arguments": "rm a"}, {"argv": ["rm", "a"]}, {"new": 1}])
def test_every_way_to_write_a_command_is_judged(judge, args) -> None:
    judge[0]["answer"] = "ASK"
    assert HIGH_RISK_ACTION in turn_mode_action_classifier(TERMINAL, args)


def test_writing_a_file_of_the_project_is_no_question(judge) -> None:
    assert turn_mode_action_classifier(TERMINAL, {"argv": ["write", "a.txt", "hi"]}) == [MUTATING_ACTION]
    assert judge[1] == []


def test_a_write_outside_the_workspace_is_judged(judge, monkeypatch, tmp_path) -> None:
    root = tmp_path / "ws"
    root.mkdir()
    monkeypatch.setenv("AGENTS_WORKDIR", str(root))
    judge[0]["answer"] = "ASK"
    write = {"name": "mcp.terminal.write", "mutates": True}
    for inside in ("a.txt", str(root / "sub" / "a.txt")):
        assert turn_mode_action_classifier(write, {"path": inside, "content": "x"}) == [MUTATING_ACTION]
    for outside in ("../a.txt", str(tmp_path / "a.txt")):
        assert HIGH_RISK_ACTION in turn_mode_action_classifier(write, {"path": outside, "content": "x"})
        assert HIGH_RISK_ACTION in turn_mode_action_classifier(
            TERMINAL, {"command": "edit", "path": outside, "old": "a", "new": "b"})


def test_powershell_reads_quotes_differently(monkeypatch) -> None:
    line = 'ls "\\"; rm a; echo "\\"'
    assert risk.only_looks([], line)
    monkeypatch.setattr("sys.platform", "win32")
    assert not risk.only_looks([], line)
    assert risk.only_looks([], "git status")
