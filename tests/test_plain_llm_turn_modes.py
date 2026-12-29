"""klanker#270: canonical ask/plan/auto/bypass execution-policy modes."""

from __future__ import annotations

import json
import os
import threading

import pytest

from klanker.hooks import turn_mode_action_classifier
from klanker.turn_modes import (
    CANONICAL_TURN_MODES,
    CHANGE_ACTION,
    HIGH_RISK_ACTION,
    MUTATING_ACTION,
    apply_turn_mode_policy,
    bypass_filtered_rules,
    install_relay_turn_mode_compat,
    resolve_turn_mode,
)


def _clear_mode_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "KLANKER_TURN_MODE",
        "HARNESS_TURN_MODE",
        "AGENTS_APPROVAL_MODE",
        "AGENTS_APPROVAL_RULES",
        "AGENTS_APPROVAL_CMD",
    ):
        # monkeypatch.delenv does not record absent keys, while the child-env
        # applicator legitimately writes os.environ directly. Record a value
        # first so teardown removes the key even when it started absent.
        monkeypatch.setitem(os.environ, key, "")
        monkeypatch.delenv(key, raising=False)


def test_resolve_turn_mode_splits_policy_from_harness_routing() -> None:
    for mode in CANONICAL_TURN_MODES:
        resolved = resolve_turn_mode(mode)
        assert resolved is not None
        assert resolved.policy == mode
        assert resolved.route == "auto"
    legacy_fast = resolve_turn_mode("fast")
    assert legacy_fast is not None
    assert (legacy_fast.policy, legacy_fast.route) == ("auto", "fast")
    assert resolve_turn_mode("agent").route == "agent"  # type: ignore[union-attr]
    assert resolve_turn_mode("deep").route == "deep"  # type: ignore[union-attr]
    assert resolve_turn_mode("bogus") is None


@pytest.mark.parametrize("mode", ["ask", "plan", "auto", "bypass"])
def test_apply_turn_mode_policy_rewrites_child_argv_and_env(
    monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    _clear_mode_env(monkeypatch)
    args = ["--message", "hi", "--turn-mode", mode]
    resolved = apply_turn_mode_policy(args)
    assert resolved.policy == mode
    assert args[args.index("--turn-mode") + 1] == "auto"
    assert os.environ["KLANKER_TURN_MODE"] == mode
    assert os.environ["HARNESS_TURN_MODE"] == "auto"
    if mode == "ask":
        assert os.environ["AGENTS_APPROVAL_MODE"] == "off"
        rules = json.loads(os.environ["AGENTS_APPROVAL_RULES"])
        assert {"action": CHANGE_ACTION, "decision": "ask"} in rules
        assert os.environ["AGENTS_APPROVAL_CMD"]
    elif mode == "plan":
        assert os.environ["AGENTS_APPROVAL_MODE"] == "off"
        rules = json.loads(os.environ["AGENTS_APPROVAL_RULES"])
        assert {"action": MUTATING_ACTION, "decision": "deny"} in rules
    elif mode == "bypass":
        assert os.environ["AGENTS_APPROVAL_MODE"] == "off"
    else:
        assert "AGENTS_APPROVAL_CMD" not in os.environ
        rules = json.loads(os.environ["AGENTS_APPROVAL_RULES"])
        assert {"action": HIGH_RISK_ACTION, "decision": "ask"} in rules


def test_bypass_filter_drops_prompt_rules_but_never_denies() -> None:
    class Rule:
        def __init__(self, decision: str) -> None:
            self.decision = decision

    rules = [Rule("ask"), Rule("allow"), Rule("deny")]
    assert [rule.decision for rule in bypass_filtered_rules(rules)] == ["deny"]


def test_bypass_filters_env_rules_only_while_bypass_mode_is_active(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_mode_env(monkeypatch)
    monkeypatch.setenv("AGENTS_APPROVAL_RULES", json.dumps([
        {"action": "x", "decision": "ask"},
        {"action": "y", "decision": "deny"},
        {"action": "z", "decision": "allow"},
    ]))
    args = ["--turn-mode", "bypass"]
    apply_turn_mode_policy(args)

    import runner.approval_policy as approval_policy

    assert [(rule.action, rule.decision) for rule in approval_policy.load_rules()] == [("y", "deny")]
    monkeypatch.setenv("KLANKER_TURN_MODE", "auto")
    assert [(rule.action, rule.decision) for rule in approval_policy.load_rules()] == [
        ("x", "ask"), ("y", "deny"), ("z", "allow")]


def test_fast_alias_preserves_fast_router_tier(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_mode_env(monkeypatch)
    args = ["--turn-mode=fast"]
    resolved = apply_turn_mode_policy(args)
    assert (resolved.policy, resolved.route) == ("auto", "fast")
    assert args == ["--turn-mode=fast"]
    assert os.environ["KLANKER_TURN_MODE"] == "auto"
    assert os.environ["HARNESS_TURN_MODE"] == "fast"


def test_relay_validator_accepts_canonical_modes_after_compat_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import agents_relay.turn as relay_turn

    monkeypatch.setattr(relay_turn, "TURN_MODES", frozenset({"auto", "fast", "agent", "deep"}))
    assert install_relay_turn_mode_compat() is True
    for mode in CANONICAL_TURN_MODES:
        assert relay_turn.turn_directive_error({"turn_mode": mode}) == ""
    assert relay_turn.turn_directive_error({"turn_mode": "bogus"}).startswith("invalid turn_mode")


def test_plan_classifier_marks_mutations_and_auto_marks_high_risk_terminal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("KLANKER_TURN_MODE", "plan")
    mutating = {"name": "mcp.terminal", "mutates": True}
    read_only = {"name": "example.read", "side_effects": "read-only"}  # no declared ABI verb — the conformance matrix counts literal mentions
    assert MUTATING_ACTION in turn_mode_action_classifier(mutating, {})
    assert MUTATING_ACTION not in turn_mode_action_classifier(read_only, {})

    monkeypatch.setenv("KLANKER_TURN_MODE", "auto")
    monkeypatch.setenv("AGENTS_APPROVAL_CMD", "approve")
    monkeypatch.setattr("klanker.risk._ask_model", lambda _prompt: "ASK")
    risky = turn_mode_action_classifier(
        {"name": "mcp.terminal", "mutates": True},
        {"argv": ["run", "rm", "-rf", "important"]},
    )
    safe = turn_mode_action_classifier(
        {"name": "mcp.terminal", "mutates": True},
        {"argv": ["run", "git", "status"]},
    )
    assert HIGH_RISK_ACTION in risky
    assert HIGH_RISK_ACTION not in safe


def test_turn_mode_prompt_guidance_is_mode_specific(monkeypatch: pytest.MonkeyPatch) -> None:
    from klanker.prompt import turn_mode_policy_lines

    expectations = {
        "ask": "Before every mutating tool call",
        "plan": "mutating tools are hard-denied",
        "auto": "the person is asked only about those",
        "bypass": "Approval prompts are disabled inside this turn only",
    }
    for mode, needle in expectations.items():
        monkeypatch.setenv("KLANKER_TURN_MODE", mode)
        text = "\n".join(turn_mode_policy_lines())
        assert needle in text


def test_fast_path_accepts_all_canonical_modes_for_plain_llms(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pure-conversational plain-LLM turns stay on the in-process fast path in
    every canonical policy mode; mutation policy is enforced on tool-capable
    subprocess turns, while these turns execute no tools at all."""
    from runner.providers import CompletionResult

    from test_fast_turn import _FakeProvider, _FakeSink, _make_config, _make_params, _setup_host
    from klanker import fast_turn

    host, _ws = _setup_host(tmp_path, monkeypatch)

    def reply(req):
        return CompletionResult(text="ok", usage={"tokens_in": 1, "tokens_out": 1})

    for mode in (*CANONICAL_TURN_MODES, "fast"):
        provider = _FakeProvider(reply)
        sink = _FakeSink()
        handled = fast_turn.try_fast_turn(
            _make_params(turn_mode=mode, session=f"ses_{mode}"),
            _make_config(),
            threading.Event(),
            sink,
            host=host,
            provider_override=provider,
        )
        assert handled is True, mode
        assert sink.completed is not None, mode
        prompt = provider.requests[-1].messages[0]["content"]
        if mode in ("ask", "plan", "bypass"):
            assert f"{mode.capitalize()} mode is active" in prompt
