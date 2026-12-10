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
        self._device_pumps: dict[str, threading.Thread] = {}
        self._device_sessions: dict[str, Any] = {}
        self._seed_capabilities()
        self._seed_jobs()
        self._seed_turns()
        self.approval_id = self._seed_approval()

    def _seed_turns(self) -> None:
        """Deterministic scripted execution through the real kernel pipeline.

        Multi-host routing uses the PRODUCTION remote_dispatch primitives
        (binding datoms, hub lease book, hop guard) — only the host-binding
        fixture data itself is simulated, by writing real session:host datoms
        into the test workspace store.  ``host-offline`` is genuinely
        unreachable here because no channel/hub fabric connects it, so the
        host_offline/host binding error shapes are exercised, never mocked.
        """
        from klanker.abi_wiring import RemoteDispatchRouter

        from .scripted_turns import ScriptedTurnProvider

        self.kernel.turns.register_provider(ScriptedTurnProvider())
        self.kernel.turns.register_router(RemoteDispatchRouter(self.kernel.host_id))

        from agents_store.db import connect

        from klanker.session import bind_session

        conn = None
        try:
            ws = self.host.workspace("ws-test")
            conn = connect(ws.dir / "store.db", check_same_thread=False)
            bind_session(conn, "s-offline", "host-offline")
        finally:
            if conn is not None:
                conn.close()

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

    # --------------------------------------------------------------
    # reverse-RPC device fixture (drives the real kernel host-rpc plane)

    def host_rpc_register(self, device_id: str, capabilities: list[dict[str, Any]]) -> dict[str, Any]:
        session = self.kernel.host_rpc.attach(device_id)
        result = self.kernel.host_rpc.handle_frame(
            device_id,
            {"frame": "rpc-register", "device_id": device_id, "capabilities": capabilities},
        )

        def pump() -> None:
            """Fake desktop loop: answer every rpc-req with an echo rpc-res."""
            while session.active:
                try:
                    frame = session.next_frame(timeout_ms=500)
                except TimeoutError:
                    continue
                except RuntimeError:
                    return
                if frame.get("frame") == "rpc-req":
                    self.kernel.host_rpc.handle_frame(
                        device_id,
                        {
                            "frame": "rpc-res",
                            "device_id": device_id,
                            "req_id": frame["req_id"],
                            "ok": True,
                            "result": {"echo": frame.get("params")},
                        },
                    )

        self._device_pumps[device_id] = threading.Thread(
            target=pump, name=f"abi-device-pump-{device_id}", daemon=True
        )
        self._device_pumps[device_id].start()
        self._device_sessions[device_id] = session
        return result

    def host_rpc_disconnect(self, device_id: str) -> None:
        session = self._device_sessions.pop(device_id, None)
        if session is not None:
            self.kernel.host_rpc.detach(device_id, session)

    def unimplemented_verbs(self) -> dict[str, str]:
        # wave A2a landed the storage-half plugin lifecycle (manifest
        # validation, atomic install into the plugins domain, provides
        # registration, collision fail-closed); wave A2b landed the L1
        # compiled-ir install gate.  Still honestly missing: render/runtime
        # mediation (P2) and plugin capability invocation — plugin providers
        # carry a real invoker that answers missing_capability until the P2
        # bridge exists.  agents-design is an optional capability: without it
        # the compiled-ir gate fails closed to missing_capability, so the
        # gate transcript is honestly-missing rather than a fake pass.
        try:
            import agents_design  # noqa: F401
        except ImportError:
            return {
                "plugin.install": (
                    "agents-design is not installed: the L1 compiled-ir "
                    "install gate cannot verify (fails closed to missing_capability)"
                )
            }
        return {}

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
