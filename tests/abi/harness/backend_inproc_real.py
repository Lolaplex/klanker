"""In-process backend wired to the real shipped abi/v1 kernel.

The fixture data below is registered through the kernel's public extension
points.  It is deliberately test-backend wiring, not production hardcoding:
the conformance row measures real envelope validation, storage, capability
resolution, job lifecycle, approvals, triggers, and stream sequencing without
depending on the operator's actual host services.
"""
from __future__ import annotations

import os
import tempfile
import threading
import time
import uuid
from typing import Any

from agents_relay.config import RelayConfig
from agents_relay.approvals import create_pending
from agents_workspace import Host

from klanker.kernel import Kernel


def _relay_config(webhook_secret: str) -> RelayConfig:
    return RelayConfig(
        loop_cmd=(),
        loop_provider="test",
        relay_secret="",
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=0,
        telegram_poll_timeout=0,
        webhook_secret=webhook_secret,
    )


class InprocRealBackend:
    name = "inproc-real"

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="abi-real-host-")
        self._old_host_dir = os.environ.get("AGENTS_HOST_DIR")
        os.environ["AGENTS_HOST_DIR"] = self.tmp.name
        self.host = Host.from_env()
        self.host.create("ws-test", label="ABI real test workspace")
        self.host.create("ws-other", label="ABI other workspace")
        self.config = _relay_config("abi-test-webhook-secret")
        self.kernel = Kernel(
            host=self.host,
            relay_config=self.config,
            include_harness_catalog=False,
            register_core_capabilities=False,
            device_id="device-real-test",
        )
        self.closed = False
        self._seed_capabilities()
        self._seed_jobs()
        self.approval_id = self._seed_approval()

    # --------------------------------------------------------------
    # legitimate test-extension registrations

    def _seed_capabilities(self) -> None:
        def echo(params, _caller, _scope):
            return {"echo": params}

        self.kernel.capabilities.register(
            "test.echo",
            provider_id="core.echo",
            rank=10,
            origin="core",
            affordances=["sync", "batch"],
            invoker=echo,
        )
        self.kernel.capabilities.register(
            "test.pick",
            provider_id="plugin.alpha",
            rank=10,
            origin="plugin",
            affordances=["sync"],
            invoker=echo,
        )
        self.kernel.capabilities.register(
            "test.pick",
            provider_id="plugin.beta",
            rank=20,
            origin="plugin",
            affordances=["sync"],
            invoker=echo,
        )
        self.kernel.capabilities.register(
            "test.restricted",
            provider_id="core.restricted",
            rank=10,
            origin="core",
            affordances=["sync"],
            requires_grant="cap:test.restricted",
            invoker=echo,
        )

    def _seed_jobs(self) -> None:
        def echo_job(_job, params, _cancel):
            return {"echo": params.get("text", "")}

        def slow_job(_job, _params, cancel_event):
            while not cancel_event.wait(0.02):
                time.sleep(0.01)
            return {"interrupted": True}

        def slow_cancel(_job) -> bool:
            return True

        self.kernel.jobs.register_provider(
            "fixture.echo",
            schema={
                "type": "object",
                "required": ["text"],
                "properties": {"text": {"type": "string"}},
                "additionalProperties": False,
            },
            description="Immediately settled deterministic echo job.",
            origin="core",
            handler=echo_job,
        )
        self.kernel.jobs.register_provider(
            "fixture.slow",
            schema={
                "type": "object",
                "properties": {"label": {"type": "string"}},
                "additionalProperties": False,
            },
            description="Stays running until explicitly cancelled or completed by a test control.",
            origin="core",
            handler=slow_job,
            cancel_handler=slow_cancel,
        )

    def _seed_approval(self) -> str:
        approval_id = f"approval-{uuid.uuid4().hex[:8]}"
        create_pending(
            self.config,
            1,
            {
                "id": approval_id,
                "kind": "exec",
                "tool": "fixture.exec",
                "summary": "Run fixture command",
                "args": {"command": "fixture --safe"},
            },
            workspace="ws-test",
            session="s-1",
            requester_id="fixture-provider",
        )
        return approval_id

    # --------------------------------------------------------------
    # backend surface used by the transcript runner

    def invoke(self, envelope: dict[str, Any], auth: str | None = None) -> dict[str, Any]:
        del auth  # in-process bindings pass explicit envelope callers; there is no wire credential
        return self.kernel.invoke(envelope, transport="inproc")

    def subscribe(self, topics, cursor=None, operation_id=None, fault=None):
        if fault is not None:
            raise RuntimeError("fault injection is reference-oracle-only and not part of the real kernel")
        return self.kernel.subscribe(topics, cursor=cursor, operation_id=operation_id)

    def unimplemented_verbs(self) -> dict[str, str]:
        return {
            "turn.submit": "wave A1b turn lifecycle is not yet implemented by the real kernel",
            "turn.steer": "wave A1b turn lifecycle is not yet implemented by the real kernel",
            "turn.cancel": "wave A1b turn lifecycle is not yet implemented by the real kernel",
            "plugin.install": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
            "plugin.list": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
            "plugin.get": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
            "plugin.enable": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
            "plugin.disable": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
            "plugin.uninstall": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
            "plugin.reload": "wave A2/P2 plugin lifecycle is not yet implemented by the real kernel",
        }

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.kernel.close()
        if self._old_host_dir is None:
            os.environ.pop("AGENTS_HOST_DIR", None)
        else:
            os.environ["AGENTS_HOST_DIR"] = self._old_host_dir
        self.tmp.cleanup()
