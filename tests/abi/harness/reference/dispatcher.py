"""In-memory deterministic abi/v1 reference dispatcher.

The dispatcher is an executable specification, not a klanker implementation.
It deliberately uses only the standard library and deterministic fixture data.
Every semantic encoded here is either directly normative in
``docs/spec/daemon-abi-v1.md`` or explicitly documented in ``tests/abi/README.md``
as a reference-level choice where Rev 1 is silent.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import queue
import re
import threading
import time
from typing import Any

from .providers import APPROVAL_SEED, CAPABILITY_PROVIDERS, JOB_CATALOG, PACK_CAPABILITY_PROVIDERS

ERROR_RETRYABLE = {
    "unauthorized": False,
    "forbidden": False,
    "not_found": False,
    "invalid_request": False,
    "conflict": False,
    "missing_capability": False,
    "ambiguous_capability": False,
    "provider_unavailable": True,
    "host_offline": True,
    "wip_unpushed": False,
    "lease_conflict": True,
    "hop_limit": False,
    "cancelled": False,
    "timeout": True,
    "internal": False,
}

# Reference-level mirror of the kernel's domain-namespace storage binding.
# ``STATE_DOMAIN_CLASS`` mirrors ``agents_workspace.DOMAIN_STORAGE_CLASS``;
# the wider namespace set covers every workspace/host domain name, and any
# unlisted entry in it resolves to ``host-only`` — the same fail-closed
# answer the real seam gives.
STATE_DOMAIN_CLASS = {
    "ui": "synced-store",
    "plugins": "synced-store",
    "blobs": "local-ui",
}
STATE_DOMAIN_NAMESPACES = frozenset(
    {
        # agents-workspace DIR_DOMAINS
        "memory", "rules", "skills", "modules", "schedules", "traces",
        "routine-runs", "relay", "personas", "content", "work", "browser",
        "ui", "plugins", "blobs",
        # agents-workspace FILE_DOMAINS
        "config", "secrets", "store", "workspace", "members",
        "sync_config", "mcp", "calendar",
        # host infra names
        "keys", "run", "cache", "logs", "clients", "providers", "agents",
        "users", "host_paths", "identity", "vault", "pairing", "hubs",
    }
)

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
    "plugin.list",
    "plugin.get",
    "plugin.install",
    "plugin.enable",
    "plugin.disable",
    "plugin.uninstall",
    "plugin.reload",
    "approval.list",
    "approval.get",
    "approval.respond",
    "trigger.emit",
]

VERB_RE = re.compile(r"^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$")
CALLER_CLASSES = {"operator-ui", "cli", "mcp-agent", "remote-device", "plugin-t1", "plugin-t2"}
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
    "approval.respond",
    "trigger.emit",
}


def deepcopy_json(value: Any) -> Any:
    return copy.deepcopy(value)


class StreamSubscription:
    """Queue-backed subscription handle shared by inproc and HTTP bindings."""

    def __init__(self, hub: "StreamHub", topics: list[str], operation_id: str | None = None):
        self.hub = hub
        self.topics = list(topics)
        self.operation_id = operation_id
        self.queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.active = True
        self.expected_seq: dict[str, int] = {}
        self.gap_pending = set(topics)

    def accepts(self, event: dict[str, Any]) -> bool:
        if not self.active:
            return False
        if self.operation_id is None:
            return True
        if event.get("event") == "terminal":
            return event.get("operation_id") == self.operation_id
        if event.get("event") == "delta":
            payload = event.get("payload")
            return isinstance(payload, dict) and payload.get("operation_id") == self.operation_id
        # A topic baseline is required to open the stream even when later
        # deltas are operation-filtered.
        return event.get("event") == "baseline"

    def push(self, event: dict[str, Any]) -> None:
        if self.accepts(event):
            self.queue.put(deepcopy_json(event))

    def next_event(self, timeout_ms: int = 3000) -> dict[str, Any]:
        try:
            item = self.queue.get(timeout=max(timeout_ms, 1) / 1000.0)
        except queue.Empty as exc:
            raise TimeoutError(f"timed out after {timeout_ms} ms waiting for stream event") from exc
        if item is None:
            raise RuntimeError("stream subscription is closed")

        if item.get("event") in {"delta", "terminal"}:
            topic = item["topic"]
            expected = self.expected_seq.get(topic, 0) + 1
            actual = int(item["seq"])
            if actual != expected:
                # The conformance-critical rule: a gap is repaired by an
                # explicit baseline replace, never by silently applying a patch.
                # Terminal frames participate in the same per-topic sequence,
                # so a missing terminal is repaired exactly like a missing delta.
                replacement = self.hub.baseline_event(topic)
                self.expected_seq[topic] = int(replacement["seq"])
                return replacement
            self.expected_seq[topic] = actual
        elif item.get("event") == "baseline":
            self.expected_seq[item["topic"]] = int(item["seq"])
        return item

    def close(self) -> None:
        if self.active:
            self.active = False
            self.hub.unsubscribe(self)
            self.queue.put(None)


class StreamHub:
    """Per-topic baseline + monotonically sequenced typed-delta event hub."""

    def __init__(self):
        self.lock = threading.RLock()
        self.generation = 1
        self.seq = {"turn": 0, "jobs": 0, "ui-state": 0, "plugin": 0, "presence": 0, "workshop": 0}
        self.state = {
            "turn": {"turns": {}},
            "jobs": {"jobs": {}},
            "ui-state": {},
            "plugin": {"plugins": {}},
            "presence": {},
            "workshop": {},
        }
        self.subscribers: list[StreamSubscription] = []

    def cursor(self, topic: str = "turn") -> str:
        with self.lock:
            return f"{self.generation}:{self.seq[topic]}"

    def baseline_event(self, topic: str) -> dict[str, Any]:
        with self.lock:
            return {
                "event": "baseline",
                "generation": self.generation,
                "seq": self.seq[topic],
                "cursor": f"{self.generation}:{self.seq[topic]}",
                "topic": topic,
                "data": deepcopy_json(self.state[topic]),
            }

    def subscribe(
        self,
        topics: list[str],
        cursor: str | None = None,
        operation_id: str | None = None,
        fault: str | None = None,
    ) -> StreamSubscription:
        unknown = [topic for topic in topics if topic not in self.seq]
        if unknown:
            raise ValueError(f"unknown stream topic(s): {', '.join(unknown)}")
        sub = StreamSubscription(self, topics, operation_id=operation_id)
        if fault != "gap":
            sub.gap_pending.clear()
        with self.lock:
            # Rev 1 says every topic opens with a baseline.  A cursor affects
            # resume provenance but never permits omitting that baseline; an
            # expired/foreign cursor therefore safely degrades to this replace.
            for topic in topics:
                baseline = self.baseline_event(topic)
                sub.expected_seq[topic] = int(baseline["seq"])
                sub.queue.put(baseline)
            self.subscribers.append(sub)
        return sub

    def unsubscribe(self, sub: StreamSubscription) -> None:
        with self.lock:
            if sub in self.subscribers:
                self.subscribers.remove(sub)

    def _publish(self, topic: str, event: dict[str, Any]) -> None:
        with self.lock:
            subscribers = list(self.subscribers)
        for sub in subscribers:
            sub.push(event)

    def _advance_seq_locked(self, topic: str) -> int:
        """Allocate the next per-topic sequence number.

        The caller must hold ``self.lock``.  Allocation and publication are kept
        inside that lock so subscribers observe sequence order, not merely
        monotonic numbers assigned under a race.  The reference-only gap fault
        deliberately skips one number once; the subscriber then has to repair
        with a baseline, whether the skipped frame would have been a delta or a
        terminal.
        """
        if topic not in self.seq:
            raise ValueError(f"unknown stream topic: {topic}")
        gap = any(sub.active and topic in sub.gap_pending for sub in self.subscribers)
        self.seq[topic] += 2 if gap else 1
        for sub in self.subscribers:
            sub.gap_pending.discard(topic)
        return self.seq[topic]

    def publish_delta(
        self,
        topic: str,
        op: str,
        payload: dict[str, Any],
        mutate=None,
    ) -> dict[str, Any]:
        with self.lock:
            seq = self._advance_seq_locked(topic)
            if mutate is not None:
                mutate(self.state[topic])
            event = {
                "event": "delta",
                "op": op,
                "generation": self.generation,
                "seq": seq,
                "cursor": f"{self.generation}:{seq}",
                "topic": topic,
                "payload": deepcopy_json(payload),
            }
            self._publish(topic, event)
        return event

    def publish_terminal(
        self,
        topic: str,
        kind: str,
        operation_id: str,
        result: Any = None,
        error: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        owning_topic = {"turn_end": "turn", "job_end": "jobs"}.get(kind)
        if owning_topic != topic:
            raise ValueError(f"terminal kind {kind!r} must ride topic {owning_topic!r}, not {topic!r}")
        with self.lock:
            seq = self._advance_seq_locked(topic)
            event: dict[str, Any] = {
                "event": "terminal",
                "kind": kind,
                "settled": True,
                "operation_id": operation_id,
                "topic": topic,
                "generation": self.generation,
                "seq": seq,
                "cursor": f"{self.generation}:{seq}",
            }
            if result is not None:
                event["result"] = deepcopy_json(result)
            if error is not None:
                event["error"] = deepcopy_json(error)
            self._publish(topic, event)
        return event

    def mutate_turn_state(self, turn_id: str, mutator) -> None:
        with self.lock:
            turns = self.state["turn"].setdefault("turns", {})
            mutator(turns.setdefault(turn_id, {"tokens": [], "steers": []}))


_PRIVATE_PROVIDER_KEYS = {"requires_grant", "plugin_requires_grant"}


class ReferenceDispatcher:
    """Deterministic executable-spec dispatcher."""

    def __init__(self, host_id: str = "host-ref", online_hosts: set[str] | None = None, hop_limit: int = 8):
        self.host_id = host_id
        self.device_id = "device-ref"
        self.online_hosts = set(online_hosts or {host_id})
        self.hop_limit = hop_limit
        self.host_bindings = {
            "s-offline": "host-offline",
            "s-remote": "host-remote",
        }
        self.hub = StreamHub()
        self.lock = threading.RLock()
        self.trace_counter = 0
        self.turn_counter = 0
        self.job_counter = 0
        self.delivery_counter = 0
        self.plugin_counter = 0
        self.turns: dict[str, dict[str, Any]] = {}
        self.jobs: dict[str, dict[str, Any]] = {}
        self.leases: dict[tuple[str, str], str] = {}
        self.idempotency: dict[tuple[str, str, str], dict[str, Any]] = {}
        self.capabilities = deepcopy_json(CAPABILITY_PROVIDERS)
        for verb, providers in deepcopy_json(PACK_CAPABILITY_PROVIDERS).items():
            self.capabilities.setdefault(verb, []).extend(providers)
        self.pins: dict[tuple[str, str], str] = {}
        self.state: dict[tuple[str, str, str | None], dict[str, Any]] = {}
        self.blobs: dict[str, dict[str, Any]] = {}
        self.plugins: dict[str, dict[str, Any]] = {}
        self.provides_registry: dict[str, dict[str, Any]] = {}
        self.provides_owners: dict[str, set[str]] = {}
        self.approvals = {row["id"]: deepcopy_json(row) for row in APPROVAL_SEED}
        self.worker_threads: list[threading.Thread] = []
        self.closed = False

    # ------------------------------------------------------------------
    # envelope plumbing

    def _trace_id(self) -> str:
        self.trace_counter += 1
        return f"trace-{self.trace_counter:04d}"

    @staticmethod
    def error_shape(code: str, message: str, details: dict[str, Any] | None = None) -> dict[str, Any]:
        if code not in ERROR_RETRYABLE:
            raise ValueError(f"unknown abi/v1 error code {code!r}")
        err = {"code": code, "message": message, "retryable": ERROR_RETRYABLE[code]}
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
            and set(scope).issubset({"workspace_id", "session_id", "host_id", "device_id", "persona_id"})
            and all(isinstance(scope[key], str) for key in scope)
        )

    @staticmethod
    def _valid_caller(caller: Any) -> bool:
        return (
            isinstance(caller, dict)
            and set(caller).issubset({"id", "class", "grants"})
            and isinstance(caller.get("id"), str)
            and bool(caller["id"])
            and caller.get("class") in CALLER_CLASSES
            and isinstance(caller.get("grants"), list)
            and all(isinstance(grant, str) for grant in caller["grants"])
        )

    def _envelope_error(self, envelope: Any) -> str | None:
        if not isinstance(envelope, dict):
            return "request envelope must be a JSON object"
        allowed = {"schema", "verb", "scope", "params", "idempotency_key", "caller"}
        extra = sorted(set(envelope) - allowed)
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
        if "caller" in envelope and not self._valid_caller(envelope["caller"]):
            return "request envelope caller is malformed"
        return None

    @staticmethod
    def _default_inproc_caller() -> dict[str, Any]:
        # The envelope schema makes caller optional.  For the in-process test
        # binding, absence denotes the local CLI principal rather than ambient
        # operator elevation.
        return {"id": "cli:inproc", "class": "cli", "grants": ["*"]}

    def invoke(self, envelope: dict[str, Any], transport_caller: dict[str, Any] | None = None) -> dict[str, Any]:
        trace_id = self._trace_id()
        problem = self._envelope_error(envelope)
        if problem:
            return self.error_response(trace_id, "invalid_request", problem)
        verb = envelope["verb"]
        if verb not in KERNEL_VERBS:
            # Rev 1 does not separately define unknown-verb.  It is a semantic
            # request rejection, not capability resolution, so invalid_request.
            return self.error_response(trace_id, "invalid_request", f"unknown kernel verb: {verb}")
        caller = deepcopy_json(transport_caller or envelope.get("caller") or self._default_inproc_caller())
        if not self._valid_caller(caller):
            return self.error_response(trace_id, "invalid_request", "derived caller is malformed")

        idem_key = envelope.get("idempotency_key")
        workspace_id = envelope["scope"]["workspace_id"]
        cache_key = (verb, workspace_id, idem_key) if isinstance(idem_key, str) and verb in MUTATING_VERBS else None
        if cache_key is not None and cache_key in self.idempotency:
            return self.success_response(trace_id, deepcopy_json(self.idempotency[cache_key]))

        try:
            transport = "http" if transport_caller is not None else "inproc"
            result = self._dispatch(verb, envelope, caller, transport)
        except ReferenceVerbError as exc:
            return self.error_response(trace_id, exc.code, exc.message, exc.details)
        except Exception as exc:  # fail loud with the mandatory error shape
            return self.error_response(
                trace_id,
                "internal",
                f"reference dispatcher internal error: {type(exc).__name__}: {exc}",
            )
        if cache_key is not None:
            self.idempotency[cache_key] = deepcopy_json(result)
        return self.success_response(trace_id, result)

    def _dispatch(self, verb: str, envelope: dict[str, Any], caller: dict[str, Any], transport: str = "inproc") -> Any:
        if verb == "system.health":
            return self._system_health()
        if verb == "system.describe":
            return self._system_describe()
        if verb == "turn.submit":
            return self._turn_submit(envelope, caller)
        if verb == "turn.steer":
            return self._turn_steer(envelope)
        if verb == "turn.cancel":
            return self._turn_cancel(envelope)
        if verb == "stream.subscribe":
            raise ReferenceVerbError("invalid_request", "stream.subscribe uses the streaming binding, not unary call")
        if verb == "jobs.catalog":
            return self._jobs_catalog()
        if verb == "jobs.call":
            return self._jobs_call(envelope)
        if verb == "jobs.get":
            return self._jobs_get(envelope)
        if verb == "jobs.cancel":
            return self._jobs_cancel(envelope)
        if verb == "capability.list":
            return self._capability_list()
        if verb == "capability.resolve":
            return self._capability_resolve(envelope, caller)
        if verb == "capability.invoke":
            return self._capability_invoke(envelope, caller)
        if verb == "capability.pin":
            return self._capability_pin(envelope)
        if verb == "capability.unpin":
            return self._capability_unpin(envelope)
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
            return self._plugin_dispatch(verb, envelope)
        if verb.startswith("approval."):
            return self._approval_dispatch(verb, envelope)
        if verb == "trigger.emit":
            return self._trigger_emit(envelope)
        raise AssertionError(f"verb registered but not dispatched: {verb}")

    # ------------------------------------------------------------------
    # system

    def _system_health(self) -> dict[str, Any]:
        return {
            "status": "ready",
            "checks": [
                {"name": "dispatcher", "ok": True, "detail": "reference"},
                {"name": "stream", "ok": True, "detail": "deterministic"},
            ],
            "host_id": self.host_id,
        }

    def _system_describe(self) -> dict[str, Any]:
        return {
            "abi_version": "abi/v1",
            "kernel_verbs": list(KERNEL_VERBS),
            "verb_packs": [
                {"name": "session", "version": "v1"},
                {"name": "memory", "version": "v1"},
                {"name": "skills", "version": "v1"},
                {"name": "mcp", "version": "v1"},
                {"name": "usage", "version": "v1"},
                {"name": "keyring", "version": "v1"},
                {"name": "secret", "version": "v1"},
                {"name": "files", "version": "v1"},
                {"name": "docs", "version": "v1"},
                {"name": "onboarding", "version": "v1"},
                {"name": "voice", "version": "v1"},
                {"name": "host", "version": "v1"},
                {"name": "workshop", "version": "v1"},
                {"name": "workspace", "version": "v1"},
            ],
            "host_id": self.host_id,
            "device_id": self.device_id,
            "capabilities_summary": {
                "count": len(self.capabilities),
                "providers": sum(len(entries) for entries in self.capabilities.values()),
            },
        }

    # ------------------------------------------------------------------
    # turns and stream

    @staticmethod
    def _require_keys(params: dict[str, Any], required: list[str], allowed: set[str], verb: str) -> None:
        missing = [key for key in required if key not in params]
        if missing:
            raise ReferenceVerbError("invalid_request", f"{verb} missing required param(s): {', '.join(missing)}")
        extra = sorted(set(params) - allowed)
        if extra:
            raise ReferenceVerbError("invalid_request", f"{verb} has unknown param(s): {', '.join(extra)}")

    def _turn_submit(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["session_id", "input"], {"session_id", "host_id", "persona_id", "input", "hop_count", "lease"}, "turn.submit")
        if not isinstance(params["session_id"], str) or not params["session_id"]:
            raise ReferenceVerbError("invalid_request", "turn.submit session_id must be a non-empty string")
        input_obj = params["input"]
        if not isinstance(input_obj, dict) or not isinstance(input_obj.get("text"), str):
            raise ReferenceVerbError("invalid_request", "turn.submit input.text is required")
        hop_count = params.get("hop_count", 0)
        if not isinstance(hop_count, int) or hop_count < 0:
            raise ReferenceVerbError("invalid_request", "turn.submit hop_count must be a non-negative integer")
        if hop_count > self.hop_limit:
            raise ReferenceVerbError(
                "hop_limit",
                f"turn forwarding hop limit exceeded ({hop_count} > {self.hop_limit})",
                {"hop_count": hop_count, "limit": self.hop_limit},
            )

        session_id = params["session_id"]
        target_host = params.get("host_id") or self.host_bindings.get(session_id) or self.host_id
        if target_host not in self.online_hosts:
            raise ReferenceVerbError(
                "host_offline",
                f"session:host target {target_host} is offline",
                {"host_id": target_host, "session_id": session_id},
            )

        lease_conf = params.get("lease", {"acquire": True})
        acquire = lease_conf.get("acquire", True) if isinstance(lease_conf, dict) else True
        workspace_id = envelope["scope"]["workspace_id"]
        lease_key = (workspace_id, session_id)
        if acquire and lease_key in self.leases:
            raise ReferenceVerbError(
                "lease_conflict",
                "run-lock lease for (workspace, session) is already held",
                {"workspace_id": workspace_id, "session_id": session_id, "holder_operation_id": self.leases[lease_key]},
            )

        self.turn_counter += 1
        n = self.turn_counter
        turn_id = f"turn-{n}"
        operation_id = f"op-turn-{n}"
        cancel_event = threading.Event()
        if input_obj["text"].startswith("HOLD-UNTIL-STEER"):
            hold_mode = "steer"
        elif input_obj["text"].startswith("HOLD"):
            hold_mode = "forever"
        else:
            hold_mode = None
        record = {
            "turn_id": turn_id,
            "operation_id": operation_id,
            "workspace_id": workspace_id,
            "session_id": session_id,
            "input": input_obj["text"],
            "host_id": target_host,
            "status": "running",
            "tokens": [],
            "steers": [],
            "cancel_event": cancel_event,
            "steer_event": threading.Event(),
            "hold_mode": hold_mode,
        }
        self.turns[turn_id] = record
        if acquire:
            self.leases[lease_key] = operation_id

        def initial_state(row):
            row.update(
                {
                    "operation_id": operation_id,
                    "session_id": session_id,
                    "status": "running",
                    "tokens": [],
                    "steers": [],
                }
            )

        self.hub.mutate_turn_state(turn_id, initial_state)
        thread = threading.Thread(target=self._run_turn, args=(record,), name=f"reference-{turn_id}", daemon=True)
        self.worker_threads.append(thread)
        thread.start()
        return {
            "operation_id": operation_id,
            "turn_id": turn_id,
            "host_id": target_host,
            "stream_cursor": self.hub.cursor("turn"),
        }

    def _turn_token_deltas(self, record: dict[str, Any]) -> None:
        # A short scripted asynchronous turn.  The first delay gives a
        # subscriber a deterministic window to attach before deltas begin.
        time.sleep(0.08)
        for token in ("reference-", "output"):
            if record["cancel_event"].is_set():
                return
            record["tokens"].append(token)

            def mutate(topic_state, token=token, record=record):
                topic_state.setdefault("turns", {})[record["turn_id"]]["tokens"].append(token)

            self.hub.publish_delta(
                "turn",
                "append",
                {
                    "operation_id": record["operation_id"],
                    "turn_id": record["turn_id"],
                    "kind": "token",
                    "token": token,
                },
                mutate,
            )
            time.sleep(0.035)

    def _run_turn(self, record: dict[str, Any]) -> None:
        try:
            # HOLD-UNTIL-STEER is a deterministic fixture script: no token may
            # race ahead of the steer delta.  HOLD keeps the lease/run active
            # until cancellation and never emits token deltas.
            if record["hold_mode"] == "steer":
                while not record["steer_event"].is_set() and not record["cancel_event"].is_set():
                    time.sleep(0.005)
            if not record["cancel_event"].is_set() and record["hold_mode"] != "forever":
                self._turn_token_deltas(record)
            while record["hold_mode"] == "forever" and not record["cancel_event"].is_set():
                time.sleep(0.01)
            if record["cancel_event"].is_set():
                record["status"] = "cancelled"

                def mutate_cancel(row):
                    row["status"] = "cancelled"

                self.hub.mutate_turn_state(record["turn_id"], mutate_cancel)
                self.hub.publish_terminal(
                    "turn",
                    "turn_end",
                    record["operation_id"],
                    error=self.error_shape("cancelled", "operation was explicitly cancelled"),
                )
                return
            record["status"] = "settled"
            text = "".join(record["tokens"])

            def mutate_done(row):
                row["status"] = "settled"

            self.hub.mutate_turn_state(record["turn_id"], mutate_done)
            self.hub.publish_terminal(
                "turn",
                "turn_end",
                record["operation_id"],
                result={"turn_id": record["turn_id"], "text": text},
            )
        finally:
            lease_key = (record["workspace_id"], record["session_id"])
            if self.leases.get(lease_key) == record["operation_id"]:
                self.leases.pop(lease_key, None)

    def _find_turn(self, params: dict[str, Any]) -> dict[str, Any] | None:
        if params.get("turn_id"):
            return self.turns.get(params["turn_id"])
        if params.get("operation_id"):
            for turn in self.turns.values():
                if turn["operation_id"] == params["operation_id"]:
                    return turn
        if params.get("session_id"):
            matches = [turn for turn in self.turns.values() if turn["session_id"] == params["session_id"] and turn["status"] == "running"]
            if matches:
                return matches[-1]
        return None

    def _turn_steer(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["turn_id", "input"], {"turn_id", "operation_id", "input"}, "turn.steer")
        if not isinstance(params.get("input"), dict) or not isinstance(params["input"].get("text"), str):
            raise ReferenceVerbError("invalid_request", "turn.steer input.text is required")
        turn = self._find_turn(params)
        if turn is None or turn["status"] != "running":
            raise ReferenceVerbError("not_found", "active turn not found", {"turn_id": params.get("turn_id")})
        turn["steers"].append(params["input"]["text"])

        def mutate(topic_state, turn=turn, text=params["input"]["text"]):
            topic_state.setdefault("turns", {})[turn["turn_id"]]["steers"].append(text)

        self.hub.publish_delta(
            "turn",
            "append",
            {
                "operation_id": turn["operation_id"],
                "turn_id": turn["turn_id"],
                "kind": "steer",
                "text": params["input"]["text"],
            },
            mutate,
        )
        # Release the deterministic fixture gate only after the steer delta has
        # been queued; this preserves stream ordering even on a preempted worker.
        turn["steer_event"].set()
        return {"accepted": True, "turn_id": turn["turn_id"]}

    def _turn_cancel(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        if not any(key in params for key in ("turn_id", "operation_id", "session_id")):
            raise ReferenceVerbError("invalid_request", "turn.cancel requires turn_id, operation_id, or session_id")
        extra = sorted(set(params) - {"turn_id", "operation_id", "session_id"})
        if extra:
            raise ReferenceVerbError("invalid_request", f"turn.cancel has unknown param(s): {', '.join(extra)}")
        turn = self._find_turn(params)
        if turn is None:
            raise ReferenceVerbError("not_found", "turn not found", {k: v for k, v in params.items() if k in {"turn_id", "operation_id", "session_id"}})
        turn["cancel_event"].set()
        return {"cancelled": True, "turn_id": turn["turn_id"], "operation_id": turn["operation_id"]}

    def subscribe(self, topics: list[str], cursor: str | None = None, operation_id: str | None = None, fault: str | None = None) -> StreamSubscription:
        return self.hub.subscribe(topics, cursor=cursor, operation_id=operation_id, fault=fault)

    # ------------------------------------------------------------------
    # jobs

    def _jobs_catalog(self) -> dict[str, Any]:
        return {
            "jobs": [
                {
                    "verb": verb,
                    "schema": deepcopy_json(row["schema"]),
                    "availability": row["availability"],
                    "origin": row["origin"],
                    "description": row["description"],
                }
                for verb, row in sorted(JOB_CATALOG.items())
            ]
        }

    def _jobs_call(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["verb", "params"], {"verb", "params", "workspace_id", "schedule"}, "jobs.call")
        job_verb = params["verb"]
        if job_verb not in JOB_CATALOG:
            raise ReferenceVerbError("missing_capability", f"job verb is not catalogued: {job_verb}", {"verb": job_verb})
        if not isinstance(params["params"], dict):
            raise ReferenceVerbError("invalid_request", "jobs.call params must be an object")
        self.job_counter += 1
        n = self.job_counter
        job_id = f"job-{n}"
        operation_id = f"op-job-{n}"
        job = {
            "job_id": job_id,
            "operation_id": operation_id,
            "verb": job_verb,
            "params": deepcopy_json(params["params"]),
            "status": "running",
            "log_tail": [f"started {job_verb}"],
        }
        self.jobs[job_id] = job
        if job_verb == "fixture.echo":
            text = params["params"].get("text", "")
            job["status"] = "settled"
            job["result"] = {"echo": text}
            job["log_tail"].append("settled")
            self.hub.publish_terminal("jobs", "job_end", operation_id, result={"job_id": job_id, "echo": text})
        return {"job_id": job_id, "operation_id": operation_id}

    def _jobs_get(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        if not isinstance(params.get("job_id"), str):
            raise ReferenceVerbError("invalid_request", "jobs.get requires job_id")
        job = self.jobs.get(params["job_id"])
        if job is None:
            raise ReferenceVerbError("not_found", "job not found", {"job_id": params["job_id"]})
        result = {
            "job_id": job["job_id"],
            "status": job["status"],
            "log_tail": list(job["log_tail"]),
        }
        if "result" in job:
            result["result"] = deepcopy_json(job["result"])
        if "error" in job:
            result["error"] = deepcopy_json(job["error"])
        return result

    def _jobs_cancel(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        if not isinstance(params.get("job_id"), str):
            raise ReferenceVerbError("invalid_request", "jobs.cancel requires job_id")
        job = self.jobs.get(params["job_id"])
        if job is None:
            raise ReferenceVerbError("not_found", "job not found", {"job_id": params["job_id"]})
        if job["status"] not in {"queued", "running"}:
            raise ReferenceVerbError("conflict", "job is already terminal", {"job_id": job["job_id"], "status": job["status"]})
        job["status"] = "cancelled"
        job["error"] = self.error_shape("cancelled", "job was explicitly cancelled")
        job["log_tail"].append("cancelled")
        self.hub.publish_terminal("jobs", "job_end", job["operation_id"], error=job["error"])
        return {"cancelled": True, "job_id": job["job_id"], "operation_id": job["operation_id"]}

    # ------------------------------------------------------------------
    # reverse-RPC device registrations (wave A3a mirror)
    #
    # The reference oracle does not implement the host-rpc wire protocol —
    # the frame transport is kernel-side and graft-tested.  What the oracle
    # mirrors is the registry's OBSERVABLE capability-graph effect: a
    # connected+registered device contributes host-origin, device_id-scoped
    # provider rows; disconnect removes them (``missing``); §9.6 requires a
    # ``cap:<id>`` grant for plugin caller classes only.

    def host_rpc_register(self, device_id: str, capabilities: list[dict[str, Any]]) -> dict[str, Any]:
        if not isinstance(device_id, str) or not device_id:
            raise ValueError("host_rpc_register requires a device_id")
        provider_id = f"host.{device_id}"
        # Re-register replaces the declared set, like the kernel path.
        self.host_rpc_disconnect(device_id)
        for item in capabilities:
            capability_id = item.get("capability_id")
            if not isinstance(capability_id, str) or not capability_id.startswith("host."):
                raise ValueError(f"host-rpc register only accepts host.* capability ids: {capability_id!r}")
            self.capabilities.setdefault(capability_id, []).append(
                {
                    "provider_id": provider_id,
                    "rank": 50,
                    "origin": "host",
                    "affordances": list(item.get("affordances") or ["sync"]),
                    "device_id": device_id,
                    "plugin_requires_grant": f"cap:{capability_id}",
                }
            )
        return {"registered": True, "device_id": device_id}

    def host_rpc_disconnect(self, device_id: str) -> None:
        provider_id = f"host.{device_id}"
        for capability_id in list(self.capabilities):
            rows = [p for p in self.capabilities[capability_id] if p["provider_id"] != provider_id]
            if rows:
                self.capabilities[capability_id] = rows
            else:
                del self.capabilities[capability_id]

    # ------------------------------------------------------------------
    # capabilities

    @staticmethod
    def _has_grant(caller: dict[str, Any], grant: str) -> bool:
        return "*" in caller.get("grants", []) or grant in caller.get("grants", [])

    def _capability_entries(self) -> dict[str, list[dict[str, Any]]]:
        entries = deepcopy_json(self.capabilities)
        for plugin in self.plugins.values():
            if not plugin["enabled"]:
                continue
            for declaration in plugin["manifest"].get("provides", []):
                if declaration.get("kind") == "capability":
                    entries.setdefault(declaration["id"], []).append(
                        {
                            "provider_id": f"plugin.{plugin['id']}",
                            "rank": 50,
                            "origin": "plugin",
                            "affordances": ["sync"],
                        }
                    )
        return entries

    def _capability_list(self) -> dict[str, Any]:
        entries = self._capability_entries()
        return {
            "capabilities": [
                {
                    "id": capability_id,
                    "affordances": sorted({a for provider in providers for a in provider.get("affordances", [])}),
                    "providers": sorted(
                        [
                            {k: v for k, v in provider.items() if k not in _PRIVATE_PROVIDER_KEYS}
                            for provider in providers
                        ],
                        key=lambda row: (row["rank"], row["provider_id"]),
                    ),
                }
                for capability_id, providers in sorted(entries.items())
            ]
        }

    def _resolution(self, params: dict[str, Any], caller: dict[str, Any], workspace_id: str) -> dict[str, Any]:
        capability_id = params.get("capability_id")
        entries = self._capability_entries()
        providers = list(entries.get(capability_id, []))
        affordance = params.get("affordance")
        if affordance:
            providers = [p for p in providers if affordance in p.get("affordances", [])]
        device_id = params.get("device_id")
        if device_id:
            providers = [p for p in providers if p.get("device_id") == device_id]
        if not providers:
            return {"status": "missing", "reason": "no provider satisfies the capability/affordance"}
        inaccessible = [p for p in providers if p.get("requires_grant") and not self._has_grant(caller, p["requires_grant"])]
        # §9.6: plugin caller classes need an explicit cap:<id> grant for
        # host-provided capabilities; all other caller classes are unaffected.
        if str(caller.get("class") or "").startswith("plugin-"):
            inaccessible += [
                p
                for p in providers
                if p not in inaccessible and p.get("plugin_requires_grant") and not self._has_grant(caller, p["plugin_requires_grant"])
            ]
        accessible = [p for p in providers if p not in inaccessible]
        if providers and not accessible:
            return {"status": "forbidden", "reason": "authenticated caller lacks the required provider grant"}
        providers = sorted(accessible, key=lambda row: (row["rank"], row["provider_id"]))
        pin = self.pins.get((workspace_id, capability_id))
        if pin:
            for provider in providers:
                if provider["provider_id"] == pin:
                    return {"status": "ok", "provider": {k: v for k, v in provider.items() if k not in _PRIVATE_PROVIDER_KEYS}}
        if len(providers) == 1:
            return {"status": "ok", "provider": {k: v for k, v in providers[0].items() if k not in _PRIVATE_PROVIDER_KEYS}}
        return {
            "status": "ambiguous",
            "candidates": [{k: v for k, v in provider.items() if k not in _PRIVATE_PROVIDER_KEYS} for provider in providers],
            "reason": "multiple providers and no workspace pin",
        }

    def _capability_resolve(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id"], {"capability_id", "affordance", "device_id"}, "capability.resolve")
        return self._resolution(params, caller, envelope["scope"]["workspace_id"])

    def _capability_invoke(self, envelope: dict[str, Any], caller: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id", "params"], {"capability_id", "affordance", "device_id", "params", "timeout_ms"}, "capability.invoke")
        resolution = self._resolution(params, caller, envelope["scope"]["workspace_id"])
        status = resolution["status"]
        if status == "missing":
            raise ReferenceVerbError("missing_capability", "no provider satisfies the capability", {"capability_id": params["capability_id"]})
        if status == "ambiguous":
            raise ReferenceVerbError(
                "ambiguous_capability",
                "multiple providers satisfy the capability and no pin is set",
                {"candidates": resolution.get("candidates", [])},
            )
        if status == "forbidden":
            raise ReferenceVerbError("forbidden", "caller lacks the required provider grant", {"capability_id": params["capability_id"]})
        return {
            "provider_id": resolution["provider"]["provider_id"],
            "output": {"echo": deepcopy_json(params["params"])},
        }

    def _capability_pin(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id", "provider_id"], {"capability_id", "provider_id", "workspace_id"}, "capability.pin")
        workspace_id = params.get("workspace_id") or envelope["scope"]["workspace_id"]
        providers = self._capability_entries().get(params["capability_id"], [])
        if params["provider_id"] not in {p["provider_id"] for p in providers}:
            raise ReferenceVerbError("not_found", "cannot pin a provider that does not provide the capability", params)
        self.pins[(workspace_id, params["capability_id"])] = params["provider_id"]
        return {"pinned": True, "capability_id": params["capability_id"], "provider_id": params["provider_id"], "workspace_id": workspace_id}

    def _capability_unpin(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        self._require_keys(params, ["capability_id"], {"capability_id", "workspace_id"}, "capability.unpin")
        workspace_id = params.get("workspace_id") or envelope["scope"]["workspace_id"]
        existed = self.pins.pop((workspace_id, params["capability_id"]), None)
        return {"unpinned": existed is not None, "capability_id": params["capability_id"], "workspace_id": workspace_id}

    # ------------------------------------------------------------------
    # state

    def _state_key(self, params: dict[str, Any]) -> tuple[str, str, str | None]:
        storage_class = params.get("storage_class")
        key = params.get("key")
        plugin_id = params.get("plugin_id")
        if storage_class not in {"local-ui", "synced-store", "host-only"}:
            raise ReferenceVerbError("invalid_request", "state storage_class must be local-ui, synced-store, or host-only")
        if not isinstance(key, str) or not key:
            raise ReferenceVerbError("invalid_request", "state key must be a non-empty string")
        if plugin_id is not None and not isinstance(plugin_id, str):
            raise ReferenceVerbError("invalid_request", "state plugin_id must be a string")
        # Reference-level mirror of the agents_workspace.domain_storage_class
        # seam (the oracle is stdlib-only and cannot import it): a ``<ns>:``
        # key in a known domain namespace is bound to that domain's class;
        # unlisted domain namespaces fail closed to host-only.  State-level
        # prefixes (``map:``, ``board:``…) keep the declared class.
        namespace = key.split(":", 1)[0] if ":" in key else None
        if namespace in STATE_DOMAIN_NAMESPACES:
            bound = STATE_DOMAIN_CLASS.get(namespace, "host-only")
            if bound != storage_class:
                raise ReferenceVerbError(
                    "invalid_request",
                    f"state namespace {namespace!r} is bound to storage class {bound!r}",
                    {"namespace": namespace, "bound_storage_class": bound, "declared_storage_class": storage_class},
                )
        return storage_class, key, plugin_id

    def _check_state_access(self, key: tuple[str, str, str | None], caller: dict[str, Any], transport: str) -> None:
        storage_class, _key, plugin_id = key
        caller_class = caller["class"]
        if storage_class == "host-only" and transport == "http":
            # Fail closed on the never-sync boundary: even an authenticated
            # operator transport cannot move host-only state across the wire in
            # the reference binding.  Local in-process control plane callers may
            # still use the class explicitly.
            raise ReferenceVerbError("forbidden", "host-only state is forbidden across the wire", {"storage_class": storage_class})
        if caller_class in {"plugin-t1", "plugin-t2"}:
            if storage_class == "host-only":
                raise ReferenceVerbError("forbidden", "plugins may never access host-only storage", {"storage_class": storage_class})
            if storage_class == "local-ui" and plugin_id != caller["id"]:
                raise ReferenceVerbError(
                    "forbidden",
                    "plugins may access only their own local-ui scope",
                    {"storage_class": storage_class, "plugin_id": plugin_id, "caller": caller["id"]},
                )
            if storage_class == "synced-store" and not self._has_grant(caller, "state:synced-store"):
                raise ReferenceVerbError("forbidden", "plugin lacks an explicit synced-store projection grant")

    def _state_get(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> dict[str, Any]:
        key = self._state_key(envelope["params"])
        self._check_state_access(key, caller, transport)
        if key not in self.state:
            raise ReferenceVerbError("not_found", "state key not found", {"key": key[1], "storage_class": key[0]})
        row = self.state[key]
        result = {"key": key[1], "rev": row["rev"], "value": deepcopy_json(row["value"])}
        if row.get("strip"):
            result["strip"] = deepcopy_json(row["strip"])
        return result

    def _state_write_common(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str, value: Any) -> dict[str, Any]:
        key = self._state_key(envelope["params"])
        self._check_state_access(key, caller, transport)
        expected = envelope["params"].get("expected_rev")
        current_rev = self.state.get(key, {"rev": 0})["rev"]
        if expected is not None and expected != current_rev:
            raise ReferenceVerbError(
                "conflict",
                "expected_rev does not match current state revision",
                {"key": key[1], "storage_class": key[0], "expected_rev": expected, "actual_rev": current_rev},
            )
        new_rev = current_rev + 1
        self.state[key] = {"value": deepcopy_json(value), "rev": new_rev, "strip": envelope["params"].get("strip")}
        self._emit_ui_state(envelope["scope"]["workspace_id"], key, new_rev, value)
        return {"key": key[1], "rev": new_rev}

    def _emit_ui_state(self, workspace_id: str, key: tuple[str, str, str | None], rev: int, value: Any) -> None:
        """Mirror of the kernel's local-ui -> ui-state topic projection."""
        storage_class, state_key, plugin_id = key
        if storage_class != "local-ui":
            return
        scope = plugin_id or "workspace"
        payload: dict[str, Any] = {
            "workspace_id": workspace_id,
            "scope": scope,
            "key": state_key,
            "rev": rev,
            "value": deepcopy_json(value),
        }
        if plugin_id:
            payload["plugin_id"] = plugin_id
        row = self.state.get(key)
        if row and row.get("strip") is not None:
            payload["strip"] = deepcopy_json(row["strip"])

        def mutate(state: dict[str, Any]) -> None:
            state.setdefault(workspace_id, {}).setdefault(scope, {})[state_key] = {"rev": rev, "value": deepcopy_json(value)}

        self.hub.publish_delta("ui-state", "patch", payload, mutate)

    def _state_set(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> dict[str, Any]:
        if "value" not in envelope["params"]:
            raise ReferenceVerbError("invalid_request", "state.set requires value")
        return self._state_write_common(envelope, caller, transport, envelope["params"]["value"])

    @staticmethod
    def _apply_patch(value: Any, patch: list[dict[str, Any]]) -> Any:
        doc = deepcopy_json(value)
        for op in patch:
            path = op.get("path")
            if not isinstance(path, str) or not path.startswith("/"):
                raise ReferenceVerbError("invalid_request", "state.patch op path must start with '/'")
            parts = [part for part in path.split("/") if part]
            target = doc
            for part in parts[:-1]:
                if not isinstance(target, dict) or part not in target:
                    raise ReferenceVerbError("invalid_request", f"state.patch path does not exist: {path}")
                target = target[part]
            if not parts:
                if op.get("op") == "replace":
                    doc = op.get("value")
                    continue
                raise ReferenceVerbError("invalid_request", "state.patch root supports replace only")
            leaf = parts[-1]
            if not isinstance(target, dict):
                raise ReferenceVerbError("invalid_request", f"state.patch parent is not an object: {path}")
            if op.get("op") in {"add", "replace"}:
                if "value" not in op:
                    raise ReferenceVerbError("invalid_request", "state.patch add/replace requires value")
                target[leaf] = deepcopy_json(op["value"])
            elif op.get("op") == "remove":
                if leaf not in target:
                    raise ReferenceVerbError("invalid_request", f"state.patch path does not exist: {path}")
                del target[leaf]
            else:
                raise ReferenceVerbError("invalid_request", f"unsupported state.patch op: {op.get('op')}")
        return doc

    def _state_patch(self, envelope: dict[str, Any], caller: dict[str, Any], transport: str) -> dict[str, Any]:
        key = self._state_key(envelope["params"])
        self._check_state_access(key, caller, transport)
        patch = envelope["params"].get("patch")
        if not isinstance(patch, list) or not all(isinstance(op, dict) for op in patch):
            raise ReferenceVerbError("invalid_request", "state.patch requires a JSON-Patch-style object array")
        if key not in self.state:
            raise ReferenceVerbError("not_found", "state key not found", {"key": key[1], "storage_class": key[0]})
        expected = envelope["params"].get("expected_rev")
        current_rev = self.state[key]["rev"]
        if expected is not None and expected != current_rev:
            raise ReferenceVerbError(
                "conflict",
                "expected_rev does not match current state revision",
                {"key": key[1], "storage_class": key[0], "expected_rev": expected, "actual_rev": current_rev},
            )
        new_value = self._apply_patch(self.state[key]["value"], patch)
        self.state[key]["value"] = new_value
        self.state[key]["rev"] = current_rev + 1
        self._emit_ui_state(envelope["scope"]["workspace_id"], key, current_rev + 1, new_value)
        return {"key": key[1], "rev": current_rev + 1}

    # ------------------------------------------------------------------
    # blobs

    def put_blob_bytes(self, data: bytes, content_type: str = "application/octet-stream") -> dict[str, Any]:
        sha = hashlib.sha256(data).hexdigest()
        deduplicated = sha in self.blobs
        self.blobs[sha] = {"data": bytes(data), "size": len(data), "content_type": content_type}
        result = {"sha256": sha, "size": len(data), "content_type": content_type, "deduplicated": deduplicated}
        return result

    def get_blob_bytes(self, sha256: str, byte_range: dict[str, int] | None = None) -> tuple[dict[str, Any] | None, bytes, int, str | None, dict[str, Any] | None]:
        row = self.blobs.get(sha256)
        if row is None:
            return None, b"", 404, None, {"sha256": sha256}
        data = row["data"]
        status = 200
        content_range = None
        if byte_range is not None:
            start = byte_range.get("start")
            end = byte_range.get("end")
            if not isinstance(start, int) or start < 0 or (end is not None and (not isinstance(end, int) or end < start)):
                return row, b"", 416, None, {"reason": "malformed range"}
            if start >= len(data):
                return row, b"", 416, None, {"reason": "range start beyond end", "size": len(data)}
            inclusive_end = len(data) - 1 if end is None else min(end, len(data) - 1)
            data = data[start : inclusive_end + 1]
            status = 206
            content_range = f"bytes {start}-{inclusive_end}/{len(row['data'])}"
        return row, data, status, content_range, None

    def _blob_put(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        data_b64 = params.get("data_base64")
        if not isinstance(data_b64, str):
            raise ReferenceVerbError("invalid_request", "blob.put requires data_base64 in the JSON verb projection")
        try:
            data = base64.b64decode(data_b64.encode("ascii"), validate=True)
        except Exception as exc:
            raise ReferenceVerbError("invalid_request", "blob.put data_base64 is not valid base64") from exc
        return self.put_blob_bytes(data, params.get("content_type", "application/octet-stream"))

    def _blob_get(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        sha = params.get("sha256")
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha):
            raise ReferenceVerbError("invalid_request", "blob.get requires a lowercase sha256 hex string")
        row, data, status, content_range, error_details = self.get_blob_bytes(sha, params.get("range"))
        if row is None:
            raise ReferenceVerbError("not_found", "blob not found", error_details)
        if status == 416:
            raise ReferenceVerbError("invalid_request", "blob byte range is unsatisfiable", {**(error_details or {}), "http_status": 416})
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
        sha = envelope["params"].get("sha256")
        row = self.blobs.get(sha)
        if row is None:
            raise ReferenceVerbError("not_found", "blob not found", {"sha256": sha})
        return {"sha256": sha, "size": row["size"], "content_type": row["content_type"]}

    # ------------------------------------------------------------------
    # plugins

    @staticmethod
    def _validate_manifest(manifest: Any) -> None:
        if not isinstance(manifest, dict):
            raise ReferenceVerbError("invalid_request", "plugin manifest must be an object")
        for key in ("schema", "id", "version", "trust_tier"):
            if key not in manifest:
                raise ReferenceVerbError("invalid_request", f"plugin manifest missing {key}")
        if manifest["schema"] != "plugin/v1":
            raise ReferenceVerbError("invalid_request", "plugin manifest schema must be plugin/v1")
        if manifest["trust_tier"] not in {"L0", "L1", "L2"}:
            raise ReferenceVerbError("invalid_request", "plugin manifest trust_tier must be L0, L1, or L2")

    def _plugin_delta(self, op: str, workspace_id: str, plugin_id: str, row: dict[str, Any] | None) -> None:
        """Mirror of the kernel's plugin-table -> ``plugin`` topic projection."""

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

    def _plugin_dispatch(self, verb: str, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        workspace_id = envelope["scope"]["workspace_id"]
        if verb == "plugin.list":
            return {"plugins": [deepcopy_json(plugin["row"]) for plugin in sorted(self.plugins.values(), key=lambda p: p["id"])]}
        if verb == "plugin.install":
            manifest = params.get("manifest")
            self._validate_manifest(manifest)
            plugin_id = manifest["id"]
            if plugin_id in self.plugins:
                raise ReferenceVerbError("conflict", "plugin id is already installed", {"plugin_id": plugin_id})
            # Collision validation happens before any registry mutation.
            provides = manifest.get("provides", [])
            if not isinstance(provides, list):
                raise ReferenceVerbError("invalid_request", "plugin manifest provides must be an array")
            for declaration in provides:
                cap_id = declaration.get("id") if isinstance(declaration, dict) else None
                if not cap_id:
                    raise ReferenceVerbError("invalid_request", "plugin provides rows require id")
                existing = self.provides_registry.get(cap_id)
                if existing is not None and existing != declaration:
                    raise ReferenceVerbError(
                        "invalid_request",
                        "capability declaration collision: same id with different shape",
                        {"capability_id": cap_id, "existing": existing, "incoming": declaration},
                    )
            row = {
                "id": plugin_id,
                "version": manifest["version"],
                "trust_tier": manifest["trust_tier"],
                "enabled": False,
                "origin": "workspace",
            }
            self.plugins[plugin_id] = {"id": plugin_id, "manifest": deepcopy_json(manifest), "row": row, "enabled": False}
            for declaration in provides:
                self.provides_registry.setdefault(declaration["id"], deepcopy_json(declaration))
                self.provides_owners.setdefault(declaration["id"], set()).add(plugin_id)
            self._plugin_delta("insert", workspace_id, plugin_id, row)
            return {"installed": True, "plugin_id": plugin_id, "enabled": False}

        plugin_id = params.get("plugin_id")
        if not isinstance(plugin_id, str):
            raise ReferenceVerbError("invalid_request", f"{verb} requires plugin_id")
        plugin = self.plugins.get(plugin_id)
        if plugin is None:
            raise ReferenceVerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        if verb == "plugin.get":
            return {"plugin": deepcopy_json(plugin["row"]), "manifest": deepcopy_json(plugin["manifest"])}
        if verb == "plugin.enable":
            plugin["enabled"] = True
            plugin["row"]["enabled"] = True
            self._plugin_delta("patch", workspace_id, plugin_id, plugin["row"])
            return {"plugin_id": plugin_id, "enabled": True}
        if verb == "plugin.disable":
            plugin["enabled"] = False
            plugin["row"]["enabled"] = False
            self._plugin_delta("patch", workspace_id, plugin_id, plugin["row"])
            return {"plugin_id": plugin_id, "enabled": False}
        if verb == "plugin.uninstall":
            for declaration in plugin["manifest"].get("provides", []):
                capability_id = declaration.get("id")
                owners = self.provides_owners.get(capability_id, set())
                owners.discard(plugin_id)
                if owners:
                    self.provides_owners[capability_id] = owners
                else:
                    self.provides_owners.pop(capability_id, None)
                    self.provides_registry.pop(capability_id, None)
            del self.plugins[plugin_id]
            self._plugin_delta("remove", workspace_id, plugin_id, None)
            return {"plugin_id": plugin_id, "uninstalled": True}
        if verb == "plugin.reload":
            self._plugin_delta("patch", workspace_id, plugin_id, plugin["row"])
            return {"plugin_id": plugin_id, "reloaded": True}
        raise AssertionError(verb)

    # ------------------------------------------------------------------
    # approvals and triggers

    def _approval_dispatch(self, verb: str, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        workspace_id = envelope["scope"]["workspace_id"]
        if verb == "approval.list":
            rows = [deepcopy_json(row) for row in self.approvals.values() if row.get("workspace_id") in {workspace_id, None}]
            rows.sort(key=lambda row: row["id"])
            return {"approvals": rows}
        if verb == "approval.get":
            approval_id = params.get("approval_id")
            row = self.approvals.get(approval_id)
            if row is None:
                raise ReferenceVerbError("not_found", "approval not found", {"approval_id": approval_id})
            return {"approval": deepcopy_json(row)}
        if verb == "approval.respond":
            approval_id = params.get("approval_id")
            allow = params.get("allow")
            if not isinstance(approval_id, str) or not isinstance(allow, bool):
                raise ReferenceVerbError("invalid_request", "approval.respond requires approval_id and boolean allow")
            row = self.approvals.get(approval_id)
            if row is None:
                raise ReferenceVerbError("not_found", "approval not found", {"approval_id": approval_id})
            if row["status"] != "pending":
                raise ReferenceVerbError("conflict", "approval is already decided", {"approval_id": approval_id, "status": row["status"]})
            row["status"] = "allowed" if allow else "denied"
            return {
                "approval_id": approval_id,
                "status": row["status"],
                "remember": bool(params.get("remember", False)),
                "pattern": params.get("pattern"),
            }
        raise AssertionError(verb)

    def _trigger_emit(self, envelope: dict[str, Any]) -> dict[str, Any]:
        params = envelope["params"]
        trigger = params.get("trigger")
        payload = params.get("payload")
        if not isinstance(trigger, str) or not trigger or not isinstance(payload, dict):
            raise ReferenceVerbError("invalid_request", "trigger.emit requires trigger and object payload")
        self.delivery_counter += 1
        return {"accepted": True, "trigger": trigger, "delivery_id": f"delivery-{self.delivery_counter}"}

    # ------------------------------------------------------------------

    def close(self) -> None:
        self.closed = True
        for turn in self.turns.values():
            turn["cancel_event"].set()
        for thread in list(self.worker_threads):
            thread.join(timeout=0.5)


class ReferenceVerbError(Exception):
    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
        self.code = code
        self.message = message
        self.details = deepcopy_json(details) if details is not None else None
        super().__init__(message)
