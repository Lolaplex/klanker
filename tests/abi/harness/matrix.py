"""Transcript × backend matrix runner and receipt writer."""
from __future__ import annotations

import json
import platform
import subprocess
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .backend_http import HttpReferenceBackend
from .backend_inproc import InprocReferenceBackend
from .backend_inproc_real import InprocRealBackend
from .transcript import TranscriptFailure, TranscriptFormatError, load_transcript, TranscriptRunner
from .validator import AbiSchemaValidator, jsonschema_version

CELL_OUTCOMES = {"pass", "fail", "missing", "forbidden", "unsupported"}
BACKEND_FACTORIES: dict[str, Callable[[], Any]] = {
    "inproc-fake": InprocReferenceBackend,
    "http-fake": HttpReferenceBackend,
    "inproc-real": InprocRealBackend,
}


def repo_root_from_here() -> Path:
    return Path(__file__).resolve().parents[3]


def transcripts_dir(repo_root: Path) -> Path:
    return repo_root / "tests" / "abi" / "transcripts"


def receipts_dir(repo_root: Path) -> Path:
    return repo_root / "tests" / "abi" / "receipts"


def _git_commit(repo_root: Path) -> tuple[str, str | None]:
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=repo_root,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            check=False,
        )
    except Exception as exc:
        return "unknown", f"{type(exc).__name__}: {exc}"
    if proc.returncode != 0:
        return "unknown", proc.stderr.strip()
    return proc.stdout.strip(), None


def _git_dirty(repo_root: Path) -> bool | None:
    try:
        proc = subprocess.run(
            ["git", "status", "--short"],
            cwd=repo_root,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            check=False,
        )
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    return bool(proc.stdout.strip())


def declared_cell_expectation(meta: dict[str, Any], backend_name: str) -> tuple[str, str] | None:
    """Return explicit frontmatter expectation for a backend, if any.

    Supported fixture frontmatter forms are intentionally explicit and local:

    ``{"step":"meta","expect":{"http-fake":"missing"},"expect_reason":{"http-fake":"why"}}``

    or

    ``{"step":"meta","expect":{"http-fake":{"outcome":"missing","reason":"why"}}}``
    """

    expect = meta.get("expect")
    if not isinstance(expect, dict) or backend_name not in expect:
        return None
    raw = expect[backend_name]
    if isinstance(raw, str):
        reasons = meta.get("expect_reason", {})
        reason = reasons.get(backend_name) if isinstance(reasons, dict) else None
        return raw, reason or "declared by transcript frontmatter"
    if isinstance(raw, dict):
        outcome = raw.get("outcome") or raw.get("expect")
        reason = raw.get("reason") or "declared by transcript frontmatter"
        if isinstance(outcome, str):
            return outcome, str(reason)
    return None


def _cell_pass(duration_ms: float, run) -> dict[str, Any]:
    return {
        "outcome": "pass",
        "duration_ms": duration_ms,
        "steps_executed": run.steps_executed,
        "events_observed": run.events_observed,
        "sends": run.sends,
    }


def _cell_explicit(outcome: str, reason: str) -> dict[str, Any]:
    return {"outcome": outcome, "duration_ms": 0.0, "reason": reason, "explicit": True}


def run_cell(transcript, backend_name: str, validator: AbiSchemaValidator) -> dict[str, Any]:
    declared = declared_cell_expectation(transcript.meta, backend_name)
    if declared is not None:
        outcome, reason = declared
        if outcome not in CELL_OUTCOMES - {"pass", "fail"}:
            return {
                "outcome": "fail",
                "duration_ms": 0.0,
                "error": f"transcript frontmatter declares unsupported expectation {outcome!r} for {backend_name}",
            }
        return _cell_explicit(outcome, reason)

    backend = BACKEND_FACTORIES[backend_name]()
    started = time.perf_counter()
    try:
        unimplemented = backend.unimplemented_verbs() if hasattr(backend, "unimplemented_verbs") else {}
        verbs = {
            step.get("envelope", {}).get("verb")
            for step in transcript.steps
            if step.get("step") == "send" and isinstance(step.get("envelope"), dict)
        }
        missing = sorted(verb for verb in verbs if isinstance(verb, str) and verb in unimplemented)
        if missing:
            verb = missing[0]
            return _cell_explicit("missing", f"backend declares {verb} unimplemented: {unimplemented[verb]}")
        runner = TranscriptRunner(backend, validator)
        run = runner.run(transcript)
        duration_ms = (time.perf_counter() - started) * 1000.0
        return _cell_pass(duration_ms, run)
    except (TranscriptFailure, TranscriptFormatError, AssertionError) as exc:
        duration_ms = (time.perf_counter() - started) * 1000.0
        return {"outcome": "fail", "duration_ms": duration_ms, "error": str(exc)}
    except Exception as exc:
        duration_ms = (time.perf_counter() - started) * 1000.0
        return {
            "outcome": "fail",
            "duration_ms": duration_ms,
            "error": f"unexpected harness/backend {type(exc).__name__}: {exc}",
            "traceback": traceback.format_exc(limit=8),
        }
    finally:
        try:
            backend.close()
        except Exception:
            pass


def run_matrix(repo_root: Path | None = None, write_receipts: bool = True) -> dict[str, Any]:
    repo_root = Path(repo_root) if repo_root is not None else repo_root_from_here()
    validator = AbiSchemaValidator(repo_root)
    tdir = transcripts_dir(repo_root)
    paths = sorted(tdir.glob("*.jsonl"))
    if not paths:
        raise RuntimeError(f"no ABI transcripts found in {tdir}")

    matrix: dict[str, dict[str, Any]] = {}
    parse_errors: dict[str, str] = {}
    transcripts = {}
    for path in paths:
        try:
            transcripts[path.name] = load_transcript(path)
        except TranscriptFormatError as exc:
            parse_errors[path.name] = str(exc)

    for name in sorted({p.name for p in paths}):
        matrix[name] = {}
        for backend_name in BACKEND_FACTORIES:
            if name in parse_errors:
                matrix[name][backend_name] = {
                    "outcome": "fail",
                    "duration_ms": 0.0,
                    "error": "transcript parse failure: " + parse_errors[name],
                }
            else:
                matrix[name][backend_name] = run_cell(transcripts[name], backend_name, validator)

    summary: dict[str, dict[str, int]] = {}
    for backend_name in BACKEND_FACTORIES:
        counts = {outcome: 0 for outcome in sorted(CELL_OUTCOMES)}
        for row in matrix.values():
            outcome = row[backend_name]["outcome"]
            counts[outcome] = counts.get(outcome, 0) + 1
        summary[backend_name] = counts

    commit, commit_error = _git_commit(repo_root)
    generated = datetime.now(timezone.utc)
    receipt: dict[str, Any] = {
        "schema": "abi-v1-conformance-receipt/1",
        "generated_at": generated.isoformat().replace("+00:00", "Z"),
        "git_commit": commit,
        "git_dirty": _git_dirty(repo_root),
        "platform": platform.platform(),
        "python_version": sys.version,
        "python_executable": sys.executable,
        "jsonschema_version": jsonschema_version(),
        "transcripts": len(matrix),
        "backends": list(BACKEND_FACTORIES),
        "matrix": matrix,
        "summary": summary,
    }
    if commit_error:
        receipt["git_commit_error"] = commit_error

    if write_receipts:
        outdir = receipts_dir(repo_root)
        outdir.mkdir(parents=True, exist_ok=True)
        stamp = generated.strftime("%Y%m%dT%H%M%S.%fZ")
        timestamped = outdir / f"{stamp}.json"
        payload = json.dumps(receipt, indent=2, sort_keys=True) + "\n"
        timestamped.write_text(payload, encoding="utf-8")
        (outdir / "latest.json").write_text(payload, encoding="utf-8")
        receipt["receipt_path"] = str(timestamped)

    return receipt


def failure_lines(receipt: dict[str, Any]) -> list[str]:
    lines = []
    for transcript, row in receipt.get("matrix", {}).items():
        for backend, cell in row.items():
            if cell.get("outcome") == "fail":
                lines.append(f"{transcript} × {backend}: {cell.get('error', '<no error detail>')}")
    return lines
