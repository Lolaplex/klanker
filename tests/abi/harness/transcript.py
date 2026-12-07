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
        else:
            raise _fail(step, f"unknown transcript step {kind!r}")

    def _step_send(self, step: dict[str, Any]) -> None:
        if "envelope" not in step or not isinstance(step["envelope"], dict):
            raise _fail(step, "send requires an object field 'envelope'")
        envelope = copy.deepcopy(step["envelope"])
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

    def _step_expect_response(self, step: dict[str, Any]) -> None:
        if self.last_response is None:
            raise _fail(step, "expect_response has no preceding send")
        match = step.get("match")
        if not isinstance(match, dict):
            raise _fail(step, "expect_response requires object field 'match'")
        try:
            assert_match(match, self.last_response)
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
                assert_match(extra, self.last_response)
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
        cursor = step.get("cursor")
        if cursor is not None and not isinstance(cursor, str):
            raise _fail(step, "subscribe cursor must be a string or null")
        operation_id = step.get("operation_id")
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
            assert_match(match, event)
        except MatchError as exc:
            raise _fail(step, str(exc)) from exc

    def _step_close(self, step: dict[str, Any]) -> None:
        name = step.get("as")
        sub = self.subscriptions.pop(name, None)
        if sub is None:
            raise _fail(step, f"unknown or already closed subscription {name!r}")
        sub.close()
