"""Deterministic reference-provider fixture data for the executable spec.

This module contains data only; behavior lives in ``dispatcher.py``.  The
entries intentionally exercise every resolver outcome without depending on
host services, randomness, clocks, or the shipped klanker package.
"""
from __future__ import annotations

from typing import Any

CAPABILITY_PROVIDERS = {
    "test.echo": [
        {
            "provider_id": "core.echo",
            "rank": 10,
            "origin": "core",
            "affordances": ["sync", "batch"],
        }
    ],
    "test.pick": [
        {
            "provider_id": "plugin.alpha",
            "rank": 10,
            "origin": "plugin",
            "affordances": ["sync"],
        },
        {
            "provider_id": "plugin.beta",
            "rank": 20,
            "origin": "plugin",
            "affordances": ["sync"],
        },
    ],
    "test.restricted": [
        {
            "provider_id": "core.restricted",
            "rank": 10,
            "origin": "core",
            "affordances": ["sync"],
            "requires_grant": "cap:test.restricted",
        }
    ],
}


def _pack_provider(verb: str, affordances=("sync",), grant="operator:control-plane", plugin_grant=None) -> list[dict[str, Any]]:
    """Deterministic mirror of the production pack provider row.

    Same provider_id/rank/origin/affordances/grant the real kernel registers
    (``klanker.abi_packs``); only the invoker differs — the reference echoes.
    ``grant=None`` mirrors verbs whose gate lives in the binding's dual
    check (secret.mediate*) rather than the provider row.
    """
    row = {
        "provider_id": f"core.{verb}",
        "rank": 10,
        "origin": "core",
        "affordances": list(affordances),
    }
    if grant:
        row["requires_grant"] = grant
    if plugin_grant:
        row["plugin_requires_grant"] = plugin_grant
    return [row]


# Wave A4 §6 packs as the reference environment models them: every verb with
# a declared suite binding resolves ok; config-gated and transport-absent
# verbs (voice.transcribe/synthesize/duplex, secret.get) are honestly missing.
PACK_CAPABILITY_PROVIDERS = {
    verb: _pack_provider(verb)
    for verb in [
        "session.list",
        "session.get",
        "session.fork",
        "session.switch",
        "session.notifications",
        "memory.list",
        "memory.read",
        "memory.write",
        "memory.delete",
        "memory.recall.get",
        "memory.recall.set",
        "memory.query",
        "memory.add",
        "skills.list",
        "skills.get",
        "skills.write",
        "skills.delete",
        "skills.enable",
        "skills.disable",
        "mcp.list",
        "mcp.describe",
        "mcp.call",
        "mcp.agents",
        "mcp.peers",
        "mcp.mail",
        "usage.stats",
        "usage.sessions",
        "keyring.list",
        "secret.set",
        "secret.delete",
        "files.list",
        "files.read",
        "files.grep",
        "files.git",
        "docs.artifacts",
        "onboarding.get",
        "onboarding.apply",
        "onboarding.providers",
        "voice.status",
        # ears pack (agents-ears local input): stt.transcribe stays honestly
        # missing like the voice transports — it's engine+models gated.
        "ears.status",
        "meeting.status",
        "meeting.watch",
        "meeting.events",
        "meeting.archive",
        "ears.capture",
        # wave A5: workshop pack (bounded aggregate, hosts, map:* datoms)
        "workshop.snapshot",
        "workshop.hosts",
        "workshop.map.get",
        "workshop.map.set",
        "workshop.map.remove",
    ]
}

# wave A5 mediation verbs: no requires_grant on the provider row — the
# binding's dual gate decides (plugin callers need cap:secret.use, every
# other class needs operator:control-plane).
PACK_CAPABILITY_PROVIDERS.update(
    {
        "secret.mediate": _pack_provider("secret.mediate", grant=None, plugin_grant="cap:secret.use"),
        "secret.mediate.revoke": _pack_provider("secret.mediate.revoke", grant=None, plugin_grant="cap:secret.use"),
    }
)

JOB_CATALOG = {
    "fixture.echo": {
        "schema": {
            "type": "object",
            "required": ["text"],
            "properties": {"text": {"type": "string"}},
            "additionalProperties": False,
        },
        "availability": "ok",
        "origin": "core",
        "description": "Immediately settled deterministic echo job.",
    },
    "fixture.slow": {
        "schema": {
            "type": "object",
            "properties": {"label": {"type": "string"}},
            "additionalProperties": False,
        },
        "availability": "ok",
        "origin": "core",
        "description": "Stays running until explicitly cancelled or completed by a test control.",
    },
}

APPROVAL_SEED = [
    {
        "id": "approval-1",
        "kind": "exec",
        "status": "pending",
        "summary": "Run fixture command",
        "detail": {"command": "fixture --safe"},
        "workspace_id": "ws-test",
        "session_id": "s-1",
        "requested_by": "fixture-provider",
        "created_at": 1700000000.0,
    }
]


def manifest(plugin_id: str = "fixture.plugin", capability_id: str = "test.plugincap", shape: str = "alpha"):
    """Build a minimal plugin/v1 manifest used by lifecycle fixtures."""
    return {
        "schema": "plugin/v1",
        "id": plugin_id,
        "version": "1.0.0",
        "trust_tier": "L0",
        "render": "css-only",
        "provides": [
            {
                "id": capability_id,
                "kind": "capability",
                "shape": shape,
                "schema": {"type": "object"},
            }
        ],
        "needs": [],
        "approved_capabilities": [],
    }
