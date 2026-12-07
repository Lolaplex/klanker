"""Kernel job operation registry and agents-harness execution bridge.

The kernel owns operation identity, status, cancellation registration, and
stream terminals.  agents-harness remains the owner of cataloged subprocess
execution; the bridge uses its public ``list_modules``/``execute_job`` API and
never constructs a hidden shell command path of its own.
"""
from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from .errors import VerbError
from .events import deepcopy_json

JobHandler = Callable[[dict[str, Any], dict[str, Any], threading.Event], Any]
CancelHandler = Callable[[dict[str, Any]], bool]


def _prepared_harness_module(module: dict[str, Any]) -> dict[str, Any]:
    try:
        from runner.helpjson import with_discovered_commands
    except Exception:
        return deepcopy_json(module)
    try:
        return with_discovered_commands(deepcopy_json(module))
    except Exception:
        return deepcopy_json(module)


def _harness_projection_available(module: dict[str, Any]) -> bool:
    """Whether the public harness schema exposes a faithful argv projection.

    Legacy hand-written LLM argument mappers inside the turn loop are not a
    public job-execution contract.  ABI can execute modules with declared
    command schemas, an explicit argv parameter, or a genuinely parameterless
    verb; everything else is catalogued as missing rather than being guessed
    into a shell command.
    """
    prepared = _prepared_harness_module(module)
    if isinstance(prepared.get("commands"), dict) and prepared.get("commands"):
        return True
    schema = module.get("parameters") if isinstance(module.get("parameters"), dict) else {}
    properties = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
    if not properties and not schema.get("required"):
        return True
    argv_schema = properties.get("argv") if isinstance(properties.get("argv"), dict) else None
    return bool(argv_schema and argv_schema.get("type") == "array")


def _harness_argv(module: dict[str, Any], params: dict[str, Any]) -> list[str]:
    prepared = _prepared_harness_module(module)
    try:
        from runner.helpjson import declared_argv
    except Exception as exc:
        raise VerbError(
            "missing_capability",
            "agents-harness declared-argv projection is not importable",
            {"surface": "jobs.call", "error": f"{type(exc).__name__}: {exc}"},
        ) from exc
    argv = declared_argv(prepared, deepcopy_json(params))
    if argv is not None:
        return [str(part) for part in argv]
    raw_argv = params.get("argv")
    if isinstance(raw_argv, list) and all(isinstance(part, (str, int, float)) for part in raw_argv):
        return [str(part) for part in raw_argv]
    if not params:
        return []
    raise VerbError(
        "missing_capability",
        "job module has no public schema-declared argv projection for these params",
        {"surface": "jobs.call.argv-projection", "verb": str(module.get("name") or "")},
    )


class JobRegistry:
    def __init__(self, hub, error_shape, register_operation_cancel=None, unregister_operation_cancel=None):
        self.hub = hub
        self.error_shape = error_shape
        self._register_operation_cancel = register_operation_cancel
        self._unregister_operation_cancel = unregister_operation_cancel
        self._lock = threading.RLock()
        self._providers: dict[str, dict[str, Any]] = {}
        self._jobs: dict[str, dict[str, Any]] = {}
        self._cancel_handlers: dict[str, CancelHandler] = {}
        self._threads: list[threading.Thread] = []

    # --------------------------------------------------------------
    # provider catalog

    def register_provider(
        self,
        verb: str,
        *,
        schema: dict[str, Any],
        description: str,
        origin: str,
        handler: JobHandler,
        availability: str = "ok",
        cancel_handler: CancelHandler | None = None,
    ) -> None:
        if not verb or "." not in verb:
            raise ValueError("job verb must be a namespaced verb string")
        if not isinstance(schema, dict):
            raise ValueError("job schema must be an object")
        with self._lock:
            self._providers[verb] = {
                "verb": verb,
                "schema": deepcopy_json(schema),
                "description": description,
                "origin": origin,
                "availability": availability,
                "handler": handler,
                "cancel_handler": cancel_handler,
            }

    def unregister_provider(self, verb: str) -> None:
        with self._lock:
            self._providers.pop(verb, None)

    def _load_harness_catalog(self, workspace) -> dict[str, dict[str, Any]]:
        try:
            from runner.modules import list_modules
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "agents-harness job catalog is not importable",
                {"surface": "jobs.catalog", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        try:
            modules = list_modules(workspace=workspace)
        except Exception as exc:
            raise VerbError(
                "provider_unavailable",
                "agents-harness job catalog probe failed",
                {"surface": "jobs.catalog", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        out: dict[str, dict[str, Any]] = {}
        for mod in modules:
            verb = str(mod.get("name") or "")
            if not verb:
                continue
            source_file = str(mod.get("_source_file") or "")
            try:
                workspace_root = Path(workspace.dir).resolve(strict=False)
                source_path = Path(source_file).resolve(strict=False) if source_file else None
                in_workspace = source_path is not None and workspace_root in source_path.parents
            except (OSError, RuntimeError, ValueError):
                in_workspace = False
            out[verb] = {
                "verb": verb,
                "schema": deepcopy_json(mod.get("parameters") if isinstance(mod.get("parameters"), dict) else {"type": "object"}),
                "description": str(mod.get("description") or mod.get("rests_on") or ""),
                # abi/v1's catalog origin enum is core/plugin/workspace.  A
                # harness module is core when bundled/machine-owned and
                # workspace when overlayed inside the workspace itself.
                "origin": "workspace" if in_workspace else "core",
                "availability": "ok" if _harness_projection_available(mod) else "missing",
                "module": deepcopy_json(mod),
            }
        return out

    def catalog(self, workspace) -> dict[str, Any]:
        rows: list[dict[str, Any]] = []
        with self._lock:
            local = deepcopy_json(self._providers)
        for row in list(local.values()) + list(self._load_harness_catalog(workspace).values()):
            rows.append(
                {
                    "verb": row["verb"],
                    "schema": deepcopy_json(row["schema"]),
                    "availability": row["availability"],
                    "origin": row["origin"],
                    "description": row["description"],
                }
            )
        rows.sort(key=lambda row: row["verb"])
        return {"jobs": rows}

    def _provider_for(self, workspace, verb: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._providers.get(verb)
            if row is not None:
                return deepcopy_json({k: v for k, v in row.items() if k not in {"handler", "cancel_handler"}}) | {
                    "handler": row["handler"],
                    "cancel_handler": row.get("cancel_handler"),
                }
        row = self._load_harness_catalog(workspace).get(verb)
        if row is None:
            return None

        def harness_handler(job: dict[str, Any], params: dict[str, Any], cancel_event: threading.Event) -> Any:
            del cancel_event  # agents-harness's synchronous subprocess executor has no public cancel handle yet.
            module = deepcopy_json(row.get("module") or {})
            try:
                from runner.executor import execute_job
            except Exception as exc:
                raise VerbError(
                    "missing_capability",
                    "agents-harness job executor is not importable",
                    {"surface": "jobs.call", "error": f"{type(exc).__name__}: {exc}"},
                ) from exc
            extra_argv = _harness_argv(module, params)
            record = execute_job(
                module,
                log_path=None,
                extra_argv=extra_argv or None,
                workspace=workspace,
            )
            if not isinstance(record, dict):
                raise VerbError("internal", "agents-harness executor returned a non-object result")
            result = deepcopy_json(record)
            # The executor returns full stdout/stderr to its direct caller in
            # addition to bounded tails.  ABI job state must stay bounded, so
            # only the tails are retained here; the executor's trace/log path
            # remains the full-fidelity record when tracing is enabled.
            result.pop("stdout", None)
            result.pop("stderr", None)
            result["argv_projection"] = extra_argv
            if str(record.get("status") or "").upper() != "SUCCESS":
                raise JobExecutionFailed(result)
            return result

        return {**row, "handler": harness_handler, "cancel_handler": None}

    # --------------------------------------------------------------
    # operation lifecycle

    @staticmethod
    def _validate_schema_params(schema: dict[str, Any], verb: str, params: dict[str, Any]) -> None:
        """Small structural object-schema check for catalogued job params.

        The conformance oracle performs exhaustive jsonschema validation.  The
        kernel keeps this hand-written subset at the trust boundary: required
        keys, declared primitive types, and additionalProperties=false.  More
        advanced schema constructs remain owned by the harness/tool manifest
        layer rather than being reimplemented here.
        """
        if schema.get("type") != "object":
            return
        required = schema.get("required") if isinstance(schema.get("required"), list) else []
        missing = [str(key) for key in required if key not in params]
        if missing:
            raise VerbError("invalid_request", f"job params missing required key(s): {', '.join(missing)}", {"verb": verb})
        properties = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
        if schema.get("additionalProperties") is False:
            extra = sorted(set(params) - set(properties))
            if extra:
                raise VerbError("invalid_request", f"job params have unknown key(s): {', '.join(extra)}", {"verb": verb})
        type_checks = {
            "string": str,
            "object": dict,
            "array": list,
            "boolean": bool,
            "integer": int,
            "number": (int, float),
        }
        for key, prop_schema in properties.items():
            if key not in params or not isinstance(prop_schema, dict):
                continue
            expected = prop_schema.get("type")
            py_type = type_checks.get(expected) if isinstance(expected, str) else None
            if py_type is None:
                continue
            value = params[key]
            if expected in {"integer", "number"} and isinstance(value, bool):
                raise VerbError("invalid_request", f"job param {key!r} must be {expected}", {"verb": verb})
            if not isinstance(value, py_type):
                raise VerbError("invalid_request", f"job param {key!r} must be {expected}", {"verb": verb})

    def call(self, workspace, verb: str, params: dict[str, Any]) -> dict[str, Any]:
        provider = self._provider_for(workspace, verb)
        if provider is None:
            raise VerbError("missing_capability", f"job verb is not catalogued: {verb}", {"verb": verb})
        self._validate_schema_params(provider.get("schema") if isinstance(provider.get("schema"), dict) else {}, verb, params)
        if provider.get("availability") != "ok":
            raise VerbError(
                "provider_unavailable",
                "job provider is not currently available",
                {"verb": verb, "availability": provider.get("availability")},
            )
        job_id = f"job-{uuid.uuid4().hex[:12]}"
        operation_id = f"op-job-{uuid.uuid4().hex[:12]}"
        cancel_event = threading.Event()
        job = {
            "job_id": job_id,
            "operation_id": operation_id,
            "verb": verb,
            "params": deepcopy_json(params),
            "status": "running",
            "log_tail": [f"started {verb}"],
            "workspace_id": workspace.id,
            "created_at": time.time(),
            "cancel_event": cancel_event,
        }
        with self._lock:
            self._jobs[job_id] = job
            cancel_handler = provider.get("cancel_handler")
            if cancel_handler is not None:
                self._cancel_handlers[job_id] = lambda cancel_handler=cancel_handler, job=job: bool(cancel_handler(job))
                if self._register_operation_cancel is not None:
                    self._register_operation_cancel(
                        operation_id,
                        lambda job_id=job_id: bool(self.cancel(job_id).get("cancelled")),
                    )
        def run() -> None:
            try:
                result = provider["handler"](job, deepcopy_json(params), cancel_event)
            except JobExecutionFailed as exc:
                self._finish(job_id, status="failed", error_message="job execution failed", result=exc.result)
            except VerbError as exc:
                self._finish(job_id, status="failed", error_code=exc.code, error_message=exc.message, details=exc.details)
            except Exception as exc:  # defensive boundary: worker failure must still terminal-publish
                self._finish(job_id, status="failed", error_code="internal", error_message=f"job worker failed: {type(exc).__name__}: {exc}")
            else:
                self._finish(job_id, status="settled", result=result)

        thread = threading.Thread(target=run, name=f"abi-job-{job_id}", daemon=True)
        with self._lock:
            self._threads.append(thread)
        thread.start()
        return {"job_id": job_id, "operation_id": operation_id}

    def _public_job(self, job: dict[str, Any]) -> dict[str, Any]:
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

    def get(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise VerbError("not_found", "job not found", {"job_id": job_id})
            return self._public_job(job)


    def peek(self, job_id: str) -> dict[str, Any] | None:
        """Internal workspace ownership check for dispatcher authorization."""
        with self._lock:
            job = self._jobs.get(job_id)
            return deepcopy_json({key: value for key, value in job.items() if key != "cancel_event"}) if isinstance(job, dict) else None

    def cancel(self, job_id: str) -> dict[str, Any]:
        # Cancellation and worker settlement must linearize on the same lock.
        # In particular the terminal transition is committed before the worker
        # is signalled; otherwise a cooperative worker can settle in the gap and
        # cancel() would publish a second contradictory terminal for one
        # operation.  Cancel handlers are therefore synchronous signal hooks,
        # not wait-for-exit hooks.
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise VerbError("not_found", "job not found", {"job_id": job_id})
            if job["status"] not in {"queued", "running"}:
                raise VerbError("conflict", "job is already terminal", {"job_id": job_id, "status": job["status"]})
            cancel_handler = self._cancel_handlers.get(job_id)
            if cancel_handler is None:
                raise VerbError(
                    "missing_capability",
                    "this job provider does not expose a cancellation handle",
                    {"job_id": job_id, "verb": job["verb"], "surface": "jobs.cancel.provider"},
                )
            try:
                handled = bool(cancel_handler())
            except Exception as exc:
                raise VerbError(
                    "provider_unavailable",
                    "job provider cancellation signal failed",
                    {"job_id": job_id, "verb": job["verb"], "error": f"{type(exc).__name__}: {exc}"},
                ) from exc
            if not handled:
                raise VerbError(
                    "provider_unavailable",
                    "job provider rejected the cancellation signal",
                    {"job_id": job_id, "verb": job["verb"], "surface": "jobs.cancel.provider"},
                )
            job["cancel_event"].set()
            job["status"] = "cancelled"
            job["error"] = self.error_shape("cancelled", "job was explicitly cancelled")
            job["log_tail"].append("cancelled")
            self._cancel_handlers.pop(job_id, None)
        if self._unregister_operation_cancel is not None:
            self._unregister_operation_cancel(job["operation_id"])
        self.hub.publish_terminal("jobs", "job_end", job["operation_id"], error=job["error"])
        return {"cancelled": True, "job_id": job_id, "operation_id": job["operation_id"]}

    # The reference stream contract publishes job settlement terminals but no
    # job lifecycle deltas yet.  Job snapshots therefore stay out of the stream
    # baseline rather than drifting from it through unsequenced mutation.

    def _finish(
        self,
        job_id: str,
        *,
        status: str,
        result: Any = None,
        error_code: str = "internal",
        error_message: str = "job failed",
        details: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job["status"] not in {"queued", "running"}:
                return
            job["status"] = status
            job["log_tail"].append("settled" if status == "settled" else status)
            terminal_error = None
            terminal_result = None
            if status == "settled":
                job["result"] = deepcopy_json(result)
                terminal_result = {"job_id": job_id}
                if isinstance(result, dict):
                    terminal_result.update(deepcopy_json(result))
                else:
                    terminal_result["result"] = deepcopy_json(result)
            else:
                job["error"] = self.error_shape(error_code, error_message, details)
                terminal_error = deepcopy_json(job["error"])
                if result is not None:
                    job["result"] = deepcopy_json(result)
            self._cancel_handlers.pop(job_id, None)
        if self._unregister_operation_cancel is not None:
            self._unregister_operation_cancel(job["operation_id"])
        self.hub.publish_terminal("jobs", "job_end", job["operation_id"], result=terminal_result, error=terminal_error)

    def close(self) -> None:
        with self._lock:
            threads = list(self._threads)
        for thread in threads:
            thread.join(timeout=0.2)


class JobExecutionFailed(Exception):
    def __init__(self, result: dict[str, Any]):
        super().__init__("job execution failed")
        self.result = deepcopy_json(result)
