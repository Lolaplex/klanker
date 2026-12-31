"""Transport-agnostic abi/v1 kernel dispatcher."""
from __future__ import annotations

import base64
import re
import threading
import time
import uuid
from collections import OrderedDict
from typing import Any, Callable

from .approvals import ApprovalStore
from .audit import CapabilityAuditLog
from .blobs import BlobStore, SHA256_RE
from .callers import attenuate_caller, is_plugin, local_process_caller, validate_caller, workspace_allowed, grant_allowed
from .capabilities import CapabilityRegistry
from .errors import RETRYABLE_CODES, VerbError, missing_capability
from .events import StreamHub, deepcopy_json
from .host_rpc import HostRpcRegistry
from .jobs import JobRegistry
from .mediation import SecretMediation
from .plugins import BUILT_IN, PluginManager
from .presence import PresenceProjector
from .state import StateStore
from .triggers import TriggerIngress
from .turns import TurnManager

KERNEL_VERBS = [
    "system.health",
    "system.describe",
    "turn.submit",
    "turn.steer",
    "turn.cancel",
    "stream.subscribe",
    "jobs.catalog",
    "jobs.call",
    "jobs.get",
    "jobs.cancel",
    "capability.list",
    "capability.resolve",
    "capability.invoke",
    "capability.pin",
    "capability.unpin",
    "state.get",
    "state.set",
    "state.patch",
    "blob.put",
    "blob.get",
    "blob.stat",
    "plugin.install",
    "plugin.list",
    "plugin.get",
    "plugin.enable",
    "plugin.disable",
    "plugin.uninstall",
    "plugin.reload",
    "plugin.share",
    "approval.list",
    "approval.get",
    "approval.respond",
    "trigger.emit",
]

VERB_RE = re.compile(r"^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$")
SCOPE_KEYS = {"workspace_id", "session_id", "host_id", "device_id", "persona_id"}
ENVELOPE_KEYS = {"schema", "verb", "scope", "params", "idempotency_key", "caller"}
MUTATING_VERBS = {
    "turn.submit",
    "turn.steer",
    "turn.cancel",
    "jobs.call",
    "jobs.cancel",
    "capability.pin",
    "capability.unpin",
    "state.set",
    "state.patch",
    "blob.put",
    "plugin.install",
    "plugin.enable",
    "plugin.disable",
    "plugin.uninstall",
    "plugin.reload",
    "plugin.share",
    "approval.respond",
    "trigger.emit",
}
HOP_LIMIT = 8
IDEMPOTENCY_TTL_SEC = 15 * 60.0
IDEMPOTENCY_MAX_ENTRIES = 1024


class Kernel:
    """The abi/v1 kernel core.

    The dispatcher is transport-agnostic.  Bindings supply an explicit caller;
    the kernel never derives remote identity from ambient process state.  Its
    extension points are explicit registries (capabilities and job providers)
    rather than fixture names hardcoded into production wiring.
    """

    def __init__(
        self,
        *,
        host=None,
        relay_config=None,
        readiness_probe: Callable[[], bool] | None = None,
        include_harness_catalog: bool = True,
        register_core_capabilities: bool = True,
        register_verb_packs: bool = True,
        device_id: str | None = None,
        idempotency_ttl_sec: float = IDEMPOTENCY_TTL_SEC,
    ):
        if host is None:
            try:
                from agents_workspace import Host
            except Exception as exc:
                raise RuntimeError("agents-workspace is required to construct the abi/v1 kernel") from exc
            host = Host.from_env()
        self.host = host
        host_id_attr = getattr(host, "host_id", None)
        host_id = host_id_attr() if callable(host_id_attr) else host_id_attr
        self.host_id = str(host_id or getattr(host, "id", "") or "host-unknown")
        self.device_id = str(device_id or self.host_id)
        self.relay_config = relay_config
        self.readiness_probe = readiness_probe
        self.include_harness_catalog = bool(include_harness_catalog)
        self.idempotency_ttl_sec = float(idempotency_ttl_sec)

        self.hub = StreamHub()
        self.state_store = StateStore(host, on_write=self._on_state_write)
        self.blob_store = BlobStore(host)
        self.capabilities = CapabilityRegistry()
        self.host_rpc = HostRpcRegistry(self.capabilities)
        self.audit = CapabilityAuditLog(host)
        self.capabilities.set_audit(self._capability_audit)
        self.plugins = PluginManager(host, self.capabilities)
        # Durable topics hydrate their baseline from persisted truth so
        # ``incremental == recompute`` holds across kernel restarts, not only
        # for deltas the hub observed in this process.
        self.hub.hydrators["ui-state"] = self.state_store.snapshot
        self.hub.hydrators["plugin"] = self.plugins.snapshot
        self._pins_loaded: set[str] = set()
        self.approvals = ApprovalStore(host, relay_config)
        self.triggers = TriggerIngress(relay_config)
        # Wave A5: derived presence/workshop projections (the hydrators
        # recompute from live seams at baseline time; deltas are bounded
        # patches of the same derive) + secret-mediation tickets.
        self.presence = PresenceProjector(self)
        self.board_presence = None
        self.mediations = SecretMediation(host)
        self.hub.hydrators["presence"] = self.presence.snapshot
        self.hub.hydrators["workshop"] = self.presence.workshop_snapshot

        self.lock = threading.RLock()
        self.idempotency: OrderedDict[tuple[str, str, str, str, str], tuple[float, dict[str, Any]]] = OrderedDict()
        self.cancel_registry: dict[str, Callable[[], bool]] = {}
        self.jobs = JobRegistry(
            self.hub,
            self.error_shape,
            register_operation_cancel=self.register_cancel,
            unregister_operation_cancel=self.unregister_cancel,
        )
        self.turns = TurnManager(self.hub, self.error_shape, self.host_id)
        self.closed = False

        # Wave A4 domain verb packs (§6): capability-resolved core providers
        # bound to the suite adapters.  ``verb_packs`` is the describe-catalog
        # report — per-verb ok/missing/forbidden with reasons.
        self.verb_packs: list[dict[str, Any]] = []
        if register_core_capabilities:
            self._register_core_capabilities()
        if register_verb_packs:
            self._register_verb_packs()

    # ------------------------------------------------------------------
    # envelope and response plumbing

    @staticmethod
    def new_trace_id() -> str:
        return f"trace-{uuid.uuid4().hex[:16]}"

    @staticmethod
    def error_shape(code: str, message: str, details: dict[str, Any] | None = None) -> dict[str, Any]:
        err = {"code": code, "message": message, "retryable": code in RETRYABLE_CODES}
        if details is not None:
            err["details"] = deepcopy_json(details)
        return err

    def error_response(self, trace_id: str, code: str, message: str, details: dict[str, Any] | None = None) -> dict[str, Any]:
        return {
            "schema": "abi/v1",
            "ok": False,
            "trace_id": trace_id,
            "error": self.error_shape(code, message, details),
        }

    def success_response(self, trace_id: str, result: Any) -> dict[str, Any]:
        response = {"schema": "abi/v1", "ok": True, "result": deepcopy_json(result), "trace_id": trace_id}
        if isinstance(result, dict) and isinstance(result.get("operation_id"), str):
            response["operation_id"] = result["operation_id"]
        return response

    @staticmethod
    def _valid_scope(scope: Any) -> bool:
        return (
            isinstance(scope, dict)
            and isinstance(scope.get("workspace_id"), str)
            and bool(scope["workspace_id"])
            and set(scope).issubset(SCOPE_KEYS)
            and all(isinstance(scope[key], str) for key in scope)
        )

    def _envelope_error(self, envelope: Any) -> str | None:
        if not isinstance(envelope, dict):
            return "request envelope must be a JSON object"
        extra = sorted(set(envelope) - ENVELOPE_KEYS)
        if extra:
            return f"request envelope has unknown field(s): {', '.join(extra)}"
        missing = [field for field in ("schema", "verb", "scope", "params") if field not in envelope]
        if missing:
            return f"request envelope is missing required field(s): {', '.join(missing)}"
        if envelope.get("schema") != "abi/v1":
            return "request envelope schema must be abi/v1"
        if not isinstance(envelope.get("verb"), str) or not VERB_RE.match(envelope["verb"]):
            return "request envelope verb is malformed"
        if not self._valid_scope(envelope.get("scope")):
            return "request envelope scope is malformed; workspace_id is mandatory"
        if not isinstance(envelope.get("params"), dict):
            return "request envelope params must be an object"
        if "idempotency_key" in envelope and not isinstance(envelope["idempotency_key"], str):
            return "request envelope idempotency_key must be a string"
        if "caller" in envelope:
            try:
                validate_caller(envelope["caller"])
            except VerbError as exc:
                return exc.message
        return None

    def _prune_idempotency_locked(self) -> None:
        now = time.monotonic()
        for key, (expires, _result) in list(self.idempotency.items()):
            if expires <= now:
                del self.idempotency[key]
        while len(self.idempotency) > IDEMPOTENCY_MAX_ENTRIES:
            self.idempotency.popitem(last=False)

    def invoke(
        self,
        envelope: dict[str, Any],
        *,
        transport: str = "inproc",
        transport_caller: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        trace_id = self.new_trace_id()
        problem = self._envelope_error(envelope)
        if problem:
            return self.error_response(trace_id, "invalid_request", problem)
        verb = envelope["verb"]
        if verb not in KERNEL_VERBS:
            return self.error_response(trace_id, "invalid_request", f"unknown kernel verb: {verb}")
        try:
            if transport_caller is not None:
                caller = attenuate_caller(validate_caller(transport_caller), server_mediated=True)
            elif "caller" in envelope:
                caller = attenuate_caller(validate_caller(envelope["caller"]))
            else:
                caller = attenuate_caller(local_process_caller())
        except VerbError as exc:
            return self.error_response(trace_id, "invalid_request", f"derived caller is malformed: {exc.message}")

        workspace_id = envelope["scope"]["workspace_id"]
        if not workspace_allowed(caller, workspace_id):
            return self.error_response(
                trace_id,
                "forbidden",
                "caller is not attenuated for this workspace",
                {"workspace_id": workspace_id, "caller_class": caller["class"]},
            )

        idem_key = envelope.get("idempotency_key")
        cache_key = (verb, workspace_id, caller["class"], caller["id"], idem_key) if isinstance(idem_key, str) and verb in MUTATING_VERBS else None
        if cache_key is not None:
            with self.lock:
                self._prune_idempotency_locked()
                hit = self.idempotency.get(cache_key)
                if hit is not None:
                    _expires, result = hit
                    self.idempotency.move_to_end(cache_key)
                    # Idempotent replay returns the original operation/result
                    # body but is a fresh wire observation with a fresh trace id.
                    return self.success_response(trace_id, deepcopy_json(result))

        try:
            result = self._dispatch(verb, envelope, caller, transport)
        except VerbError as exc:
            return self.error_response(trace_id, exc.code, exc.message, exc.details)
        except Exception as exc:
            return self.error_response(
                trace_id,
                "internal",
                "kernel internal error",
                {"exception": type(exc).__name__, "detail": str(exc)[:500]},
            )
        if cache_key is not None:
            with self.lock:
                self._prune_idempotency_locked()
                self.idempotency[cache_key] = (
                    time.monotonic() + self.idempotency_ttl_sec,
                    deepcopy_json(result),
                )
        return self.success_response(trace_id, result)

    # ------------------------------------------------------------------
    # dispatch and shared validation

    def _dispatch(self, verb: str, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> Any:
        if verb == "system.health":
            self._require_keys(envelope["params"], [], set(), "system.health")
            return self.system_health_result()
        if verb == "system.describe":
            self._require_keys(envelope["params"], [], set(), "system.describe")
            return self.system_describe_result()
        if verb == "turn.submit":
            return self._turn_submit(envelope, caller, transport=transport)
        if verb == "turn.steer":
            return self._turn_steer(envelope, caller)
        if verb == "turn.cancel":
            return self._turn_cancel(envelope, caller)
        if verb == "stream.subscribe":
            raise VerbError("invalid_request", "stream.subscribe uses the streaming binding, not unary call")
        if verb == "jobs.catalog":
            return self._jobs_catalog(envelope, caller)
        if verb == "jobs.call":
            return self._jobs_call(envelope, caller)
        if verb == "jobs.get":
            return self._jobs_get(envelope, caller)
        if verb == "jobs.cancel":
            return self._jobs_cancel(envelope, caller)
        if verb == "capability.list":
            self._require_keys(envelope["params"], [], set(), "capability.list")
            workspace_id = envelope["scope"]["workspace_id"]
            self._ensure_plugins(self._workspace(workspace_id))
            return self.capabilities.list(workspace_id)
        if verb == "capability.resolve":
            return self._capability_resolve(envelope, caller)
        if verb == "capability.invoke":
            return self._capability_invoke(envelope, caller)
        if verb == "capability.pin":
            return self._capability_pin(envelope, caller)
        if verb == "capability.unpin":
            return self._capability_unpin(envelope, caller)
        if verb == "state.get":
            return self._state_get(envelope, caller, transport)
        if verb == "state.set":
            return self._state_set(envelope, caller, transport)
        if verb == "state.patch":
            return self._state_patch(envelope, caller, transport)
        if verb == "blob.put":
            return self._blob_put(envelope)
        if verb == "blob.get":
            return self._blob_get(envelope)
        if verb == "blob.stat":
            return self._blob_stat(envelope)
        if verb.startswith("plugin."):
            return self._plugin_dispatch(verb, envelope, caller)
        if verb == "approval.list":
            self._require_keys(envelope["params"], [], set(), "approval.list")
            self._require_operator_control(caller, "approval.list")
            self._workspace(envelope["scope"]["workspace_id"])
            return self.approvals.list(envelope["scope"]["workspace_id"])
        if verb == "approval.get":
            self._require_keys(envelope["params"], ["approval_id"], {"approval_id"}, "approval.get")
            self._require_operator_control(caller, "approval.get")
            approval_id = envelope["params"].get("approval_id")
            if not isinstance(approval_id, str):
                raise VerbError("invalid_request", "approval.get requires approval_id")
            self._workspace(envelope["scope"]["workspace_id"])
            result = self.approvals.get(approval_id)
            projected = result["approval"]
            workspace_id = envelope["scope"]["workspace_id"]
            if projected.get("workspace_id") not in {workspace_id, None}:
                raise VerbError("forbidden", "approval belongs to a different workspace", {"approval_id": approval_id})
            return result
        if verb == "approval.respond":
            return self._approval_respond(envelope, caller)
        if verb == "trigger.emit":
            return self._trigger_emit(envelope)
        raise VerbError("internal", f"verb registered but not dispatched: {verb}")

    @staticmethod
    def _require_keys(params: dict[str, Any], required: list[str], allowed: set[str], verb: str) -> None:
        missing = [key for key in required if key not in params]
        if missing:
            raise VerbError("invalid_request", f"{verb} missing required param(s): {', '.join(missing)}")
        extra = sorted(set(params) - allowed)
        if extra:
            raise VerbError("invalid_request", f"{verb} has unknown param(s): {', '.join(extra)}")

    @staticmethod
    def _valid_nonnegative_int(value: Any) -> bool:
        return isinstance(value, int) and not isinstance(value, bool) and value >= 0

    @staticmethod
    def _require_operator_control(caller: dict[str, Any], surface: str) -> None:
        if not grant_allowed(caller, "operator:control-plane"):
            raise VerbError(
                "forbidden",
                f"{surface} is operator control-plane mediated",
                {"surface": surface, "caller_class": caller["class"]},
            )

    def _workspace(self, workspace_id: str):
        try:
            exists = self.host.workspace_exists(workspace_id)
        except Exception as exc:
            raise VerbError("internal", "workspace resolver failed", {"workspace_id": workspace_id, "error": str(exc)[:300]}) from exc
        if not exists:
            raise VerbError("not_found", "workspace not found", {"workspace_id": workspace_id})
        try:
            return self.host.workspace(workspace_id)
        except Exception as exc:
            raise VerbError("internal", "workspace resolver failed", {"workspace_id": workspace_id, "error": str(exc)[:300]}) from exc

    # ------------------------------------------------------------------
    # system

    def system_health_result(self) -> dict[str, Any]:
        checks = []
        stream_ok = all(topic in self.hub.seq for topic in ("turn", "jobs", "ui-state", "plugin", "presence", "workshop"))
        checks.append({"name": "dispatcher", "ok": not self.closed, "detail": "kernel"})
        checks.append({"name": "stream", "ok": stream_ok, "detail": "sequenced"})
        try:
            workspaces = self.host.list_workspaces()
            checks.append({"name": "workspaces", "ok": True, "detail": f"{len(workspaces)} visible"})
        except Exception as exc:
            checks.append({"name": "workspaces", "ok": False, "detail": f"{type(exc).__name__}: {exc}"[:200]})
        ready = True if self.readiness_probe is None else bool(self.readiness_probe())
        checks.append({"name": "readiness", "ok": ready, "detail": "serve ready" if ready else "warming"})
        all_ok = all(bool(check.get("ok")) for check in checks)
        if not ready:
            status = "warming"
        elif all_ok:
            status = "ready"
        else:
            status = "degraded"
        return {"status": status, "checks": checks, "host_id": self.host_id}

    def system_describe_result(self) -> dict[str, Any]:
        entries = self.capabilities.entries()
        from ..abi_packs import describe_rows

        return {
            "abi_version": "abi/v1",
            "kernel_verbs": list(KERNEL_VERBS),
            # §6 verb packs: rows carry per-verb availability (ok/missing/
            # forbidden with reasons); provider truth lives in capability.list.
            "verb_packs": describe_rows(self.verb_packs),
            "host_id": self.host_id,
            "device_id": self.device_id,
            "capabilities_summary": {
                "count": len(entries),
                "providers": sum(len(providers) for providers in entries.values()),
            },
        }

    def _register_core_capabilities(self) -> None:
        self.capabilities.register(
            "system.health.read",
            provider_id="core.system",
            rank=10,
            origin="core",
            affordances=["sync"],
            invoker=lambda _params, _caller, _scope: self.system_health_result(),
        )
        self.capabilities.register(
            "system.describe.read",
            provider_id="core.system.describe",
            rank=10,
            origin="core",
            affordances=["sync"],
            invoker=lambda _params, _caller, _scope: self.system_describe_result(),
        )

    def _register_verb_packs(self) -> None:
        """Wave A4: register the §6 domain verb packs as capability providers.

        The pack catalog and adapter bindings live in ``klanker.abi_packs``;
        the lazy import keeps the kernel module free of production-wiring
        dependencies (same pattern as ``runner`` inside ``jobs.py``).
        """
        from ..abi_packs import register_verb_packs

        self.verb_packs = register_verb_packs(self)

    # ------------------------------------------------------------------
    # turns

    def _turn_submit(self, envelope: dict[str, Any], caller: dict[str, Any], *, transport: str = "inproc") -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["session_id", "input"], {"session_id", "host_id", "persona_id", "input", "hop_count", "lease"}, "turn.submit")
        session_id = params.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            raise VerbError("invalid_request", "turn.submit session_id must be a non-empty string")
        input_obj = params.get("input")
        if not isinstance(input_obj, dict) or not isinstance(input_obj.get("text"), str):
            raise VerbError("invalid_request", "turn.submit input.text is required")
        for key in ("host_id", "persona_id"):
            if key in params and not isinstance(params[key], str):
                raise VerbError("invalid_request", f"turn.submit {key} must be a string")
        hop_count = params.get("hop_count", 0)
        if not isinstance(hop_count, int) or isinstance(hop_count, bool) or hop_count < 0:
            raise VerbError("invalid_request", "turn.submit hop_count must be a non-negative integer")
        if hop_count > HOP_LIMIT:
            raise VerbError(
                "hop_limit",
                f"turn forwarding hop limit exceeded ({hop_count} > {HOP_LIMIT})",
                {"hop_count": hop_count, "limit": HOP_LIMIT},
            )
        lease_conf = params.get("lease")
        if lease_conf is not None:
            if not isinstance(lease_conf, dict) or set(lease_conf) - {"acquire", "ttl_sec"}:
                raise VerbError("invalid_request", "turn.submit lease must be an object with acquire/ttl_sec")
            if "acquire" in lease_conf and not isinstance(lease_conf["acquire"], bool):
                raise VerbError("invalid_request", "turn.submit lease.acquire must be a boolean")
            if "ttl_sec" in lease_conf and not self._valid_nonnegative_int(lease_conf.get("ttl_sec")):
                raise VerbError("invalid_request", "turn.submit lease.ttl_sec must be a positive integer")
        workspace_id = envelope["scope"]["workspace_id"]
        self._workspace(workspace_id)
        return self.turns.submit(
            workspace_id=workspace_id,
            session_id=session_id,
            text=input_obj["text"],
            input_obj=input_obj,
            persona_id=str(params.get("persona_id") or ""),
            host_id=str(params.get("host_id") or ""),
            hop_count=hop_count,
            lease_conf=lease_conf if isinstance(lease_conf, dict) else None,
            caller=caller,
            envelope=envelope,
            transport=transport,
        )

    def _turn_steer(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["turn_id", "input"], {"turn_id", "operation_id", "input"}, "turn.steer")
        if not isinstance(params.get("turn_id"), str) or not params["turn_id"]:
            raise VerbError("invalid_request", "turn.steer turn_id must be a non-empty string")
        input_obj = params.get("input")
        if not isinstance(input_obj, dict) or not isinstance(input_obj.get("text"), str):
            raise VerbError("invalid_request", "turn.steer input.text is required")
        turn = self.turns.peek(params["turn_id"])
        if turn is not None and turn.get("workspace_id") != envelope["scope"]["workspace_id"]:
            raise VerbError("forbidden", "turn belongs to a different workspace", {"turn_id": params["turn_id"]})
        return self.turns.steer(
            turn_id=params["turn_id"],
            operation_id=str(params.get("operation_id") or ""),
            text=input_obj["text"],
        )

    def _turn_cancel(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        if not any(key in params for key in ("turn_id", "operation_id", "session_id")):
            raise VerbError("invalid_request", "turn.cancel requires turn_id, operation_id, or session_id")
        extra = sorted(set(params) - {"turn_id", "operation_id", "session_id"})
        if extra:
            raise VerbError("invalid_request", f"turn.cancel has unknown param(s): {', '.join(extra)}")
        for key in ("turn_id", "operation_id", "session_id"):
            if key in params and not isinstance(params[key], str):
                raise VerbError("invalid_request", f"turn.cancel {key} must be a string")
        turn = self.turns._find_turn(params)
        if turn is None:
            raise VerbError(
                "not_found",
                "turn not found",
                {key: value for key, value in params.items() if key in {"turn_id", "operation_id", "session_id"}},
            )
        if turn.get("workspace_id") != envelope["scope"]["workspace_id"]:
            raise VerbError("forbidden", "turn belongs to a different workspace", {"turn_id": turn["turn_id"]})
        return self.turns.cancel(turn)

    # ------------------------------------------------------------------
    # jobs

    def _jobs_catalog(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        self._require_operator_control(caller, "jobs.catalog")
        self._require_keys(envelope["params"], [], set(), "jobs.catalog")
        workspace = self._workspace(envelope["scope"]["workspace_id"])
        if not self.include_harness_catalog:
            # Test/provider-only kernels still expose every explicitly
            # registered provider; harness discovery is production wiring.
            with self.jobs._lock:
                rows = [
                    {
                        "verb": row["verb"],
                        "schema": deepcopy_json(row["schema"]),
                        "availability": row["availability"],
                        "origin": row["origin"],
                        "description": row["description"],
                    }
                    for row in sorted(self.jobs._providers.values(), key=lambda item: item["verb"])
                ]
            return {"jobs": rows}
        return self.jobs.catalog(workspace)

    def _jobs_call(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["verb", "params"], {"verb", "params", "workspace_id", "schedule"}, "jobs.call")
        self._require_operator_control(caller, "jobs.call")
        if not isinstance(params["verb"], str) or not params["verb"]:
            raise VerbError("invalid_request", "jobs.call verb must be a non-empty string")
        if not isinstance(params["params"], dict):
            raise VerbError("invalid_request", "jobs.call params must be an object")
        if "schedule" in params:
            if not isinstance(params["schedule"], dict):
                raise VerbError("invalid_request", "jobs.call schedule must be an object")
            raise missing_capability(
                "job scheduling is not yet projected into abi/v1; use existing klanker routines until the scheduler bridge lands",
                wave="A1b",
                surface="jobs.call.schedule",
            )
        workspace_ref = params["workspace_id"] if "workspace_id" in params else envelope["scope"]["workspace_id"]
        if not isinstance(workspace_ref, str) or not workspace_ref:
            raise VerbError("invalid_request", "jobs.call workspace_id must be a non-empty string")
        if not workspace_allowed(caller, workspace_ref):
            raise VerbError(
                "forbidden",
                "caller is not attenuated for the job execution workspace",
                {"workspace_id": workspace_ref, "caller_class": caller["class"]},
            )
        workspace = self._workspace(workspace_ref)
        return self.jobs.call(workspace, params["verb"], params["params"])

    def _jobs_get(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        self._require_operator_control(caller, "jobs.get")
        self._require_keys(envelope["params"], ["job_id"], {"job_id"}, "jobs.get")
        job_id = envelope["params"].get("job_id")
        if not isinstance(job_id, str):
            raise VerbError("invalid_request", "jobs.get requires job_id")
        result = self.jobs.get(job_id)
        job = self.jobs.peek(job_id)
        if job is not None and job.get("workspace_id") != envelope["scope"]["workspace_id"]:
            raise VerbError("forbidden", "job belongs to a different workspace", {"job_id": job_id})
        return result

    def _jobs_cancel(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        self._require_operator_control(caller, "jobs.cancel")
        self._require_keys(envelope["params"], ["job_id"], {"job_id"}, "jobs.cancel")
        job_id = envelope["params"].get("job_id")
        if not isinstance(job_id, str):
            raise VerbError("invalid_request", "jobs.cancel requires job_id")
        job = self.jobs.peek(job_id)
        if job is not None and job.get("workspace_id") != envelope["scope"]["workspace_id"]:
            raise VerbError("forbidden", "job belongs to a different workspace", {"job_id": job_id})
        return self.jobs.cancel(job_id)

    # ------------------------------------------------------------------
    # capabilities, plugins, and the decision audit

    def _capability_audit(self, kind: str, workspace_id: str | None = None, **fields: Any) -> None:
        self.audit.record(kind, workspace_id=workspace_id, **fields)

    def _ensure_plugins(self, workspace) -> None:
        """Load the workspace's installed plugin providers once per kernel."""
        self.plugins.ensure_workspace(workspace)

    def _ensure_pins(self, workspace) -> None:
        """Load persisted workspace overrides into the registry once.

        Overrides live in the ``local-ui`` state pile under the reserved
        ``capability.pins`` key, per Rev 4 §10.3 (``ui/workspace-state.json``).
        """
        workspace_id = str(getattr(workspace, "id", "") or "")
        if workspace_id in self._pins_loaded:
            return
        self._pins_loaded.add(workspace_id)
        try:
            row = self.state_store.get(workspace, "local-ui", "capability.pins", None)
        except VerbError:
            row = None
        pins = row["value"] if row and isinstance(row.get("value"), dict) else {}
        self.capabilities.load_pins(
            workspace_id,
            {str(k): v for k, v in pins.items() if isinstance(v, str)},
        )

    def _persist_pins(self, workspace) -> None:
        workspace_id = str(getattr(workspace, "id", "") or "")
        self.state_store.write(
            workspace,
            "local-ui",
            "capability.pins",
            None,
            self.capabilities.pins_for(workspace_id),
            None,
        )

    def _on_state_write(
        self,
        workspace_id: str,
        storage_class: str,
        key: str,
        plugin_id: str | None,
        rev: int,
        value: Any,
        strip: Any,
    ) -> None:
        """Project committed ``local-ui``/``synced-store`` writes onto the
        ``ui-state`` topic.

        ``host-only`` state never crosses the wire — not even as a stream
        event.  Both remaining lanes produce ``ui-state`` deltas; the
        payload's ``storage_class`` marks which pile committed the write so
        consumers can keep per-class rev ledgers.
        """
        if storage_class == "host-only":
            return
        scope = plugin_id or "workspace"
        payload: dict[str, Any] = {
            "workspace_id": workspace_id,
            "storage_class": storage_class,
            "scope": scope,
            "key": key,
            "rev": rev,
            "value": value,
        }
        if plugin_id:
            payload["plugin_id"] = plugin_id
        if strip is not None:
            payload["strip"] = strip

        def mutate(state: dict[str, Any]) -> None:
            state.setdefault(workspace_id, {}).setdefault(scope, {})[key] = {"rev": rev, "value": deepcopy_json(value)}

        self.hub.publish_delta("ui-state", "patch", payload, mutate)

    def note_synced_state(self, workspace_id: str, entries: Any) -> None:
        """Fold remote-origin synced-store rows into ``ui-state``.

        ``uistate.changed`` bus events emitted by ``wssync`` after an op
        batch lands carry the rows as committed in ``store.db`` —
        ``{scope, key, rev, value, deleted}`` — so the topic delta is a
        deterministic slice of the same truth the next baseline hydration
        recomputes.  ``deleted`` rows remove the key from the projection;
        local commits ride ``_on_state_write`` instead and never echo back
        through this lane.
        """
        if not isinstance(entries, list):
            return
        folded: list[dict[str, Any]] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            scope = str(entry.get("scope") or "")
            key = str(entry.get("key") or "")
            if not scope or not key:
                continue
            folded.append(
                {
                    "scope": scope,
                    "key": key,
                    "rev": int(entry.get("rev") or 0),
                    "value": deepcopy_json(entry.get("value")),
                    "deleted": entry.get("deleted") is True,
                }
            )
        if not folded:
            return
        payload: dict[str, Any] = {
            "workspace_id": workspace_id,
            "storage_class": "synced-store",
            "source": "sync",
            "entries": folded,
        }

        def mutate(state: dict[str, Any]) -> None:
            ws_rows = state.setdefault(workspace_id, {})
            for entry in folded:
                scope_rows = ws_rows.setdefault(entry["scope"], {})
                if entry["deleted"]:
                    scope_rows.pop(entry["key"], None)
                else:
                    scope_rows[entry["key"]] = {"rev": entry["rev"], "value": deepcopy_json(entry["value"])}

        self.hub.publish_delta("ui-state", "patch", payload, mutate)

    def _capability_resolve(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id"], {"capability_id", "affordance", "device_id"}, "capability.resolve")
        if not isinstance(params["capability_id"], str):
            raise VerbError("invalid_request", "capability.resolve capability_id must be a string")
        if "affordance" in params and not isinstance(params["affordance"], str):
            raise VerbError("invalid_request", "capability.resolve affordance must be a string")
        if "device_id" in params and not isinstance(params["device_id"], str):
            raise VerbError("invalid_request", "capability.resolve device_id must be a string")
        workspace = self._workspace(envelope["scope"]["workspace_id"])
        self._ensure_plugins(workspace)
        self._ensure_pins(workspace)
        return self.capabilities.resolve(params, caller, envelope["scope"]["workspace_id"])

    def _capability_invoke(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id", "params"], {"capability_id", "affordance", "device_id", "params", "timeout_ms"}, "capability.invoke")
        if not isinstance(params["capability_id"], str) or not isinstance(params["params"], dict):
            raise VerbError("invalid_request", "capability.invoke requires capability_id and object params")
        if "affordance" in params and not isinstance(params["affordance"], str):
            raise VerbError("invalid_request", "capability.invoke affordance must be a string")
        if "device_id" in params and not isinstance(params["device_id"], str):
            raise VerbError("invalid_request", "capability.invoke device_id must be a string")
        if "timeout_ms" in params and (not isinstance(params["timeout_ms"], int) or isinstance(params["timeout_ms"], bool) or params["timeout_ms"] < 1):
            raise VerbError("invalid_request", "capability.invoke timeout_ms must be a positive integer")
        workspace = self._workspace(envelope["scope"]["workspace_id"])
        self._ensure_plugins(workspace)
        self._ensure_pins(workspace)
        workspace_id = envelope["scope"]["workspace_id"]
        resolution = self.capabilities.resolve(params, caller, workspace_id)
        status = resolution["status"]
        if status != "ok":
            self._capability_audit(
                "invoke-denied",
                workspace_id=workspace_id,
                capability_id=params["capability_id"],
                status=status,
                caller_id=caller["id"],
                caller_class=caller["class"],
            )
        if status == "missing":
            raise VerbError("missing_capability", "no provider satisfies the capability", {"capability_id": params["capability_id"]})
        if status == "ambiguous":
            raise VerbError(
                "ambiguous_capability",
                "multiple providers satisfy the capability and no pin is set",
                {"candidates": resolution.get("candidates", [])},
            )
        if status == "forbidden":
            raise VerbError("forbidden", "caller lacks the required provider grant", {"capability_id": params["capability_id"]})
        provider_id = resolution["provider"]["provider_id"]
        # ``timeout_ms`` is per-invocation dispatch control, not capability
        # params: it reaches providers (notably host-rpc device invokers)
        # through the invocation scope, never through params["params"].
        # A provider with several capabilities learns there which one is meant.
        invoke_scope = {**envelope["scope"], "capability_id": params["capability_id"]}
        if "timeout_ms" in params:
            invoke_scope["timeout_ms"] = params["timeout_ms"]
        output = self.capabilities.invoke(provider_id, params["params"], caller, invoke_scope)
        return {"provider_id": provider_id, "output": output}

    def _capability_pin(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id", "provider_id"], {"capability_id", "provider_id", "workspace_id"}, "capability.pin")
        self._require_operator_control(caller, "capability.pin")
        if not isinstance(params["capability_id"], str) or not isinstance(params["provider_id"], str):
            raise VerbError("invalid_request", "capability.pin requires string capability_id and provider_id")
        workspace_id = params["workspace_id"] if "workspace_id" in params else envelope["scope"]["workspace_id"]
        if not isinstance(workspace_id, str) or not workspace_id:
            raise VerbError("invalid_request", "capability.pin workspace_id must be a non-empty string")
        if not workspace_allowed(caller, workspace_id):
            raise VerbError("forbidden", "caller is not attenuated for the pin workspace", {"workspace_id": workspace_id})
        workspace = self._workspace(workspace_id)
        self._ensure_plugins(workspace)
        self._ensure_pins(workspace)
        self.capabilities.pin(params["capability_id"], params["provider_id"], workspace_id)
        self._persist_pins(workspace)
        self._capability_audit(
            "override",
            workspace_id=workspace_id,
            action="pin",
            capability_id=params["capability_id"],
            provider_id=params["provider_id"],
            caller_id=caller["id"],
        )
        return {"pinned": True, "capability_id": params["capability_id"], "provider_id": params["provider_id"], "workspace_id": workspace_id}

    def _capability_unpin(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id"], {"capability_id", "workspace_id"}, "capability.unpin")
        self._require_operator_control(caller, "capability.unpin")
        workspace_id = params["workspace_id"] if "workspace_id" in params else envelope["scope"]["workspace_id"]
        if not isinstance(workspace_id, str) or not workspace_id:
            raise VerbError("invalid_request", "capability.unpin workspace_id must be a non-empty string")
        if not workspace_allowed(caller, workspace_id):
            raise VerbError("forbidden", "caller is not attenuated for the unpin workspace", {"workspace_id": workspace_id})
        workspace = self._workspace(workspace_id)
        self._ensure_plugins(workspace)
        self._ensure_pins(workspace)
        existed = self.capabilities.unpin(params["capability_id"], workspace_id)
        self._persist_pins(workspace)
        self._capability_audit(
            "override",
            workspace_id=workspace_id,
            action="unpin",
            capability_id=params["capability_id"],
            caller_id=caller["id"],
        )
        return {"unpinned": existed, "capability_id": params["capability_id"], "workspace_id": workspace_id}

    # ------------------------------------------------------------------
    # plugins

    def _plugin_delta(self, op: str, workspace_id: str, plugin_id: str, row: dict[str, Any] | None) -> None:
        def mutate(state: dict[str, Any]) -> None:
            ws_rows = state.setdefault("plugins", {}).setdefault(workspace_id, {})
            if op == "remove":
                ws_rows.pop(plugin_id, None)
                if not ws_rows:
                    state["plugins"].pop(workspace_id, None)
            elif row is not None:
                ws_rows[plugin_id] = deepcopy_json(row)

        payload: dict[str, Any] = {"workspace_id": workspace_id, "plugin_id": plugin_id}
        if row is not None:
            payload["plugin"] = deepcopy_json(row)
        self.hub.publish_delta("plugin", op, payload, mutate)

    def _set_built_in(self, workspace_id: str, plugin_id: str, on: bool) -> dict[str, Any]:
        self.plugins.set_built_in(plugin_id, on)
        self._plugin_delta("patch", workspace_id, plugin_id, None)
        return {"plugin_id": plugin_id, "installed": True, "enabled": True} if on else {"plugin_id": plugin_id, "uninstalled": True}

    def _plugin_dispatch(self, verb: str, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        workspace_id = envelope["scope"]["workspace_id"]
        workspace = self._workspace(workspace_id)
        self._ensure_plugins(workspace)
        if verb == "plugin.list":
            self._require_keys(params, [], set(), "plugin.list")
            result = self.plugins.list(workspace)
            # The collection of a person is nobody else's business.
            if grant_allowed(caller, "operator:control-plane"):
                result.update(self.plugins.exchange(workspace))
            return result
        if verb == "plugin.install":
            # A2a owns manifest validation + provides registration; A2b slots
            # the L1 compiled-ir gate in before side effects (irSha256 +
            # AcceptanceHook policy inside PluginManager.install).  A refused
            # install raises here, so no plugin-topic delta is ever emitted
            # for a half-lifecycle.  Install is control-plane mediated like
            # the other mutating verbs.
            self._require_operator_control(caller, "plugin.install")
            if "package" in params:
                self._require_keys(params, ["package"], {"package"}, "plugin.install")
                if params["package"] in BUILT_IN:
                    return self._set_built_in(workspace_id, params["package"], True)
                result = self.plugins.install_packaged(workspace, params["package"], audit=self._capability_audit)
            else:
                self._require_keys(params, ["manifest"], {"manifest", "source", "design"}, "plugin.install")
                result = self.plugins.install(
                    workspace,
                    params.get("manifest"),
                    audit=self._capability_audit,
                    source=params.get("source"),
                    design=params.get("design"),
                )
            row = self.plugins.get(workspace, result["plugin_id"])["plugin"]
            self._plugin_delta("insert", workspace_id, result["plugin_id"], row)
            return result
        accepts = {"plugin_id"} | {"plugin.enable": {"accept"}, "plugin.share": {"to"}, "plugin.uninstall": {"data"}}.get(verb, set())
        self._require_keys(params, ["plugin_id"], accepts, verb)
        plugin_id = params.get("plugin_id")
        if not isinstance(plugin_id, str) or not plugin_id:
            raise VerbError("invalid_request", f"{verb} requires plugin_id")
        if verb == "plugin.get":
            return self.plugins.get(workspace, plugin_id)
        self._require_operator_control(caller, verb)
        if verb == "plugin.enable":
            result = self.plugins.enable(workspace, plugin_id, params.get("accept"), caller["class"])
            self._plugin_delta("patch", workspace_id, plugin_id, self.plugins.get(workspace, plugin_id)["plugin"])
            return result
        if verb == "plugin.disable":
            result = self.plugins.disable(workspace, plugin_id)
            self._plugin_delta("patch", workspace_id, plugin_id, self.plugins.get(workspace, plugin_id)["plugin"])
            return result
        if verb == "plugin.uninstall":
            data = params.get("data", False)
            if not isinstance(data, bool):
                raise VerbError("invalid_request", "plugin.uninstall data must be a boolean")
            if plugin_id in BUILT_IN:
                return self._set_built_in(workspace_id, plugin_id, False)
            result = self.plugins.uninstall(workspace, plugin_id, self.state_store if data else None)
            erased = result.pop("erased", None)
            if erased is not None:
                result["erased"] = True
                for touched in erased["workspaces"]:
                    self.note_synced_state(touched, erased["rows"])
            self._plugin_delta("remove", workspace_id, plugin_id, None)
            return result
        if verb == "plugin.share":
            result = self.plugins.share(workspace, plugin_id, params.get("to"))
            self._plugin_delta("insert", workspace_id, plugin_id, self.plugins.get(workspace, plugin_id)["plugin"])
            return result
        if verb == "plugin.reload":
            result = self.plugins.reload(workspace, plugin_id, audit=self._capability_audit)
            self._plugin_delta("patch", workspace_id, plugin_id, self.plugins.get(workspace, plugin_id)["plugin"])
            return result
        raise VerbError("internal", f"verb registered but not dispatched: {verb}")

    # ------------------------------------------------------------------
    # state

    def _check_state_access(self, storage_class: str, plugin_id: str | None, caller: dict[str, Any], transport: str) -> None:
        if storage_class == "host-only" and transport != "inproc":
            raise VerbError("forbidden", "host-only state is forbidden across the wire", {"storage_class": storage_class})
        if is_plugin(caller):
            if storage_class == "host-only":
                raise VerbError("forbidden", "plugins may never access host-only storage", {"storage_class": storage_class})
            if storage_class == "local-ui" and plugin_id != caller["id"]:
                raise VerbError(
                    "forbidden",
                    "plugins may access only their own local-ui scope",
                    {"storage_class": storage_class, "plugin_id": plugin_id, "caller": caller["id"]},
                )
            if storage_class == "synced-store" and not grant_allowed(caller, "state:synced-store"):
                raise VerbError("forbidden", "plugin lacks an explicit synced-store projection grant")
            if storage_class == "synced-store" and plugin_id != caller["id"]:
                raise VerbError("forbidden", "plugins may access only their own synced scope", {"plugin_id": plugin_id})

    def _state_parts(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str):
        storage_class, key, plugin_id = self.state_store.validate_params(envelope["params"])
        self._check_state_access(storage_class, plugin_id, caller, transport)
        workspace = self._workspace(envelope["scope"]["workspace_id"])
        return workspace, storage_class, key, plugin_id

    def _state_get(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> dict[str, Any]:
        self._require_keys(envelope["params"], ["storage_class", "key"], {"storage_class", "key", "plugin_id"}, "state.get")
        workspace, storage_class, key, plugin_id = self._state_parts(envelope, caller, transport)
        return self.state_store.get(workspace, storage_class, key, plugin_id)

    def _state_set(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> dict[str, Any]:
        self._require_keys(envelope["params"], ["storage_class", "key", "value"], {"storage_class", "key", "plugin_id", "value", "expected_rev", "strip"}, "state.set")
        if "value" not in envelope["params"]:
            raise VerbError("invalid_request", "state.set requires value")
        workspace, storage_class, key, plugin_id = self._state_parts(envelope, caller, transport)
        expected = envelope["params"].get("expected_rev")
        if expected is not None and not self._valid_nonnegative_int(expected):
            raise VerbError("invalid_request", "state.set expected_rev must be a non-negative integer")
        strip = envelope["params"].get("strip")
        if strip is not None and not isinstance(strip, dict):
            raise VerbError("invalid_request", "state.set strip must be an object when present")
        return self.state_store.write(
            workspace,
            storage_class,
            key,
            plugin_id,
            envelope["params"]["value"],
            expected,
            strip,
        )

    def _state_patch(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> dict[str, Any]:
        self._require_keys(envelope["params"], ["storage_class", "key", "patch"], {"storage_class", "key", "plugin_id", "patch", "expected_rev"}, "state.patch")
        patch = envelope["params"].get("patch")
        if not isinstance(patch, list) or not all(isinstance(op, dict) for op in patch):
            raise VerbError("invalid_request", "state.patch requires a JSON-Patch-style object array")
        workspace, storage_class, key, plugin_id = self._state_parts(envelope, caller, transport)
        expected = envelope["params"].get("expected_rev")
        if expected is not None and not self._valid_nonnegative_int(expected):
            raise VerbError("invalid_request", "state.patch expected_rev must be a non-negative integer")
        return self.state_store.patch(workspace, storage_class, key, plugin_id, patch, expected)

    # ------------------------------------------------------------------
    # blobs

    def _blob_workspace(self, envelope: dict[str, Any]):
        return self._workspace(envelope["scope"]["workspace_id"])

    def _blob_put(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["data_base64"], {"data_base64", "content_type"}, "blob.put")
        data_b64 = params.get("data_base64")
        if not isinstance(data_b64, str):
            raise VerbError("invalid_request", "blob.put requires data_base64 in the JSON verb projection")
        try:
            data = base64.b64decode(data_b64.encode("ascii"), validate=True)
        except Exception as exc:
            raise VerbError("invalid_request", "blob.put data_base64 is not valid base64") from exc
        content_type = params.get("content_type", "application/octet-stream")
        return self.blob_store.put(self._blob_workspace(envelope), data, content_type)

    @staticmethod
    def _validate_blob_range(value: Any) -> dict[str, int] | None:
        if value is None:
            return None
        if not isinstance(value, dict) or set(value) - {"start", "end"} or not isinstance(value.get("start"), int):
            raise VerbError("invalid_request", "blob range must be an object with integer start and optional integer end")
        if "end" in value and value["end"] is not None and not isinstance(value.get("end"), int):
            raise VerbError("invalid_request", "blob range end must be an integer or null")
        return deepcopy_json(value)

    def _blob_get(self, envelope: dict[str, Any]) -> dict[str, Any]:
        self._require_keys(envelope["params"], ["sha256"], {"sha256", "range"}, "blob.get")
        sha = envelope["params"].get("sha256")
        if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha):
            raise VerbError("invalid_request", "blob.get requires a lowercase sha256 hex string")
        byte_range = self._validate_blob_range(envelope["params"].get("range"))
        row, data, status, content_range, error_details = self.blob_store.read(
            self._blob_workspace(envelope), sha, byte_range
        )
        if status == 416:
            raise VerbError("invalid_request", "blob byte range is unsatisfiable", {**(error_details or {}), "http_status": 416})
        result = {
            "sha256": sha,
            "size": len(data),
            "content_type": row["content_type"],
            "data_base64": base64.b64encode(data).decode("ascii"),
            "http_status": status,
        }
        if content_range:
            result["content_range"] = content_range
        return result

    def _blob_stat(self, envelope: dict[str, Any]) -> dict[str, Any]:
        self._require_keys(envelope["params"], ["sha256"], {"sha256"}, "blob.stat")
        sha = envelope["params"].get("sha256")
        if not isinstance(sha, str):
            raise VerbError("invalid_request", "blob.stat requires sha256")
        return self.blob_store.stat(self._blob_workspace(envelope), sha)

    # ------------------------------------------------------------------
    # approvals and triggers

    def _approval_respond(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        self._require_operator_control(caller, "approval.respond")
        params = envelope["params"]
        self._require_keys(params, ["approval_id", "allow"], {"approval_id", "allow", "remember", "pattern"}, "approval.respond")
        approval_id = params["approval_id"]
        allow = params["allow"]
        if not isinstance(approval_id, str) or not isinstance(allow, bool):
            raise VerbError("invalid_request", "approval.respond requires approval_id and boolean allow")
        if "remember" in params and not isinstance(params["remember"], bool):
            raise VerbError("invalid_request", "approval.respond remember must be a boolean")
        remember = params.get("remember", False)
        pattern = params.get("pattern")
        if pattern is not None and not isinstance(pattern, str):
            raise VerbError("invalid_request", "approval.respond pattern must be a string")
        # Fail closed across workspaces: the host-owned approval must either be
        # unscoped legacy state or name the invocation workspace.
        self._workspace(envelope["scope"]["workspace_id"])
        projected = self.approvals.get(approval_id)["approval"]
        workspace_id = envelope["scope"]["workspace_id"]
        if projected.get("workspace_id") not in {workspace_id, None}:
            raise VerbError("forbidden", "approval belongs to a different workspace", {"approval_id": approval_id})
        return self.approvals.respond(approval_id, allow, remember, pattern, caller["id"])

    def _trigger_emit(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["trigger", "payload"], {"trigger", "payload", "dedupe_key"}, "trigger.emit")
        trigger = params.get("trigger")
        payload = params.get("payload")
        if not isinstance(trigger, str) or not trigger or not isinstance(payload, dict):
            raise VerbError("invalid_request", "trigger.emit requires trigger and object payload")
        if "dedupe_key" in params and not isinstance(params["dedupe_key"], str):
            raise VerbError("invalid_request", "trigger.emit dedupe_key must be a string")
        self._workspace(envelope["scope"]["workspace_id"])
        return self.triggers.emit(trigger, payload, envelope["scope"]["workspace_id"], dedupe_key=str(params.get("dedupe_key") or ""))

    # ------------------------------------------------------------------
    # binary binding helpers, streaming, and lifecycle

    def require_workspace_access(self, workspace_id: str, caller: dict[str, Any]):
        """Resolve a workspace and enforce the caller's workspace attenuation."""
        if not isinstance(workspace_id, str) or not workspace_id:
            raise VerbError("invalid_request", "workspace_id must be a non-empty string")
        if not workspace_allowed(caller, workspace_id):
            raise VerbError(
                "forbidden",
                "caller is not attenuated for this workspace",
                {"workspace_id": workspace_id, "caller_class": caller["class"]},
            )
        return self._workspace(workspace_id)

    def put_blob_bytes(self, workspace, data: bytes, content_type: str = "application/octet-stream") -> dict[str, Any]:
        return self.blob_store.put(workspace, bytes(data), content_type)

    def get_blob_bytes(self, workspace, sha256: str, byte_range: dict[str, int] | None = None):
        if not isinstance(sha256, str) or not SHA256_RE.fullmatch(sha256):
            raise VerbError("invalid_request", "blob path requires a lowercase sha256 hex string", {"sha256": sha256})
        return self.blob_store.read(workspace, sha256, byte_range)

    def subscribe(self, topics: list[str], cursor: str | None = None, operation_id: str | None = None):
        return self.hub.subscribe(topics, cursor=cursor, operation_id=operation_id)

    def register_cancel(self, operation_id: str, cancel: Callable[[], bool]) -> None:
        with self.lock:
            self.cancel_registry[operation_id] = cancel

    def unregister_cancel(self, operation_id: str) -> None:
        with self.lock:
            self.cancel_registry.pop(operation_id, None)

    def note_presence_event(self, kind: str, payload: dict[str, Any], *, workspace: str = "") -> None:
        """Fold one agents-relay presence/workspace bus event into the
        ``presence``/``workshop`` topic projections (wave A5)."""
        self.presence.note_event(kind, payload, workspace=workspace)

    def attach_presence_bus(self) -> None:
        """Subscribe the projector to the agents-relay in-memory SSE bus.

        Production wiring (``abi_http.kernel_for_host``) calls this once;
        the bridge itself is lazy and idempotent.
        """
        self.presence.attach_bus()

    def attach_board_presence(self, **kwargs):
        """Subscribe the board live-presence bridge to turn lifecycle events.

        Honest absence when ``BOARD_URL`` is unconfigured — returns ``None``
        without fabricating a localhost default. Idempotent once attached.
        """
        if self.board_presence is not None:
            return self.board_presence
        from .. import board as _board

        if not _board.configured_url(self):
            return None
        from .board_presence import BoardPresenceBridge

        bridge = BoardPresenceBridge(self, **kwargs).start()
        self.board_presence = bridge
        return bridge

    def mediated_secret(self, mediation_id: str, *, purpose: str) -> str:
        """In-process release of a mediated secret to the host-side
        connector — never a verb surface, never a wire payload."""
        return self.mediations.redeem(mediation_id, purpose=purpose)

    def close(self) -> None:
        self.closed = True
        self.presence.close()
        self.jobs.close()
        if self.board_presence is not None:
            self.board_presence.close()
            self.board_presence = None
        self.hub.close()
        self.host_rpc.close()
        self.state_store.close()
