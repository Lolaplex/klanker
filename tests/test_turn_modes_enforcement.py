"""Unit tests for turn-mode enforcement: escalation preservation, approval
arming in auto mode, and the plan/ask/bypass policy semantics."""
from __future__ import annotations

import json
import os
from types import SimpleNamespace

import pytest

from klanker.abi_wiring import fast_escalation_updates
from klanker.turn_modes import (
    CHANGE_ACTION,
    HIGH_RISK_ACTION,
    MUTATING_ACTION,
    apply_turn_mode_policy,
    bypass_filtered_rules,
)

_ENV_KEYS = (
    "KLANKER_TURN_MODE",
    "HARNESS_TURN_MODE",
    "AGENTS_APPROVAL_MODE",
    "AGENTS_APPROVAL_CMD",
    "AGENTS_APPROVAL_RULES",
    "AGENTS_APPROVAL_TOKEN",
    "AGENTS_APPROVAL_URL",
    "AGENTS_APPROVAL_FILE",
)


@pytest.fixture()
def clean_env(monkeypatch: pytest.MonkeyPatch):
    for key in _ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    return monkeypatch


def _rules() -> list[dict]:
    return json.loads(os.environ.get("AGENTS_APPROVAL_RULES") or "[]")


# --- 1. fast-turn escalation preserves explicit policy modes ----------------

@pytest.mark.parametrize("mode", ["plan", "ask", "bypass"])
def test_escalation_preserves_explicit_policy_modes(mode: str) -> None:
    params = SimpleNamespace(turn_mode=mode, session="ses_keep")
    updates = fast_escalation_updates(params, {"escalated": True})
    assert "turn_mode" not in updates, f"{mode} must never be overwritten with agent"


@pytest.mark.parametrize("mode", ["", "auto", "fast"])
def test_escalation_upgrades_routing_defaults_to_agent(mode: str) -> None:
    params = SimpleNamespace(turn_mode=mode, session="ses_keep")
    updates = fast_escalation_updates(params, {"escalated": True})
    assert updates.get("turn_mode") == "agent"


def test_escalation_mode_matching_is_case_insensitive() -> None:
    params = SimpleNamespace(turn_mode="  PLAN ", session="ses")
    assert "turn_mode" not in fast_escalation_updates(params, {"escalated": True})
    params = SimpleNamespace(turn_mode=" AUTO ", session="ses")
    assert fast_escalation_updates(params, {"escalated": True}).get("turn_mode") == "agent"


def test_escalation_binds_session_only_when_missing() -> None:
    params = SimpleNamespace(turn_mode="auto", session="")
    updates = fast_escalation_updates(params, {"escalated": True, "session": "ses_fast"})
    assert updates["session"] == "ses_fast"
    assert updates["new_session"] is False
    params = SimpleNamespace(turn_mode="auto", session="ses_existing")
    updates = fast_escalation_updates(params, {"escalated": True, "session": "ses_fast"})
    assert "session" not in updates


# --- 2. auto mode arms approval transport only for interactive turns --------

def test_auto_arms_approval_cmd_when_relay_token_present(clean_env) -> None:
    clean_env.setenv("AGENTS_APPROVAL_TOKEN", "tok-abc")
    apply_turn_mode_policy(["--turn-mode", "auto"])
    assert " -m agents_relay approve " in os.environ.get("AGENTS_APPROVAL_CMD", "")
    assert any(
        r.get("action") == HIGH_RISK_ACTION and r.get("decision") == "ask" for r in _rules()
    )


def test_auto_interactive_turn_does_not_fallback_to_ask_everything(clean_env) -> None:
    clean_env.setenv("AGENTS_APPROVAL_TOKEN", "tok-abc")
    apply_turn_mode_policy(["--turn-mode", "auto"])
    assert os.environ["AGENTS_APPROVAL_MODE"] == "off"
    from runner.approval import needs_approval

    assert not needs_approval({"name": "mcp.terminal", "mutates": True}, {})


def test_auto_high_risk_rule_still_prompts_with_tier_off(clean_env, monkeypatch) -> None:
    clean_env.setenv("AGENTS_APPROVAL_TOKEN", "tok-abc")
    apply_turn_mode_policy(["--turn-mode", "auto"])

    import runner.approval as approval
    import runner.approval_allowlist as allowlist
    import runner.approval_policy as policy
    from klanker.hooks import register_turn_mode_policy

    policy.clear_action_classifiers()
    register_turn_mode_policy()
    calls = []

    def fake_request_approval(**kwargs):
        calls.append(kwargs)
        return True, "", {}

    monkeypatch.setattr(approval, "request_approval", fake_request_approval)
    monkeypatch.setattr(allowlist, "is_allowed", lambda *args, **kwargs: False)
    mod = {"name": "mcp.terminal", "mutates": True}
    try:
        allowed, _ = approval.gate_module(mod, {"argv": ["run", "rm", "-rf", "x"]})
        assert allowed and calls
        assert HIGH_RISK_ACTION in calls[0]["actions"]
        calls.clear()
        allowed, _ = approval.gate_module(mod, {"argv": ["run", "git", "status"]})
        assert allowed and not calls
    finally:
        policy.clear_action_classifiers()


def test_auto_preserves_explicit_workspace_approval_mode(clean_env, tmp_path) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"approval": {"mode": "ask"}}), encoding="utf-8")
    workspace = SimpleNamespace(config=cfg)
    clean_env.setenv("AGENTS_APPROVAL_TOKEN", "tok-abc")
    apply_turn_mode_policy(["--turn-mode", "auto"], workspace=workspace)
    assert "AGENTS_APPROVAL_MODE" not in os.environ


def test_auto_keeps_asking_while_workspace_config_is_unreadable(clean_env, tmp_path) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text("{broken", encoding="utf-8")
    clean_env.setenv("AGENTS_APPROVAL_TOKEN", "tok-abc")
    apply_turn_mode_policy(["--turn-mode", "auto"], workspace=SimpleNamespace(config=cfg))
    assert "AGENTS_APPROVAL_MODE" not in os.environ


def test_auto_arms_approval_cmd_for_url_or_file_context(clean_env) -> None:
    for key in ("AGENTS_APPROVAL_URL", "AGENTS_APPROVAL_FILE"):
        for env_key in _ENV_KEYS:
            os.environ.pop(env_key, None)
        clean_env.setenv(key, "marker")
        apply_turn_mode_policy(["--turn-mode", "auto"])
        assert os.environ.get("AGENTS_APPROVAL_CMD"), f"{key} context must arm approvals"
        os.environ.pop("AGENTS_APPROVAL_CMD", None)
        os.environ.pop(key, None)


def test_auto_leaves_approval_cmd_unset_on_unattended_cli(clean_env) -> None:
    apply_turn_mode_policy(["--turn-mode", "auto"])
    assert "AGENTS_APPROVAL_CMD" not in os.environ
    # The high-risk ask rule is still merged — it just cannot fire without transport.
    assert any(r.get("action") == HIGH_RISK_ACTION for r in _rules())


def test_auto_does_not_override_existing_approval_cmd(clean_env) -> None:
    clean_env.setenv("AGENTS_APPROVAL_TOKEN", "tok")
    clean_env.setenv("AGENTS_APPROVAL_CMD", "custom-approver --flag")
    apply_turn_mode_policy(["--turn-mode", "auto"])
    assert os.environ["AGENTS_APPROVAL_CMD"] == "custom-approver --flag"


# --- 3. plan / ask / bypass policy semantics --------------------------------

def test_plan_denies_mutating_actions(clean_env) -> None:
    apply_turn_mode_policy(["--turn-mode", "plan"])
    assert os.environ["AGENTS_APPROVAL_MODE"] == "off"
    assert os.environ["KLANKER_TURN_MODE"] == "plan"
    assert any(
        r.get("action") == MUTATING_ACTION and r.get("decision") == "deny" for r in _rules()
    )


def test_ask_asks_before_changes_and_arms_approval_cmd(clean_env) -> None:
    apply_turn_mode_policy(["--turn-mode", "ask"])
    assert any(r.get("action") == CHANGE_ACTION and r.get("decision") == "ask" for r in _rules())
    assert " -m agents_relay approve " in os.environ.get("AGENTS_APPROVAL_CMD", "")
    assert os.environ["KLANKER_TURN_MODE"] == "ask"


def test_ask_keeps_the_stronger_wish_of_a_workspace(clean_env, tmp_path) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"approval": {"mode": "strict"}}), encoding="utf-8")
    apply_turn_mode_policy(["--turn-mode", "ask"], workspace=SimpleNamespace(config=cfg))
    assert os.environ["AGENTS_APPROVAL_MODE"] == "ask"


def test_bypass_disables_approval_mode(clean_env) -> None:
    apply_turn_mode_policy(["--turn-mode", "bypass"])
    assert os.environ["AGENTS_APPROVAL_MODE"] == "off"
    assert os.environ["KLANKER_TURN_MODE"] == "bypass"


def test_bypass_installs_rule_filter(clean_env) -> None:
    apply_turn_mode_policy(["--turn-mode", "bypass"])
    try:
        import runner.approval_policy as approval_policy
    except ImportError:
        pytest.skip("harness approval_policy not importable in this env")
    assert getattr(approval_policy.load_rules, "_klanker_bypass_filter", False) is True
    # The filter drops ask/allow rules but keeps hard denies.
    rules = [
        SimpleNamespace(decision="ask"),
        SimpleNamespace(decision="allow"),
        SimpleNamespace(decision="deny"),
    ]
    kept = bypass_filtered_rules(rules)
    assert [r.decision for r in kept] == ["deny"]


def test_approval_command_runs_without_path():
    """A desktop-launched relay has no venv bin on PATH; approvals must still start."""
    import shlex
    import subprocess

    from klanker.gating import APPROVAL_CMD

    argv = shlex.split(APPROVAL_CMD)
    env = {**os.environ, "PATH": ""}
    done = subprocess.run([*argv[:4], "--help"], env=env, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
