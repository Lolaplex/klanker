"""Unified visible Job wiring over agents-relay's durable RunSupervisor.

Klanker execution surfaces (delegations, detached background turns and
routine triggers) all project into the same per-workspace run-manifest lane
that ``GET /v1/workspaces/<ws>/jobs`` reads.  The supervisor owns the durable
manifest and canonical ``job.*`` SSE lifecycle events; these helpers keep the
call sites small while preserving the existing execution semantics.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

log = logging.getLogger("klanker.jobs")

TERMINAL_JOB_STATUSES = {"done", "failed", "canceled", "orphaned"}


def supervisor_for(ws):
    """RunSupervisor rooted at the exact lane the relay jobs API reads."""
    from agents_relay.run_supervisor import RunSupervisor

    root = Path(getattr(ws, "relay_state", "") or (Path(ws.dir) / "relay")) / "runs"
    return RunSupervisor(root)


def job_title(text: str, fallback: str = "job") -> str:
    """Compact one-line job title from a prompt/brief."""
    first = " ".join(str(text or "").strip().splitlines()[0].split()) if str(text or "").strip() else ""
    if not first:
        first = fallback
    return (first[:95] + "…") if len(first) > 96 else first


def register_job(
    ws,
    job_id: str,
    *,
    mission_id: str = "",
    specialist_id: str = "",
    title: str = "",
    trigger_id: str = "",
    persona: str = "",
    session_id: str = "",
    mode: str = "background",
    status: str = "running",
    pid: int = 0,
) -> dict[str, Any] | None:
    """Register one durable job manifest; returns the row or None after a loud log."""
    try:
        return supervisor_for(ws).register(
            str(job_id),
            pid=int(pid or 0),
            ws_id=str(getattr(ws, "id", "") or ""),
            persona=str(persona or specialist_id or ""),
            session_id=str(session_id or ""),
            mode=mode,
            status=status,
            mission_id=str(mission_id or ""),
            specialist_id=str(specialist_id or ""),
            title=str(title or ""),
            trigger_id=str(trigger_id or ""),
        )
    except Exception as exc:  # noqa: BLE001 - visibility must not execute differently
        log.warning("could not register job %s: %s", job_id, exc)
        return None


def progress_job(
    ws,
    job_id: str,
    *,
    status: str | None = None,
    step_summary: str | None = None,
    turn_entry: dict[str, Any] | None = None,
    artifact: dict[str, Any] | None = None,
    error: str | None = None,
) -> dict[str, Any] | None:
    """Merge progress into one job manifest; returns the row or None after a loud log."""
    try:
        return supervisor_for(ws).update_progress(
            str(job_id), status=status, step_summary=step_summary,
            turn_entry=turn_entry, artifact=artifact, error=error)
    except Exception as exc:  # noqa: BLE001 - visibility must not execute differently
        log.warning("could not update job %s: %s", job_id, exc)
        return None


def finish_job(
    ws,
    job_id: str,
    *,
    status: str,
    step_summary: str = "",
    error: str = "",
    exit_code: int | None = 0,
    turn_entry: dict[str, Any] | None = None,
    artifact: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Transition one job exactly once into a terminal visible state."""
    try:
        supervisor = supervisor_for(ws)
        row = supervisor.get_run(str(job_id))
        if row is None:
            log.warning("cannot finish unknown job %s", job_id)
            return None
        if str(row.get("status") or "") in TERMINAL_JOB_STATUSES:
            return row
        if step_summary or error or turn_entry is not None or artifact is not None:
            row = supervisor.update_progress(
                str(job_id),
                step_summary=step_summary if step_summary else None,
                error=error if error else None,
                turn_entry=turn_entry,
                artifact=artifact,
            )
        return supervisor.mark_finished(
            str(job_id), status=status, exit_code=exit_code,
            last_seq=int((row or {}).get("last_seq") or 0))
    except Exception as exc:  # noqa: BLE001 - visibility must not execute differently
        log.warning("could not finish job %s: %s", job_id, exc)
        return None


def manifest_for_session(ws, session_id: str) -> dict[str, Any] | None:
    """Durable job manifest whose run id is this turn's session id, if any."""
    session_id = str(session_id or "").strip()
    if not session_id:
        return None
    try:
        return supervisor_for(ws).get_run(session_id)
    except Exception:  # noqa: BLE001 - absence of relay state means no job metadata
        return None


def current_pid() -> int:
    return int(os.getpid() or 0)
