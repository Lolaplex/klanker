"""Kernel-side Desktop -> Daemon reverse-RPC plane for ``host.*`` (abi/v1 §9).

Wave A3a.  ``klankerd`` is the HTTP server; the Tauri desktop is a client.
The desktop opens one authenticated SSE downstream
(``GET /v1/abi/host-rpc/stream``) and answers ``rpc-req`` frames upstream
(``POST /v1/abi/host-rpc/respond``).  This module is the transport-agnostic
registry the HTTP binding drives: device -> provider rows, per-device frame
queues, in-flight request settlement, and heartbeat liveness.

Spec-silence rulings pinned here (each is fail-closed and auditable):

1. **Device identity is credential-derived.**  The binding resolves
   ``device_id`` from the paired-device token (``agents_relay`` device
   credentials); frames carrying a different ``device_id`` are refused
   ``forbidden``.  Admin/cookie credentials carry no device identity and are
   refused on both host-rpc routes.
2. **Registrations are host-scoped.**  A device may only declare
   ``host.*`` capability ids — a paired device must never shadow core or
   plugin providers by claiming arbitrary capability ids.
3. **One live stream per device.**  A second attach (reconnect) supersedes
   and closes the older session, matching the ``agents-relay`` channel.py
   one-connected-device-one-channel precedent.
4. **Heartbeat windows.**  The daemon emits ``rpc-heartbeat`` downstream on
   ``heartbeat_interval_ms`` cadence.  Upstream ``rpc-heartbeat`` (or any
   other authenticated frame) refreshes ``last_heartbeat``.  Missing
   ``heartbeat_miss_ms`` closes the session, marks the device's providers
   ``missing`` (disabled rows, invisible to resolve/list), and settles
   in-flight requests ``timeout``.  Restoration requires reconnect +
   ``rpc-register`` — resumed heartbeats alone never restore providers.
5. **Stale answers are dropped, not errors.**  An ``rpc-res`` for an unknown
   or already-settled ``req_id`` is acknowledged ``settled: false`` — late
   answers are a normal reconnect/timeout race, not a wire violation.
6. **Timeout threading.**  ``capability.invoke``'s ``timeout_ms`` reaches
   host invokers through the invocation scope; ``DEFAULT_INVOKE_TIMEOUT_MS``
   applies when the caller omits it.
7. **Plugin gating.**  Host providers carry ``plugin_requires_grant`` =
   ``cap:<capability_id>`` so plugin callers need an explicit grant while
   operator/cli/remote-device callers are unaffected (daemon-abi-v1 §9.6).
"""
from __future__ import annotations

import queue
import threading
import time
import uuid
from typing import Any, Callable

from .errors import ERROR_CODES, VerbError
from .events import deepcopy_json

DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
DEFAULT_HEARTBEAT_MISS_MS = 45_000
DEFAULT_INVOKE_TIMEOUT_MS = 30_000
HOST_CAPABILITY_PREFIX = "host."

_UPSTREAM_FRAMES = {"rpc-register", "rpc-res", "rpc-heartbeat"}
_FRAME_KEYS = {
    "rpc-register": {"frame", "device_id", "capabilities"},
    "rpc-res": {"frame", "device_id", "req_id", "ok", "result", "error"},
    "rpc-heartbeat": {"frame", "device_id", "ts"},
}
_REGISTRATION_KEYS = {"capability_id", "affordances", "schema"}


def provider_id_for(device_id: str) -> str:
    """Capability-registry provider id for a connected desktop device."""
    return f"host.{device_id}"


def validate_upstream_frame(frame: Any) -> dict[str, Any]:
    """Validate an upstream POST body against reverse-rpc.schema.json shapes.

    Production validation is hand-rolled against the normative schema (the
    kernel has no ``jsonschema`` dependency — that package is conformance
    harness-only).  Unknown frames and extra fields are refused.
    """
    if not isinstance(frame, dict):
        raise VerbError("invalid_request", "host-rpc frame must be a JSON object")
    kind = frame.get("frame")
    if kind not in _UPSTREAM_FRAMES:
        raise VerbError(
            "invalid_request",
            "host-rpc upstream frame must be rpc-register, rpc-res, or rpc-heartbeat",
            {"frame": kind},
        )
    extra = sorted(set(frame) - _FRAME_KEYS[kind])
    if extra:
        raise VerbError("invalid_request", f"host-rpc {kind} has unknown field(s): {', '.join(extra)}")
    if not isinstance(frame.get("device_id"), str) or not frame["device_id"]:
        raise VerbError("invalid_request", f"host-rpc {kind} requires a non-empty device_id")
    if kind == "rpc-register":
        capabilities = frame.get("capabilities")
        if not isinstance(capabilities, list):
            raise VerbError("invalid_request", "rpc-register requires a capabilities array")
        for item in capabilities:
            if not isinstance(item, dict):
                raise VerbError("invalid_request", "rpc-register capabilities entries must be objects")
            extra_keys = sorted(set(item) - _REGISTRATION_KEYS)
            if extra_keys:
                raise VerbError(
                    "invalid_request",
                    f"rpc-register capability entry has unknown field(s): {', '.join(extra_keys)}",
                )
            capability_id = item.get("capability_id")
            if not isinstance(capability_id, str) or not capability_id.startswith(HOST_CAPABILITY_PREFIX):
                raise VerbError(
                    "invalid_request",
                    "rpc-register only accepts host.* capability ids",
                    {"capability_id": capability_id},
                )
            affordances = item.get("affordances")
            if affordances is not None and (
                not isinstance(affordances, list) or any(not isinstance(a, str) for a in affordances)
            ):
                raise VerbError("invalid_request", "rpc-register capability affordances must be an array of strings")
            if "schema" in item and not isinstance(item["schema"], dict):
                raise VerbError("invalid_request", "rpc-register capability schema must be an object")
    elif kind == "rpc-res":
        if not isinstance(frame.get("req_id"), str) or not frame["req_id"]:
            raise VerbError("invalid_request", "rpc-res requires a non-empty req_id")
        if not isinstance(frame.get("ok"), bool):
            raise VerbError("invalid_request", "rpc-res requires boolean ok")
        error = frame.get("error")
        if error is not None:
            if not isinstance(error, dict) or not isinstance(error.get("code"), str) or not isinstance(error.get("message"), str):
                raise VerbError("invalid_request", "rpc-res error must use the abi/v1 error shape")
    elif kind == "rpc-heartbeat":
        ts = frame.get("ts")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool):
            raise VerbError("invalid_request", "rpc-heartbeat requires numeric ts")
    return frame


class HostRpcSession:
    """One connected device's downstream frame queue (the SSE channel)."""

    def __init__(self, device_id: str):
        self.device_id = device_id
        self.queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.active = True

    def push(self, frame: dict[str, Any]) -> None:
        if self.active:
            self.queue.put(deepcopy_json(frame))

    def next_frame(self, timeout_ms: int = 1000) -> dict[str, Any]:
        try:
            item = self.queue.get(timeout=max(timeout_ms, 1) / 1000.0)
        except queue.Empty as exc:
            raise TimeoutError(f"timed out after {timeout_ms} ms waiting for host-rpc frame") from exc
        if item is None:
            raise RuntimeError("host-rpc session is closed")
        return item

    def close(self) -> None:
        if self.active:
            self.active = False
            self.queue.put(None)


class HostRpcRegistry:
    """Device -> provider rows, downstream queues, and in-flight settlement.

    Registration writes through into the shared ``CapabilityRegistry`` as
    device-scoped providers (``device_id`` on the provider row, origin
    ``host``), so §9 targeting rules — explicit ``device_id``, sole-device
    resolution, zero -> ``missing``, multiple -> ``ambiguous`` — are served
    by the existing resolver instead of a parallel targeting engine.
    """

    def __init__(
        self,
        capabilities,
        *,
        heartbeat_interval_ms: int = DEFAULT_HEARTBEAT_INTERVAL_MS,
        heartbeat_miss_ms: int = DEFAULT_HEARTBEAT_MISS_MS,
        default_timeout_ms: int = DEFAULT_INVOKE_TIMEOUT_MS,
        clock: Callable[[], float] = time.monotonic,
        auto_sweep: bool = True,
    ):
        self.capabilities = capabilities
        self.heartbeat_interval_ms = int(heartbeat_interval_ms)
        self.heartbeat_miss_ms = int(heartbeat_miss_ms)
        self.default_timeout_ms = int(default_timeout_ms)
        self._clock = clock
        self._lock = threading.RLock()
        self._devices: dict[str, dict[str, Any]] = {}
        self._pending: dict[str, dict[str, Any]] = {}
        self._closed = False
        self._sweep_stop = threading.Event()
        self._sweep_thread: threading.Thread | None = None
        if auto_sweep:
            self._sweep_thread = threading.Thread(
                target=self._sweep_loop,
                name="host-rpc-heartbeat-sweep",
                daemon=True,
            )
            self._sweep_thread.start()

    # --------------------------------------------------------------
    # device/session lifecycle

    def attach(self, device_id: str) -> HostRpcSession:
        """Open a downstream session for a credential-identified device.

        A second attach supersedes the previous session — the reconnect
        semantics of the channel.py precedent.
        """
        if not device_id:
            raise VerbError("invalid_request", "host-rpc stream requires a device identity")
        session = HostRpcSession(device_id)
        with self._lock:
            if self._closed:
                raise VerbError("provider_unavailable", "host-rpc registry is closed")
            row = self._devices.setdefault(
                device_id,
                {
                    "device_id": device_id,
                    "capabilities": [],
                    "declared": [],
                    "registered_at": None,
                    "last_heartbeat": None,
                    "session": None,
                    "status": "connected",
                },
            )
            previous = row["session"]
            row["session"] = session
            row["last_heartbeat"] = self._clock()
            if previous is not None:
                # Supersede = reconnect: the previously declared provider set
                # goes missing until the device re-registers (§9.4), and its
                # stale in-flight req_ids settle timeout rather than leaking
                # into the new connection's frame stream.
                row["status"] = "missing"
                for pending in self._pending.values():
                    if pending["device_id"] == device_id:
                        pending["error"] = {
                            "code": "timeout",
                            "message": f"host device {device_id} reconnected before answering",
                        }
                        pending["event"].set()
        if previous is not None:
            self.capabilities.set_provider_enabled(provider_id_for(device_id), False)
            previous.close()
        return session

    def detach(self, device_id: str, session: HostRpcSession) -> None:
        """Close a downstream session: providers go ``missing``, pending
        requests settle ``timeout``.  A stale (superseded) session closing is
        a no-op — the newer session owns the device row."""
        self._drop_session(device_id, session)

    def _drop_session(self, device_id: str, session: HostRpcSession) -> None:
        settle: list[dict[str, Any]] = []
        with self._lock:
            row = self._devices.get(device_id)
            if row is None or row.get("session") is not session:
                return
            row["session"] = None
            row["status"] = "missing"
            for pending in self._pending.values():
                if pending["device_id"] == device_id:
                    pending["error"] = {
                        "code": "timeout",
                        "message": f"host device {device_id} disconnected before answering",
                    }
                    pending["event"].set()
                    settle.append(pending)
        # Providers of a disconnected device are missing until re-register —
        # rows stay (disabled) so workspace pins survive the reconnect.
        self.capabilities.set_provider_enabled(provider_id_for(device_id), False)
        session.close()

    def _touch(self, device_id: str) -> None:
        with self._lock:
            row = self._devices.get(device_id)
            if row is not None:
                row["last_heartbeat"] = self._clock()

    def _has_session(self, device_id: str) -> bool:
        with self._lock:
            row = self._devices.get(device_id)
            session = row.get("session") if row else None
            return bool(session is not None and session.active)

    # --------------------------------------------------------------
    # upstream frames (POST /v1/abi/host-rpc/respond)

    def handle_frame(self, credential_device_id: str, frame: Any) -> dict[str, Any]:
        """Validate and apply one upstream frame from a device."""
        validated = validate_upstream_frame(frame)
        if validated["device_id"] != credential_device_id:
            raise VerbError(
                "forbidden",
                "host-rpc frame device_id does not match the authenticated device credential",
                {"credential_device_id": credential_device_id, "frame_device_id": validated["device_id"]},
            )
        kind = validated["frame"]
        if kind == "rpc-register":
            return self._apply_register(credential_device_id, validated["capabilities"])
        if kind == "rpc-res":
            return self._apply_response(credential_device_id, validated)
        # rpc-heartbeat upstream: proves liveness but never restores a
        # missing device — restoration is re-register only (ruling 4).
        if not self._has_session(credential_device_id):
            raise VerbError(
                "invalid_request",
                "rpc-heartbeat requires an open host-rpc stream",
                {"device_id": credential_device_id},
            )
        self._touch(credential_device_id)
        return {"accepted": True}

    def _apply_register(self, device_id: str, capabilities: list[dict[str, Any]]) -> dict[str, Any]:
        with self._lock:
            row = self._devices.get(device_id)
            session = row.get("session") if row else None
            if row is None or session is None or not session.active:
                raise VerbError(
                    "invalid_request",
                    "rpc-register requires an open host-rpc stream",
                    {"device_id": device_id},
                )
            row["status"] = "active"
            row["registered_at"] = time.time()
            row["last_heartbeat"] = self._clock()
            row["capabilities"] = [item["capability_id"] for item in capabilities]
            row["declared"] = deepcopy_json(capabilities)
        provider_id = provider_id_for(device_id)
        # Re-register replaces the declared set atomically from the device's
        # perspective: remove stale rows first, then register each declared
        # capability.  A collision (same id, different declared shape) fails
        # the whole registration loud and leaves no half-registered device.
        self.capabilities.unregister_provider(provider_id)
        try:
            for item in capabilities:
                capability_id = item["capability_id"]
                declared_schema = item.get("schema")
                self.capabilities.register(
                    capability_id,
                    provider_id=provider_id,
                    rank=50,
                    origin="host",
                    affordances=list(item.get("affordances") or ["sync"]),
                    device_id=device_id,
                    plugin_requires_grant=f"cap:{capability_id}",
                    signature=deepcopy_json(declared_schema) if declared_schema is not None else None,
                    invoker=self._make_invoker(device_id, capability_id),
                )
        except Exception:
            self.capabilities.unregister_provider(provider_id)
            with self._lock:
                row = self._devices.get(device_id)
                if row is not None:
                    row["status"] = "missing"
                    row["capabilities"] = []
                    row["declared"] = []
            raise
        return {
            "registered": True,
            "device_id": device_id,
            "capabilities": [item["capability_id"] for item in capabilities],
        }

    def _apply_response(self, device_id: str, frame: dict[str, Any]) -> dict[str, Any]:
        req_id = frame["req_id"]
        with self._lock:
            pending = self._pending.get(req_id)
            if pending is None or pending["device_id"] != device_id:
                return {
                    "accepted": True,
                    "settled": False,
                    "reason": "unknown or stale req_id",
                }
            if frame["ok"]:
                pending["result"] = deepcopy_json(frame.get("result"))
            else:
                pending["error"] = deepcopy_json(frame.get("error")) or {
                    "code": "provider_unavailable",
                    "message": "host device returned a failure without an error shape",
                }
            pending["event"].set()
            row = self._devices.get(device_id)
            if row is not None:
                row["last_heartbeat"] = self._clock()
        return {"accepted": True, "settled": True}

    # --------------------------------------------------------------
    # invocation (capability invoker path)

    def _make_invoker(self, device_id: str, capability_id: str):
        def invoker(params: dict[str, Any], caller: dict[str, Any], scope: dict[str, Any]) -> Any:
            timeout_ms = None
            if isinstance(scope, dict):
                timeout_ms = scope.get("timeout_ms")
            return self.invoke(device_id, capability_id, params, timeout_ms, caller)

        return invoker

    def invoke(
        self,
        device_id: str,
        capability_id: str,
        params: dict[str, Any],
        timeout_ms: int | None,
        caller: dict[str, Any],
    ) -> Any:
        """Dispatch ``rpc-req`` to a connected device and await ``rpc-res``.

        ``caller`` is the kernel-derived abi/v1 caller carried for audit and
        future mediation; the plugin grant gate was already applied at
        capability resolution.
        """
        del caller  # carried for the provider contract; not an invoke input
        if timeout_ms is None:
            timeout_ms = self.default_timeout_ms
        if not isinstance(timeout_ms, int) or isinstance(timeout_ms, bool) or timeout_ms < 1:
            raise VerbError("invalid_request", "host-rpc timeout_ms must be a positive integer")
        req_id = f"rpc-{uuid.uuid4().hex[:12]}"
        pending = {
            "req_id": req_id,
            "device_id": device_id,
            "capability_id": capability_id,
            "event": threading.Event(),
            "result": None,
            "error": None,
            "cancel_requested": False,
        }
        with self._lock:
            if self._closed:
                raise VerbError("provider_unavailable", "host-rpc registry is closed")
            row = self._devices.get(device_id)
            session = row.get("session") if row else None
            if row is None or row.get("status") != "active" or session is None or not session.active:
                raise VerbError(
                    "missing_capability",
                    f"host device {device_id} is not connected",
                    {"device_id": device_id, "capability_id": capability_id},
                )
            self._pending[req_id] = pending
            session.push(
                {
                    "frame": "rpc-req",
                    "device_id": device_id,
                    "req_id": req_id,
                    "capability_id": capability_id,
                    "params": deepcopy_json(params),
                    "timeout_ms": timeout_ms,
                }
            )
        deadline = self._clock() + timeout_ms / 1000.0
        while True:
            remaining = deadline - self._clock()
            if remaining <= 0 or pending["event"].wait(min(remaining, 0.05)):
                break
        with self._lock:
            self._pending.pop(req_id, None)
        if pending["event"].is_set():
            error = pending["error"]
            if error is None:
                return deepcopy_json(pending["result"])
            code = str(error.get("code") or "provider_unavailable")
            if code not in ERROR_CODES:
                code = "provider_unavailable"
            details = error.get("details") if isinstance(error.get("details"), dict) else {}
            raise VerbError(
                code,
                str(error.get("message") or "host device returned a failure"),
                {**details, "device_id": device_id, "capability_id": capability_id, "req_id": req_id},
            )
        raise VerbError(
            "timeout",
            f"host capability call timed out after {timeout_ms} ms",
            {"device_id": device_id, "capability_id": capability_id, "req_id": req_id, "timeout_ms": timeout_ms},
        )

    def cancel(self, req_id: str) -> bool:
        """Enqueue ``rpc-cancel`` for an in-flight request.

        The request stays pending: the desktop must still answer ``rpc-res``
        (spec §9.5), so settlement arrives as a ``cancelled`` error or the
        deadline fires.
        """
        with self._lock:
            pending = self._pending.get(req_id)
            if pending is None:
                return False
            pending["cancel_requested"] = True
            row = self._devices.get(pending["device_id"])
            session = row.get("session") if row else None
            if session is not None and session.active:
                session.push(
                    {
                        "frame": "rpc-cancel",
                        "device_id": pending["device_id"],
                        "req_id": req_id,
                    }
                )
            return True

    # --------------------------------------------------------------
    # heartbeat sweep and diagnostics

    def _sweep_loop(self) -> None:
        while not self._sweep_stop.wait(max(0.25, self.heartbeat_interval_ms / 4000.0)):
            try:
                self.sweep()
            except Exception:  # noqa: BLE001 - liveness sweep must never die
                pass

    def sweep(self) -> list[str]:
        """Close sessions whose heartbeat window expired; return device ids."""
        now = self._clock()
        stale: list[tuple[str, HostRpcSession]] = []
        with self._lock:
            for device_id, row in self._devices.items():
                session = row.get("session")
                last = row.get("last_heartbeat")
                if session is not None and session.active and last is not None:
                    if (now - last) * 1000.0 > self.heartbeat_miss_ms:
                        stale.append((device_id, session))
        for device_id, session in stale:
            self._drop_session(device_id, session)
        return [device_id for device_id, _session in stale]

    def devices(self) -> list[dict[str, Any]]:
        """Public device rows for diagnostics/control-plane inspection."""
        with self._lock:
            return [
                {
                    "device_id": row["device_id"],
                    "capabilities": list(row["capabilities"]),
                    "registered_at": row["registered_at"],
                    "status": row["status"],
                    "connected": bool(row.get("session") is not None and row["session"].active),
                }
                for row in sorted(self._devices.values(), key=lambda r: r["device_id"])
            ]

    def pending(self) -> list[dict[str, Any]]:
        """In-flight request snapshot for control-plane inspection/cancel."""
        with self._lock:
            return [
                {
                    "req_id": p["req_id"],
                    "device_id": p["device_id"],
                    "capability_id": p["capability_id"],
                    "cancel_requested": p["cancel_requested"],
                }
                for p in self._pending.values()
            ]

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            sessions = [
                (row["device_id"], row["session"])
                for row in self._devices.values()
                if row.get("session") is not None
            ]
        self._sweep_stop.set()
        if self._sweep_thread is not None:
            self._sweep_thread.join(timeout=2.0)
        for device_id, session in sessions:
            self._drop_session(device_id, session)
