"""Focused kernel tests for the real agents-harness job bridge."""
from __future__ import annotations

import json
import time

from agents_workspace import Host

from klanker.kernel import Kernel


def _envelope(verb: str, params: dict, workspace_id: str = "ws-test") -> dict:
    return {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": workspace_id},
        "params": params,
        "caller": {"id": "operator", "class": "operator-ui", "grants": ["operator:control-plane"]},
    }


def test_harness_module_job_executes_with_explicit_workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    workspace = host.create("ws-test", label="ABI job bridge")
    workspace.modules.mkdir(parents=True, exist_ok=True)
    (workspace.modules / "fixture.safe.json").write_text(
        json.dumps(
            {
                "name": "fixture.safe",
                "kind": "mcp",
                "when": "on_request",
                "cadence": "on_request",
                "verb": "python -c \"print('abi-harness-ok')\"",
                "rests_on": "python exit 0",
                "expected_exit": 0,
                "timeout_sec": 5,
                "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
            }
        ),
        encoding="utf-8",
    )
    kernel = Kernel(host=host, register_core_capabilities=False)
    try:
        catalog = kernel.invoke(_envelope("jobs.catalog", {}))
        assert catalog["ok"] is True
        row = next(row for row in catalog["result"]["jobs"] if row["verb"] == "fixture.safe")
        assert row["availability"] == "ok"
        assert row["origin"] == "workspace"

        called = kernel.invoke(_envelope("jobs.call", {"verb": "fixture.safe", "params": {}}))
        assert called["ok"] is True, called
        job_id = called["result"]["job_id"]
        got = {}
        deadline = time.time() + 5
        while time.time() < deadline:
            got = kernel.invoke(_envelope("jobs.get", {"job_id": job_id}))
            if got["result"]["status"] != "running":
                break
            time.sleep(0.03)
        assert got["result"]["status"] == "settled"
        assert got["result"]["result"]["status"] == "SUCCESS"
        assert got["result"]["result"]["stdout_tail"] == "abi-harness-ok"
        assert "stdout" not in got["result"]["result"]
    finally:
        kernel.close()


def test_job_records_are_workspace_scoped(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.create("ws-test", label="ABI job bridge")
    host.create("ws-other", label="ABI other workspace")
    kernel = Kernel(host=host, register_core_capabilities=False, include_harness_catalog=False)

    def echo(_job, params, _cancel):
        return {"echo": params.get("text", "")}

    kernel.jobs.register_provider(
        "fixture.echo",
        schema={"type": "object", "properties": {"text": {"type": "string"}}},
        description="echo",
        origin="core",
        handler=echo,
    )
    try:
        called = kernel.invoke(_envelope("jobs.call", {"verb": "fixture.echo", "params": {"text": "x"}}))
        assert called["ok"] is True
        job_id = called["result"]["job_id"]
        foreign = kernel.invoke(_envelope("jobs.get", {"job_id": job_id}, workspace_id="ws-other"))
        assert foreign["ok"] is False
        assert foreign["error"]["code"] == "forbidden"
    finally:
        kernel.close()
