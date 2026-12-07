"""Deterministic reference-provider fixture data for the executable spec.

This module contains data only; behavior lives in ``dispatcher.py``.  The
entries intentionally exercise every resolver outcome without depending on
host services, randomness, clocks, or the shipped klanker package.
"""
from __future__ import annotations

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
