"""Kernel turn lifecycle: provider-resolved execution, leases, multi-host routing.

The kernel never executes turns itself.  Execution is delegated to a registered
turn provider (production: the agents-harness/agents-relay loop machinery; the
conformance backend: a deterministic scripted provider).  The kernel owns:

- turn/operation identity and the turn registry;
- the multi-host dispatch decision (session:host binding, hop guard, forwarding);
- run-lock lease orchestration through the registered router;
- the stream contract: snapshot rows on the ``turn`` topic, typed token/steer
  deltas, and exactly one terminal ``turn_end`` per operation.

Provider contract (internal interface, not a wire contract):

- ``provider.start(request, sink) -> handle`` spawns asynchronous execution and
  returns immediately.  ``request`` is a plain-data ``TurnRequest``; ``sink``
  is the kernel-owned event sink the provider MUST eventually settle exactly
  once (``complete``/``fail``/``cancelled``).  Token output is reported through
  ``sink.token(text)``; auxiliary streaming signals through ``sink.event``.
- ``handle.cancel() -> bool`` is a synchronous signal hook (same shape as the
  relay's run-entry cancel event); it never waits for exit.  The provider
  worker observes the signal and settles the turn with the ``cancelled``
  error code through the sink.
- ``handle.steer(text) -> bool`` delivers mid-run input through the provider's
  execution control channel (the harness steer file in production).  Delivery
  is best-effort, matching the legacy ``/v1/inject`` control plane.

Router contract (multi-host seam):

- ``resolve_target(session_id, workspace_id) -> str`` — the session:host
  binding (``""`` when unbound/local).
- ``session_state(session_id, workspace_id) -> dict`` — slow binding state,
  at least ``{"wip_unpushed": bool}``.
- ``is_own_host(host_id) -> bool``.
- ``acquire_lease(workspace_id, session_id, operation_id) -> dict | None`` —
  None when held; a conflict payload carrying ``run_id`` of the holder when
  contested, or ``status``/``error`` for fabric failures.
- ``release_lease(workspace_id, session_id, operation_id) -> None``.
- ``forward(host_id, envelope, hop_count) -> dict`` — unary forwarding of the
  submit envelope to the executing host.  Raises ``HostUnreachable`` when no
  transport path exists; raises ``VerbError`` for everything else (including
  pass-through of the remote error envelope).
"""
from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

from .errors import VerbError
from .events import deepcopy_json

HOP_LIMIT = 8
MAX_TURN_RECORDS = 512


class HostUnreachable(Exception):
    """Internal signal: no forwarding transport path to the bound host exists."""


@dataclass
class TurnRequest:
    """Plain-data execution request handed to the turn provider."""

    turn_id: str
    operation_id: str
    workspace_id: str
    session_id: str
    text: str
    input: dict[str, Any] = field(default_factory=dict)
    persona_id: str = ""
    host_id: str = ""
    caller: dict[str, Any] = field(default_factory=dict)
    params: dict[str, Any] = field(default_factory=dict)
    transport: str = ""


class LocalTurnRouter:
    """Default single-host router: in-memory lease table, no forwarding fabric.

    Bare in-process kernels (CLI embeddings, minimal test harnesses) still get
    the one-run-per-(workspace, session) kernel invariant.  A host that is not
    this host is simply unreachable: there is no fabric that could even probe
    it, so ``host_offline`` is the honest failure rather than silent local
    execution.
    """

    def __init__(self, own_host_id: str):
        self.own_host_id = str(own_host_id or "")
        self._lock = threading.Lock()
        self._leases: dict[tuple[str, str], str] = {}

    def resolve_target(self, session_id: str, workspace_id: str) -> str:
        return ""

    def session_state(self, session_id: str, workspace_id: str) -> dict[str, Any]:
        return {"wip_unpushed": False}

    def is_own_host(self, host_id: str) -> bool:
        return not host_id or host_id == self.own_host_id

    def acquire_lease(self, workspace_id: str, session_id: str, operation_id: str) -> dict[str, Any] | None:
        with self._lock:
            key = (workspace_id, session_id)
            holder = self._leases.get(key)
            if holder is not None and holder != operation_id:
                return {
                    "error": "lease_held",
                    "run_id": holder,
                    "holder": holder,
                    "status": 409,
                }
            self._leases[key] = operation_id
        return None

    def release_lease(self, workspace_id: str, session_id: str, operation_id: str) -> None:
        with self._lock:
            key = (workspace_id, session_id)
            if self._leases.get(key) == operation_id:
                self._leases.pop(key, None)

    def forward(self, host_id: str, envelope: dict[str, Any], hop_count: int) -> dict[str, Any]:
        raise HostUnreachable(f"no multi-host routing fabric is registered for host {host_id!r}")


class _TurnSink:
    """Kernel-owned per-turn event sink handed to the provider."""

    def __init__(self, manager: "TurnManager", turn_id: str):
        self._manager = manager
        self.turn_id = turn_id

    def token(self, text: str) -> None:
        self._manager.emit_token(self.turn_id, text)

    def event(self, kind: str, payload: dict[str, Any]) -> None:
        self._manager.emit_event(self.turn_id, kind, payload)

    def complete(self, result: dict[str, Any]) -> None:
        self._manager.settle(self.turn_id, result=result)

    def fail(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        self._manager.settle(self.turn_id, error_code=code, error_message=message, details=details)

    def cancelled(self, message: str = "operation was explicitly cancelled") -> None:
        self._manager.settle(self.turn_id, error_code="cancelled", error_message=message)


class TurnManager:
    """Kernel-owned turn registry, execution orchestration, and stream projection."""

    def __init__(self, hub, error_shape: Callable[[str, str, dict[str, Any] | None], dict[str, Any]], own_host_id: str):
        self.hub = hub
        self.error_shape = error_shape
        self.own_host_id = str(own_host_id or "")
        self._lock = threading.RLock()
        self._provider = None
        self.router: Any = LocalTurnRouter(own_host_id)
        self._turns: dict[str, dict[str, Any]] = {}
        self._terminal_published: set[str] = set()
        self._start_listeners: list[Callable[[dict[str, Any]], None]] = []

    # --------------------------------------------------------------
    # registration seams

    def register_provider(self, provider) -> None:
        with self._lock:
            self._provider = provider

    def unregister_provider(self) -> None:
        with self._lock:
            self._provider = None

    def register_router(self, router) -> None:
        with self._lock:
            self.router = router

    @property
    def provider(self):
        with self._lock:
            return self._provider

    def on_turn_started(self, callback: Callable[[dict[str, Any]], None]) -> Callable[[], None]:
        """Register a turn-start listener; returns an idempotent unsubscribe."""
        with self._lock:
            self._start_listeners.append(callback)

        def unsubscribe() -> None:
            with self._lock:
                try:
                    self._start_listeners.remove(callback)
                except ValueError:
                    pass

        return unsubscribe

    # --------------------------------------------------------------
    # snapshot bookkeeping (the turn topic's incremental==recompute shape:
    # {"turns": {<turn_id>: {operation_id, session_id, status, tokens, steers}}})

    def _register_snapshot_row(self, record: dict[str, Any]) -> None:
        with self.hub.lock:
            self.hub.state["turn"].setdefault("turns", {})[record["turn_id"]] = {
                "operation_id": record["operation_id"],
                "session_id": record["session_id"],
                "status": "running",
                "memory_context": deepcopy_json(record.get("memory_context") or {}),
                "tokens": [],
                "steers": [],
            }

    def _mutate_snapshot(self, turn_id: str, mutator) -> None:
        with self.hub.lock:
            row = self.hub.state["turn"].setdefault("turns", {}).get(turn_id)
            if row is not None:
                mutator(row)

    # --------------------------------------------------------------
    # submit / steer / cancel verb cores

    @staticmethod
    def _memory_context(
        workspace_id: str,
        input_obj: dict[str, Any],
        caller: dict[str, Any],
        *,
        hop_count: int,
        transport: str = "inproc",
    ) -> dict[str, Any]:
        """Best-effort execution-local plane record for this kernel process."""
        try:
            from agents_workspace import Host

            from ..actorplane import build_memory_context

            # Actor identity is transport-authenticated context only: the
            # caller-supplied ABI ``input`` object is never authoritative, so
            # a client cannot spoof memory provenance with a forged uid.
            # ``_klanker_legacy`` is trusted only on the server-mediated
            # legacy ingress (and same-process inproc callers) that construct
            # it — a direct ABI submit passes ``params.input`` verbatim and
            # could otherwise smuggle a forged legacy actor.
            # ``declared_planeless`` is likewise never client-toggleable on
            # turn.submit (Ruling #281) and stays False here.
            actor = {}
            legacy_actor: Any = {}
            if transport in ("legacy-http", "inproc"):
                legacy = input_obj.get("_klanker_legacy") if isinstance(input_obj, dict) else {}
                legacy_actor = legacy.get("actor") if isinstance(legacy, dict) else {}
            for row in (legacy_actor, caller.get("actor"), caller):
                if isinstance(row, dict) and (row.get("uid") or row.get("member_id")):
                    actor = row
                    break
            ws = Host.from_env().workspace(workspace_id) if workspace_id else Host.from_env().select_workspace()
            return build_memory_context(
                ws,
                actor or None,
                source="routed" if hop_count > 0 else "local",
            )
        except Exception:  # noqa: BLE001 - missing workspace proof means no plane
            return {"uid": None, "plane_dir": None, "source": "none", "declared_planeless": False}

    def submit(
        self,
        *,
        workspace_id: str,
        session_id: str,
        text: str,
        input_obj: dict[str, Any],
        persona_id: str,
        host_id: str,
        hop_count: int,
        lease_conf: dict[str, Any] | None,
        caller: dict[str, Any],
        envelope: dict[str, Any],
        transport: str = "inproc",
    ) -> dict[str, Any]:
        provider = self.provider
        if provider is None:
            raise VerbError(
                "missing_capability",
                "no turn execution provider is registered on this kernel",
                {"surface": "turn.submit", "wave": "A1b"},
            )
        router = self.router
        target_host = host_id or str(router.resolve_target(session_id, workspace_id) or "")
        if target_host and not router.is_own_host(target_host):
            return self._forward_submit(
                router,
                target_host,
                envelope,
                hop_count,
                session_id=session_id,
                workspace_id=workspace_id,
            )

        turn_id = f"turn-{uuid.uuid4().hex[:12]}"
        operation_id = f"op-turn-{uuid.uuid4().hex[:12]}"
        acquire = True
        if isinstance(lease_conf, dict):
            acquire = bool(lease_conf.get("acquire", True))
        if acquire:
            conflict = router.acquire_lease(workspace_id, session_id, operation_id)
            if conflict is not None:
                status = int(conflict.get("status") or 409) if isinstance(conflict, dict) else 409
                if status == 409:
                    raise VerbError(
                        "lease_conflict",
                        "run-lock lease for (workspace, session) is already held",
                        {
                            "workspace_id": workspace_id,
                            "session_id": session_id,
                            "holder_operation_id": str(conflict.get("run_id") or conflict.get("holder") or ""),
                        },
                    )
                raise VerbError(
                    "provider_unavailable",
                    f"run-lock lease fabric unavailable: {conflict.get('error') or 'unknown'}",
                    {"workspace_id": workspace_id, "session_id": session_id},
                )

        memory_context = self._memory_context(
            workspace_id,
            input_obj if isinstance(input_obj, dict) else {},
            caller if isinstance(caller, dict) else {},
            hop_count=hop_count,
            transport=transport,
        )
        record = {
            "turn_id": turn_id,
            "operation_id": operation_id,
            "workspace_id": workspace_id,
            "session_id": session_id,
            "persona_id": persona_id,
            "host_id": target_host or self.own_host_id,
            "status": "running",
            "memory_context": memory_context,
            "tokens": [],
            "steers": [],
            "lease_acquired": acquire,
            "handle": None,
        }
        with self._lock:
            self._turns[turn_id] = record
            self._prune_records_locked()
        self._register_snapshot_row(record)

        request = TurnRequest(
            turn_id=turn_id,
            operation_id=operation_id,
            workspace_id=workspace_id,
            session_id=session_id,
            text=text,
            input=deepcopy_json(input_obj),
            persona_id=persona_id,
            host_id=target_host,
            caller=deepcopy_json(caller),
            params=deepcopy_json(envelope.get("params") or {}),
            transport=str(transport or "inproc"),
        )
        sink = _TurnSink(self, turn_id)
        try:
            handle = provider.start(request, sink)
        except VerbError:
            self._abandon_before_start(record)
            raise
        except Exception as exc:
            self._abandon_before_start(record)
            raise VerbError(
                "provider_unavailable",
                f"turn provider failed to start execution: {type(exc).__name__}: {exc}",
                {"surface": "turn.submit"},
            ) from exc
        with self._lock:
            record["handle"] = handle
            listeners = list(self._start_listeners)
        info = {
            "turn_id": turn_id,
            "operation_id": operation_id,
            "workspace_id": workspace_id,
            "session_id": session_id,
            "persona_id": persona_id,
        }
        for listener in listeners:
            try:
                listener(info)
            except Exception:  # noqa: BLE001 - a failing listener never breaks turn.submit
                pass
        return {
            "operation_id": operation_id,
            "turn_id": turn_id,
            "host_id": target_host or self.own_host_id,
            "memory_context": deepcopy_json(memory_context),
            "stream_cursor": self.hub.cursor("turn"),
        }

    def _forward_submit(
        self,
        router,
        target_host: str,
        envelope: dict[str, Any],
        hop_count: int,
        *,
        session_id: str,
        workspace_id: str,
    ) -> dict[str, Any]:
        forwarded = deepcopy_json(envelope)
        forwarded.setdefault("params", {})["hop_count"] = hop_count + 1
        try:
            result = router.forward(target_host, forwarded, hop_count + 1)
        except HostUnreachable:
            state = router.session_state(session_id, workspace_id) or {}
            if state.get("wip_unpushed"):
                raise VerbError(
                    "wip_unpushed",
                    "bound host holds unpushed work; explicit failover is required",
                    {"host_id": target_host, "session_id": session_id},
                )
            raise VerbError(
                "host_offline",
                f"session:host target {target_host} is offline",
                {"host_id": target_host, "session_id": session_id},
            )
        if not isinstance(result, dict):
            raise VerbError(
                "provider_unavailable",
                "forwarded turn.submit returned a malformed result",
                {"host_id": target_host, "surface": "turn.submit.forward"},
            )
        return result

    def _abandon_before_start(self, record: dict[str, Any]) -> None:
        with self._lock:
            self._turns.pop(record["turn_id"], None)
        with self.hub.lock:
            self.hub.state["turn"].setdefault("turns", {}).pop(record["turn_id"], None)
        if record.get("lease_acquired"):
            try:
                self.router.release_lease(record["workspace_id"], record["session_id"], record["operation_id"])
            except Exception:
                pass

    def _prune_records_locked(self) -> None:
        if len(self._turns) <= MAX_TURN_RECORDS:
            return
        terminal = [tid for tid, row in self._turns.items() if row["status"] != "running"]
        for tid in terminal[: max(0, len(self._turns) - MAX_TURN_RECORDS)]:
            self._turns.pop(tid, None)

    # --------------------------------------------------------------
    # event sink endpoints (called by provider workers)

    def emit_token(self, turn_id: str, token: str) -> None:
        with self._lock:
            record = self._turns.get(turn_id)
            if record is None or record["status"] != "running":
                return
            record["tokens"].append(token)
            operation_id = record["operation_id"]

        def mutate(topic_state, turn_id=turn_id, token=token):
            row = topic_state.setdefault("turns", {}).get(turn_id)
            if row is not None:
                row["tokens"].append(token)

        self.hub.publish_delta(
            "turn",
            "append",
            {"operation_id": operation_id, "turn_id": turn_id, "kind": "token", "token": token},
            mutate,
        )

    def emit_event(self, turn_id: str, kind: str, payload: dict[str, Any]) -> None:
        """Ephemeral typed streaming signal (status/thought/tool usage).

        These deltas are not part of the persisted snapshot shape — the turn
        topic snapshot is exactly the turns table — so they never mutate it,
        matching the legacy /v1/stream ephemerality of progress events.
        """
        with self._lock:
            record = self._turns.get(turn_id)
            if record is None or record["status"] != "running":
                return
            operation_id = record["operation_id"]
        body = deepcopy_json(payload) if isinstance(payload, dict) else {}
        body.update({"operation_id": operation_id, "turn_id": turn_id, "kind": kind})
        self.hub.publish_delta("turn", "append", body)

    def settle(
        self,
        turn_id: str,
        *,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
        error_message: str = "turn failed",
        details: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            record = self._turns.get(turn_id)
            if record is None or turn_id in self._terminal_published:
                return
            self._terminal_published.add(turn_id)
            status = "settled" if error_code is None else ("cancelled" if error_code == "cancelled" else "failed")
            record["status"] = status
            operation_id = record["operation_id"]
            memory_context = deepcopy_json(record.get("memory_context") or {})
        # The snapshot status transition is committed before the terminal is
        # published so gap-repair baselines never resurrect a running state
        # for an operation whose terminal a client already observed.
        self._mutate_snapshot(turn_id, lambda row: row.__setitem__("status", status))
        if error_code is None:
            body = {"turn_id": turn_id}
            if isinstance(result, dict):
                body.update(deepcopy_json(result))
            body["memory_context"] = memory_context
            self.hub.publish_terminal("turn", "turn_end", operation_id, result=body)
        else:
            err_details = dict(details or {})
            err_details.setdefault("memory_context", memory_context)
            self.hub.publish_terminal(
                "turn",
                "turn_end",
                operation_id,
                error=self.error_shape(error_code, error_message, err_details),
            )
        if record.get("lease_acquired"):
            try:
                self.router.release_lease(record["workspace_id"], record["session_id"], operation_id)
            except Exception:
                pass

    # --------------------------------------------------------------
    # steer / cancel

    def _find_turn(self, params: dict[str, Any]) -> dict[str, Any] | None:
        with self._lock:
            if params.get("turn_id"):
                return self._turns.get(params["turn_id"])
            if params.get("operation_id"):
                for turn in self._turns.values():
                    if turn["operation_id"] == params["operation_id"]:
                        return turn
            if params.get("session_id"):
                matches = [
                    turn
                    for turn in self._turns.values()
                    if turn["session_id"] == params["session_id"] and turn["status"] == "running"
                ]
                if matches:
                    return matches[-1]
        return None

    def peek(self, turn_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._turns.get(turn_id)
            if row is None:
                return None
            return {key: deepcopy_json(value) for key, value in row.items() if key != "handle"}

    def list(self, *, running_only: bool = False) -> list[dict[str, Any]]:
        """Plain-data registry scan for in-process control-plane adapters.

        This is intentionally not an abi/v1 wire verb: legacy compatibility
        routes need sweep semantics (``/v1/chat/stop``) that are broader than
        the kernel's single-turn cancel/steer verbs.  Handles and potentially
        large token/steer payload buffers remain private execution state and
        are never exposed here.
        """
        omitted = {"handle", "tokens", "steers"}
        with self._lock:
            rows = []
            for row in self._turns.values():
                if running_only and row.get("status") != "running":
                    continue
                rows.append({key: deepcopy_json(value) for key, value in row.items() if key not in omitted})
            return rows

    def steer(self, *, turn_id: str, operation_id: str, text: str) -> dict[str, Any]:
        with self._lock:
            record = self._turns.get(turn_id)
            if record is None or record["status"] != "running":
                raise VerbError("not_found", "active turn not found", {"turn_id": turn_id})
            record["steers"].append(text)
            handle = record["handle"]
        # The steer delta is queued BEFORE the provider is signalled so a
        # steer-gated execution can never race token output ahead of the
        # steer frame on the stream.
        def mutate(topic_state, turn_id=turn_id, text=text):
            row = topic_state.setdefault("turns", {}).get(turn_id)
            if row is not None:
                row["steers"].append(text)

        self.hub.publish_delta(
            "turn",
            "append",
            {"operation_id": operation_id, "turn_id": turn_id, "kind": "steer", "text": text},
            mutate,
        )
        if handle is not None:
            try:
                handle.steer(text)
            except Exception:
                # Steer delivery is best-effort by control-plane design (the
                # legacy /v1/inject surface has the same semantics); the steer
                # frame on the bus is the accepted record of the request.
                pass
        return {"accepted": True, "turn_id": turn_id}

    def cancel(self, record: dict[str, Any]) -> dict[str, Any]:
        if record["status"] == "running":
            handle = record["handle"]
            if handle is not None:
                try:
                    handled = bool(handle.cancel())
                except Exception as exc:
                    raise VerbError(
                        "provider_unavailable",
                        f"turn provider cancellation signal failed: {type(exc).__name__}: {exc}",
                        {"turn_id": record["turn_id"], "surface": "turn.cancel.provider"},
                    ) from exc
                if not handled:
                    raise VerbError(
                        "provider_unavailable",
                        "turn provider rejected the cancellation signal",
                        {"turn_id": record["turn_id"], "surface": "turn.cancel.provider"},
                    )
        return {"cancelled": True, "turn_id": record["turn_id"], "operation_id": record["operation_id"]}
