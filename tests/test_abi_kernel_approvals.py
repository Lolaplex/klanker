"""Focused tests for the real agents-relay approval decision bridge."""
from __future__ import annotations

import time

import agents_relay.approvals as relay_approvals
from agents_relay.config import RelayConfig
from agents_relay.state import read_json, write_json_atomic
from agents_workspace import Host

from klanker.kernel import Kernel


def _config() -> RelayConfig:
    return RelayConfig(
        loop_cmd=(),
        loop_provider="test",
        relay_secret="test-secret",
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=0,
        telegram_poll_timeout=0,
    )


def _envelope(verb: str, params: dict) -> dict:
    return {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": "ws-test"},
        "params": params,
        "caller": {"id": "operator", "class": "operator-ui", "grants": ["operator:control-plane"]},
    }


def test_approval_respond_uses_relay_decision_api_and_hooks(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.create("ws-test", label="ABI approval bridge")
    approval_id = "appr-test"
    record = {
        "id": approval_id,
        "status": "pending",
        "chat_id": 0,
        "workspace": "ws-test",
        "session": "s-1",
        "requester_id": "fixture-provider",
        "request": {
            "id": approval_id,
            "tool": "mcp.terminal",
            "kind": "exec",
            "summary": "Run fixture command",
            "args": {"command": "fixture --safe"},
        },
        "request_hash": "",
        "note": "",
        "decided_by": None,
        "created_at": time.time(),
        "decided_at": None,
    }
    write_json_atomic(host.run / "approvals" / f"{approval_id}.json", record, mode=0o600)

    decided = []
    monkeypatch.setattr(relay_approvals, "on_decided_fn", lambda row: decided.append(dict(row)))
    kernel = Kernel(host=host, relay_config=_config(), include_harness_catalog=False, register_core_capabilities=False)
    try:
        response = kernel.invoke(
            _envelope(
                "approval.respond",
                {"approval_id": approval_id, "allow": True, "remember": True, "pattern": "fixture --safe"},
            )
        )
        assert response["ok"] is True, response
        assert response["result"]["status"] == "allowed"

        stored = read_json(host.run / "approvals" / f"{approval_id}.json")
        assert stored["status"] == "approved"
        assert stored["decided_by"] == "operator"
        assert stored["remember"] is True
        assert stored["allow_pattern"] == "fixture --safe"
        assert len(decided) == 1
        assert decided[0]["id"] == approval_id
        assert decided[0]["status"] == "approved"

        replay = kernel.invoke(_envelope("approval.respond", {"approval_id": approval_id, "allow": False}))
        assert replay["ok"] is False
        assert replay["error"]["code"] == "conflict"
        assert len(decided) == 1
    finally:
        kernel.close()
