"""Canonical user-facing turn modes and harness/relay compatibility mapping.

Klanker's composer modes are execution-policy modes (``ask``, ``plan``,
``auto``, ``bypass``).  The harness router still understands the older routing
vocabulary (``auto``, ``fast``, ``agent``, ``deep``), so this module is the
single place where the two vocabularies meet.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass

CANONICAL_TURN_MODES = ("ask", "plan", "auto", "bypass")
WIRE_TURN_MODES = frozenset((*CANONICAL_TURN_MODES, "fast", "agent", "deep"))
MUTATING_ACTION = "turn.mutating"
HIGH_RISK_ACTION = "turn.high_risk"
CHANGE_ACTION = "turn.change"
UNASKED_ACTION = "turn.unasked"


@dataclass(frozen=True)
class TurnModeResolution:
    """Policy mode plus the routing tier passed through to runner.loop."""

    policy: str
    route: str


def resolve_turn_mode(raw: str) -> TurnModeResolution | None:
    """Resolve one wire/argv turn mode. ``fast`` is a backwards-compatible
    routing alias whose user-facing execution policy is ``auto``; legacy
    ``agent``/``deep`` keep their historical router meaning."""
    token = (raw or "").strip().lower()
    if not token:
        return TurnModeResolution(policy="auto", route="auto")
    if token == "fast":
        return TurnModeResolution(policy="auto", route="fast")
    if token in CANONICAL_TURN_MODES:
        return TurnModeResolution(policy=token, route="auto")
    if token in ("agent", "deep"):
        return TurnModeResolution(policy="auto", route=token)
    return None


def turn_mode_from_argv(args: list[str]) -> str:
    for index, arg in enumerate(args):
        if arg == "--turn-mode" and index + 1 < len(args):
            return args[index + 1].strip()
        if arg.startswith("--turn-mode="):
            return arg.split("=", 1)[1].strip()
    return ""


def rewrite_turn_mode_argv(args: list[str], route: str) -> None:
    """Rewrite the first ``--turn-mode`` pair/assignment in-place."""
    for index, arg in enumerate(args):
        if arg == "--turn-mode" and index + 1 < len(args):
            args[index + 1] = route
            return
        if arg.startswith("--turn-mode="):
            args[index] = f"--turn-mode={route}"
            return


def _merge_rule_env(action: str, decision: str) -> None:
    """Append one ephemeral child-process rule without discarding host rules."""
    rules: list[dict[str, str]] = []
    raw = os.environ.get("AGENTS_APPROVAL_RULES", "").strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                rules = [dict(row) for row in parsed if isinstance(row, dict)]
        except json.JSONDecodeError:
            # Invalid operator JSON must stay byte-identical so the harness's
            # loud PolicyError remains the failure surface.
            return
    row = {"action": action, "decision": decision}
    if row not in rules:
        rules.append(row)
    os.environ["AGENTS_APPROVAL_RULES"] = json.dumps(rules, separators=(",", ":"))


# Tools that would keep something of a temporary chat beyond its end.
_KEEPS_SOMETHING = (
    "mcp.memory", "mcp.memory.add", "mcp.memory.delete", "mcp.schedule.add", "mcp.schedule.change",
    "mcp.schedule.remove", "mcp.mail.draft", "mcp.plugin.save",
    "specialist.delegate", "specialist.spawn", "specialist.configure",
)


TEMPORARY_NOTE = (
    "This is a temporary chat. It is deleted when the person closes it. Memory, reminders and handing "
    "out work are off here; asked to remember something, say that it lasts only for this chat."
)


def turn_is_temporary() -> bool:
    return os.environ.get("AGENTS_TEMPORARY", "").strip() == "1"


def apply_temporary_policy() -> None:
    """Nothing said in a temporary chat outlives it, so these tools are off."""
    if turn_is_temporary():
        for name in _KEEPS_SOMETHING:
            _merge_rule_env(f"tool:{name}", "deny")


def _workspace_requires_approval(workspace) -> bool:
    """Explicit workspace approval modes stay stronger than auto's default."""
    if workspace is None:
        return False
    try:
        cfg = json.loads(workspace.config.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        return True  # it may say "ask": keep asking until it is readable
    approval = cfg.get("approval") if isinstance(cfg, dict) else None
    mode = approval.get("mode") if isinstance(approval, dict) else ""
    return str(mode or "").strip().lower() in {"ask", "strict"}


def apply_turn_mode_policy(args: list[str], workspace=None) -> TurnModeResolution:
    """Apply canonical policy semantics inside one ``klanker.turn`` child.

    The argv/env visible to ``runner.loop`` always stay in the harness routing
    vocabulary.  Policy state lives in ``KLANKER_TURN_MODE`` and ephemeral
    approval env; because every turn is a fresh process, these writes cannot
    leak into another turn or mutate the serve process.
    """
    raw = turn_mode_from_argv(args) or os.environ.get("HARNESS_TURN_MODE", "")
    resolved = resolve_turn_mode(raw)
    if resolved is None:
        resolved = TurnModeResolution(policy="auto", route="auto")
    if turn_mode_from_argv(args):
        rewrite_turn_mode_argv(args, resolved.route)
    os.environ["KLANKER_TURN_MODE"] = resolved.policy
    os.environ["HARNESS_TURN_MODE"] = resolved.route

    if resolved.policy == "bypass":
        # Explicit per-turn opt-in: even a host-level ask/strict export is
        # overridden inside this child, never in the parent process.
        os.environ["AGENTS_APPROVAL_MODE"] = "off"
        install_bypass_rule_filter()
    elif resolved.policy == "ask":
        # The rule asks before every change. The "ask" tier would also ask
        # before a look at a file, so it stays for workspaces that demand it.
        _merge_rule_env(CHANGE_ACTION, "ask")
        os.environ["AGENTS_APPROVAL_MODE"] = "ask" if _workspace_requires_approval(workspace) else "off"
        # Ask is itself the explicit per-turn approval opt-in. Without a
        # command the harness tier degenerates to allow, so arm the standard
        # relay/file approval transport unless the host already configured one.
        from .gating import APPROVAL_CMD

        os.environ.setdefault("AGENTS_APPROVAL_CMD", APPROVAL_CMD)
    elif resolved.policy == "plan":
        # Plan remains conversational/read-only. The action key is produced by
        # klanker's harness classifier; deny wins over every allow rule.
        os.environ["AGENTS_APPROVAL_MODE"] = "off"
        _merge_rule_env(MUTATING_ACTION, "deny")
    elif resolved.policy == "auto":
        # Ordinary work proceeds; klanker.risk decides which steps need a yes.
        # Turns of the app or a messenger carry an approval context, and the
        # person is asked. A turn without one (a routine at night) cannot ask,
        # so such a step does not run there.
        _merge_rule_env(HIGH_RISK_ACTION, "ask")
        _merge_rule_env(UNASKED_ACTION, "deny")
        if (
            os.environ.get("AGENTS_APPROVAL_TOKEN")
            or os.environ.get("AGENTS_APPROVAL_URL")
            or os.environ.get("AGENTS_APPROVAL_FILE")
        ):
            from .gating import APPROVAL_CMD

            os.environ.setdefault("AGENTS_APPROVAL_CMD", APPROVAL_CMD)
            # The harness treats "command set + mode unset" as ask-everything.
            # Auto means exactly the opposite tier: ordinary mutations run,
            # while the ephemeral high-risk rule above still prompts through
            # the armed transport. Preserve an explicit host ask/strict mode.
            mode = os.environ.get("AGENTS_APPROVAL_MODE", "").strip().lower()
            if (
                mode not in {"off", "ask", "strict"}
                and not _workspace_requires_approval(workspace)
            ):
                os.environ["AGENTS_APPROVAL_MODE"] = "off"
    return resolved


def bypass_filtered_rules(rules):
    """Bypass removes prompt-producing/nonrestrictive rules, never hard denies."""
    return [rule for rule in rules if getattr(rule, "decision", "") == "deny"]


def install_bypass_rule_filter() -> bool:
    """Filter approval rules while ``KLANKER_TURN_MODE=bypass`` in this child.

    The harness layers operator rules on top of the off/ask/strict tier, so
    ``AGENTS_APPROVAL_MODE=off`` alone cannot honor bypass on hosts that carry
    configured ask rules. This child-local shim drops ``ask``/``allow`` rules
    only while the per-turn bypass env is active. ``deny`` rules remain hard
    host policy and are never bypassed. The wrapper is dynamically scoped so
    installing it once in a test process cannot leak bypass behavior into a
    later non-bypass turn.
    """
    try:
        import runner.approval_policy as approval_policy
    except ImportError:
        return False
    current = approval_policy.load_rules
    if getattr(current, "_klanker_bypass_filter", False):
        return True
    original = current

    def load_rules(workspace=None):
        rules = original(workspace)
        mode = os.environ.get("KLANKER_TURN_MODE", "").strip().lower()
        return bypass_filtered_rules(rules) if mode == "bypass" else rules

    load_rules._klanker_bypass_filter = True  # type: ignore[attr-defined]
    approval_policy.load_rules = load_rules
    return True


def install_relay_turn_mode_compat() -> bool:
    """Widen the embedded relay's wire validator for canonical modes.

    agents-relay is a separate package and older installed releases still pin
    the routing vocabulary. Klanker serves the HTTP surface, so it installs a
    narrow process-local compatibility shim here instead of editing the relay
    installation. The child argv is canonicalized by ``apply_turn_mode_policy``.
    """
    try:
        import agents_relay.turn as relay_turn
    except Exception:  # noqa: BLE001 - relay absent means no HTTP surface
        return False
    current = frozenset(getattr(relay_turn, "TURN_MODES", frozenset()))
    relay_turn.TURN_MODES = frozenset((*current, *WIRE_TURN_MODES))
    return True
