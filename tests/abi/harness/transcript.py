"""JSONL operation-transcript parser and step runner."""
from __future__ import annotations

import copy
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .matcher import MatchError, assert_match
from .validator import AbiSchemaValidator, SchemaOracleError


class TranscriptFormatError(RuntimeError):
    pass


class TranscriptFailure(AssertionError):
    pass


@dataclass
class Transcript:
    path: Path
    steps: list[dict[str, Any]]
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class TranscriptRun:
    steps_executed: int
    events_observed: int
    sends: int


def load_transcript(path: Path) -> Transcript:
    steps: list[dict[str, Any]] = []
    meta: dict[str, Any] = {}
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise TranscriptFormatError(f"cannot read transcript {path}: {exc}") from exc
    for line_no, line in enumerate(lines, start=1):
        if not line.strip():
            raise TranscriptFormatError(f"{path}:{line_no}: blank lines are invalid JSONL steps")
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise TranscriptFormatError(f"{path}:{line_no}: invalid JSON: {exc}") from exc
        if not isinstance(obj, dict):
            raise TranscriptFormatError(f"{path}:{line_no}: transcript line must be a JSON object")
        step = obj.get("step")
        if not isinstance(step, str):
            raise TranscriptFormatError(f"{path}:{line_no}: transcript object requires string field 'step'")
        obj["_line"] = line_no
        steps.append(obj)
        if step == "meta":
            meta.update(obj)
    return Transcript(path=Path(path), steps=steps, meta=meta)


def _fail(step: dict[str, Any], message: str) -> TranscriptFailure:
    return TranscriptFailure(f"line {step.get('_line', '?')} step {step.get('step')!r}: {message}")


class TranscriptRunner:
    """Execute one transcript against one freshly constructed backend."""

    EVENT_SCHEMAS = {
        "baseline": "stream.schema.json#/$defs/baseline_event",
        "delta": "stream.schema.json#/$defs/delta_event",
        "terminal": "stream.schema.json#/$defs/terminal_event",
        "error": "stream.schema.json#/$defs/error_event",
    }

    def __init__(self, backend, validator: AbiSchemaValidator):
        self.backend = backend
        self.validator = validator
        self.last_response: dict[str, Any] | None = None
        self.subscriptions: dict[str, Any] = {}
        self.variables: dict[str, Any] = {}
        self.events_observed = 0
        self.sends = 0

    def run(self, transcript: Transcript) -> TranscriptRun:
        executed = 0
        try:
            for step in transcript.steps:
                kind = step["step"]
                if kind in {"comment", "meta"}:
                    executed += 1
                    continue
                try:
                    self._execute_step(step)
                except (TranscriptFailure, MatchError, SchemaOracleError):
                    raise
                except Exception as exc:
                    raise _fail(step, f"unexpected {type(exc).__name__}: {exc}") from exc
                executed += 1
            return TranscriptRun(steps_executed=executed, events_observed=self.events_observed, sends=self.sends)
        finally:
            for sub in list(self.subscriptions.values()):
                try:
                    sub.close()
                except Exception:
                    pass
            self.subscriptions.clear()

    def _execute_step(self, step: dict[str, Any]) -> None:
        kind = step["step"]
        if kind == "send":
            self._step_send(step)
        elif kind == "expect_response":
            self._step_expect_response(step)
        elif kind == "expect_error":
            self._step_expect_error(step)
        elif kind == "expect_schema":
            self._step_expect_schema(step)
        elif kind == "subscribe":
            self._step_subscribe(step)
        elif kind == "expect_event":
            self._step_expect_event(step)
        elif kind == "close":
            self._step_close(step)
        elif kind == "host_rpc_register":
            self._step_host_rpc_register(step)
        elif kind == "host_rpc_disconnect":
            self._step_host_rpc_disconnect(step)
        else:
            raise _fail(step, f"unknown transcript step {kind!r}")

    def _substitute(self, value: Any, step: dict[str, Any]) -> Any:
        """Resolve exact ``$name`` variable references recursively.

        References are intentionally whole-string only.  That keeps the syntax
        unambiguous inside ordinary text and makes a missing binding a fixture
        error rather than a partially interpolated string.
        """
        if isinstance(value, str) and value.startswith("$") and len(value) > 1:
            name = value[1:]
            if name not in self.variables:
                raise _fail(step, f"unbound transcript variable ${name}")
            return copy.deepcopy(self.variables[name])
        if isinstance(value, dict):
            out = {}
            for key, item in value.items():
                resolved_key = self._substitute(key, step) if isinstance(key, str) else key
                if not isinstance(resolved_key, str):
                    raise _fail(step, f"transcript variable in object key did not resolve to a string: {key!r}")
                out[resolved_key] = self._substitute(item, step)
            return out
        if isinstance(value, list):
            return [self._substitute(item, step) for item in value]
        return value

    @staticmethod
    def _resolve_capture_path(obj: Any, path: str) -> Any:
        current = obj
        for part in path.split("."):
            if isinstance(current, dict):
                if part not in current:
                    raise KeyError(path)
                current = current[part]
            elif isinstance(current, list) and part.isdigit():
                index = int(part)
                if index >= len(current):
                    raise KeyError(path)
                current = current[index]
            else:
                raise KeyError(path)
        return current

    def _capture_bindings(self, step: dict[str, Any], source: Any) -> None:
        capture = step.get("capture")
        if capture is None:
            return
        if not isinstance(capture, dict) or not capture:
            raise _fail(step, "capture must be a non-empty object mapping names to response/event paths")
        for name, path in capture.items():
            if not isinstance(name, str) or not name.isidentifier():
                raise _fail(step, f"capture variable name is invalid: {name!r}")
            if not isinstance(path, str) or not path:
                raise _fail(step, f"capture path for {name!r} must be a non-empty string")
            try:
                self.variables[name] = copy.deepcopy(self._resolve_capture_path(source, path))
            except KeyError:
                raise _fail(step, f"capture path {path!r} for {name!r} is absent") from None

    def _step_send(self, step: dict[str, Any]) -> None:
        if "envelope" not in step or not isinstance(step["envelope"], dict):
            raise _fail(step, "send requires an object field 'envelope'")
        envelope = self._substitute(copy.deepcopy(step["envelope"]), step)
        auth = step.get("auth", "test-token")
        if auth == "none":
            auth = None
        response = self.backend.invoke(envelope, auth=auth)
        if not isinstance(response, dict):
            raise _fail(step, f"backend returned non-object response: {type(response).__name__}")
        self.last_response = response
        self.sends += 1
        try:
            self.validator.validate("envelope.schema.json#/$defs/response", response)
        except SchemaOracleError as exc:
            raise _fail(step, f"backend response violates response envelope schema:\n{exc}") from exc
        # Rev 1.1 encodes the success/error invariant in the schema itself
        # (if/then on `ok`); the explicit checks below stay as defense in
        # depth — an oracle that only trusts its own schema file is not an
        # oracle.
        if response.get("ok") is True and "result" not in response:
            raise _fail(step, "successful response envelope lacks result")
        if response.get("ok") is False:
            if "error" not in response:
                raise _fail(step, "failed response envelope lacks error")
            if "result" in response:
                raise _fail(step, "failed response envelope must not also carry result")
        self._capture_bindings(step, response)

    def _step_expect_response(self, step: dict[str, Any]) -> None:
        if self.last_response is None:
            raise _fail(step, "expect_response has no preceding send")
        match = step.get("match")
        if not isinstance(match, dict):
            raise _fail(step, "expect_response requires object field 'match'")
        try:
            assert_match(self._substitute(match, step), self.last_response)
        except MatchError as exc:
            raise _fail(step, str(exc)) from exc

    def _step_expect_error(self, step: dict[str, Any]) -> None:
        if self.last_response is None:
            raise _fail(step, "expect_error has no preceding send")
        code = step.get("code")
        if not isinstance(code, str):
            raise _fail(step, "expect_error requires string field 'code'")
        expected: dict[str, Any] = {"ok": False, "error": {"code": code, "message": "<any>", "retryable": "<any>"}}
        if isinstance(step.get("match"), dict):
            # Deep-merge only at the error.details level would hide mistakes;
            # instead the optional match is an additional independent oracle.
            extra = step["match"]
        else:
            extra = None
        try:
            assert_match(expected, self.last_response)
            if extra is not None:
                assert_match(self._substitute(extra, step), self.last_response)
        except MatchError as exc:
            raise _fail(step, str(exc)) from exc

    def _step_expect_schema(self, step: dict[str, Any]) -> None:
        schema = step.get("schema")
        target_name = step.get("target")
        if not isinstance(schema, str) or target_name not in {"last_response", "last_result"}:
            raise _fail(step, "expect_schema requires schema and target=last_response|last_result")
        if self.last_response is None:
            raise _fail(step, "expect_schema has no preceding send")
        if target_name == "last_response":
            target = self.last_response
        else:
            if "result" not in self.last_response:
                raise _fail(step, "target last_result is absent because the last response has no result")
            target = self.last_response["result"]
        try:
            self.validator.validate(schema, target)
        except SchemaOracleError as exc:
            raise _fail(step, str(exc)) from exc

    def _step_subscribe(self, step: dict[str, Any]) -> None:
        name = step.get("as")
        topics = step.get("topics")
        if not isinstance(name, str) or not name:
            raise _fail(step, "subscribe requires non-empty string field 'as'")
        if name in self.subscriptions:
            raise _fail(step, f"subscription {name!r} already exists")
        if not isinstance(topics, list) or not topics or not all(isinstance(t, str) for t in topics):
            raise _fail(step, "subscribe requires non-empty string-array field 'topics'")
        cursor = self._substitute(step.get("cursor"), step)
        if cursor is not None and not isinstance(cursor, str):
            raise _fail(step, "subscribe cursor must be a string or null")
        operation_id = self._substitute(step.get("operation_id"), step)
        if operation_id is not None and not isinstance(operation_id, str):
            raise _fail(step, "subscribe operation_id must be a string when present")
        fault = step.get("fault")
        if fault is not None and fault != "gap":
            raise _fail(step, "only the reference fault injection value 'gap' is supported")
        sub = self.backend.subscribe(topics, cursor=cursor, operation_id=operation_id, fault=fault)
        self.subscriptions[name] = sub

    def _step_expect_event(self, step: dict[str, Any]) -> None:
        name = step.get("as")
        expected_kind = step.get("event")
        if name not in self.subscriptions:
            raise _fail(step, f"unknown or closed subscription {name!r}")
        if expected_kind not in self.EVENT_SCHEMAS:
            raise _fail(step, "expect_event event must be baseline|delta|terminal|error")
        timeout = step.get("timeout_ms", 3000)
        if not isinstance(timeout, int) or timeout < 1:
            raise _fail(step, "expect_event timeout_ms must be a positive integer")
        try:
            event = self.subscriptions[name].next_event(timeout_ms=timeout)
        except Exception as exc:
            raise _fail(step, f"while waiting for {expected_kind}: {type(exc).__name__}: {exc}") from exc
        self.events_observed += 1
        actual_kind = event.get("event")
        if actual_kind != expected_kind:
            raise _fail(step, f"stream event kind mismatch: expected {expected_kind!r}, got {actual_kind!r}; event={json.dumps(event, sort_keys=True)}")
        try:
            self.validator.validate(self.EVENT_SCHEMAS[expected_kind], event)
        except SchemaOracleError as exc:
            raise _fail(step, f"stream event violates schema:\n{exc}") from exc
        match = step.get("match", {})
        if not isinstance(match, dict):
            raise _fail(step, "expect_event match must be an object when present")
        try:
            assert_match(self._substitute(match, step), event)
        except MatchError as exc:
            raise _fail(step, str(exc)) from exc
        self._capture_bindings(step, event)

    def _step_close(self, step: dict[str, Any]) -> None:
        name = step.get("as")
        sub = self.subscriptions.pop(name, None)
        if sub is None:
            raise _fail(step, f"unknown or already closed subscription {name!r}")
        sub.close()

    def _step_host_rpc_register(self, step: dict[str, Any]) -> None:
        """Register a reverse-RPC device's host.* providers on the backend.

        Backends implement this as a legitimate fixture control: the real
        kernel drives the actual attach + rpc-register frame path; the
        reference oracle mutates its provider table to the same observable
        capability-graph state (the wire transport itself is kernel-side).
        """
        device_id = self._substitute(step.get("device_id"), step)
        capabilities = self._substitute(step.get("capabilities"), step)
        if not isinstance(device_id, str) or not device_id:
            raise _fail(step, "host_rpc_register requires non-empty string 'device_id'")
        if not isinstance(capabilities, list) or not all(
            isinstance(item, dict) and isinstance(item.get("capability_id"), str) for item in capabilities
        ):
            raise _fail(step, "host_rpc_register requires a 'capabilities' array of {capability_id} objects")
        register = getattr(self.backend, "host_rpc_register", None)
        if register is None:
            raise _fail(step, "backend does not implement host_rpc_register")
        register(device_id, capabilities)

    def _step_host_rpc_disconnect(self, step: dict[str, Any]) -> None:
        device_id = self._substitute(step.get("device_id"), step)
        if not isinstance(device_id, str) or not device_id:
            raise _fail(step, "host_rpc_disconnect requires non-empty string 'device_id'")
        disconnect = getattr(self.backend, "host_rpc_disconnect", None)
        if disconnect is None:
            raise _fail(step, "backend does not implement host_rpc_disconnect")
        disconnect(device_id)
