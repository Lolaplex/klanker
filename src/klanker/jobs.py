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


def _runs_dir(ws) -> Path:
    return Path(getattr(ws, "relay_state", "") or (Path(ws.dir) / "relay")) / "runs"


def _message_file(ws, job_id: str) -> Path:
    return _runs_dir(ws) / str(job_id) / "queued-messages.json"


def _read_messages(ws, job_id: str) -> list[str]:
    try:
        import json

        rows = json.loads(_message_file(ws, job_id).read_text("utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(rows, list):
        return []
    return [str(row) for row in rows if str(row or "").strip()]


def _write_messages(ws, job_id: str, rows: list[str]) -> None:
    import json
    import os

    path = _message_file(ws, job_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(rows, ensure_ascii=False), "utf-8")
    os.replace(tmp, path)


def queue_message(ws, job_id: str, text: str) -> None:
    """Keep one instruction next to a running job until its turn is over."""
    rows = _read_messages(ws, job_id)
    rows.append(str(text or "").strip())
    _write_messages(ws, str(job_id), rows)


def pending_messages(ws, job_id: str) -> list[str]:
    return _read_messages(ws, str(job_id))


def clear_messages(ws, job_id: str) -> None:
    _message_file(ws, str(job_id)).unlink(missing_ok=True)


def origin_request_for(ws, job_id: str) -> dict[str, Any]:
    """Undelivered origin card of a job, ``{}`` after it was reported."""
    import json

    try:
        row = json.loads((_runs_dir(ws) / str(job_id) / "origin.json").read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return row if isinstance(row, dict) else {}


def origin_session_for(job: dict[str, Any]) -> str:
    """Chat session this job was ordered from, kept on its order turn."""
    for turn in reversed(job.get("turns") or []):
        if isinstance(turn, dict) and turn.get("kind") == "order" and turn.get("session"):
            return str(turn.get("session") or "")
    return ""


def message_job(ws, job_id: str, text: str) -> dict[str, Any]:
    """POST /jobs/<id>/message behaviour: continue finished, queue running."""
    from agents_store.db import connect

    job_id = str(job_id or "").strip()
    text = str(text or "").strip()
    if not job_id:
        raise ValueError("job id is required")
    if not text:
        raise ValueError("text is required")
    job = supervisor_for(ws).get_run(job_id)
    if job is None:
        raise KeyError(f"unknown job: {job_id}")
    if str(job.get("status") or "") not in TERMINAL_JOB_STATUSES:
        queue_message(ws, job_id, text)
        return {"ok": True, "job_id": job_id, "queued": True}
    from . import delegation

    origin = origin_request_for(ws, job_id)
    origin_ws = None
    try:
        from agents_workspace import Host

        host = Host.from_env()
        origin_ws_id = str(origin.get("workspace") or "")
        if origin_ws_id and host.workspace_exists(origin_ws_id):
            origin_ws = host.workspace(origin_ws_id)
    except Exception:  # noqa: BLE001 - same-workspace continuation still works
        origin_ws = None
    conn = connect(Path(ws.dir) / "store.db", check_same_thread=False)
    try:
        receipt = delegation.delegate_task(
            ws,
            conn,
            specialist=str(job.get("specialist_id") or job.get("persona") or ""),
            task_brief=text,
            continue_task=job_id,
            origin_session=str(origin.get("session") or "") or origin_session_for(job),
            origin_ws=origin_ws,
        )
    finally:
        conn.close()
    new_task = str(receipt.get("task_id") or "")
    ordered = origin_request_for(ws, new_task) if new_task else {}
    if ordered:
        from . import job_results

        wave = max(0, int(ordered.get("wave") or 1) - 1)
        job_results.remember_origin(
            ws, new_task, {**ordered, "text": f"[job-results] round {wave}", "person_wrote": text})
    return {"ok": True, "job_id": job_id, "queued": False}


def continue_queued(host, ws, job: dict[str, Any], origin: dict[str, Any]) -> bool:
    """Fold queued helper text into a finished job before its result is reported."""
    from agents_store.db import connect

    task_id = str(job.get("run_id") or origin.get("task_id") or "")
    rows = pending_messages(ws, task_id)
    if not rows or str(job.get("status") or "") == "canceled":
        return False
    text = "\n\n".join(rows)
    try:
        from . import delegation, job_results

        conn = connect(Path(ws.dir) / "store.db", check_same_thread=False)
        try:
            origin_ws = None
            origin_ws_id = str(origin.get("workspace") or "")
            if origin_ws_id and host is not None and host.workspace_exists(origin_ws_id):
                origin_ws = host.workspace(origin_ws_id)
            receipt = delegation.delegate_task(
                ws,
                conn,
                specialist=str(job.get("specialist_id") or job.get("persona") or ""),
                task_brief=text,
                continue_task=task_id,
                origin_session=str(origin.get("session") or origin_session_for(job)),
                origin_ws=origin_ws,
            )
        finally:
            conn.close()
        new_task = str(receipt.get("task_id") or receipt.get("job_id") or "")
        if new_task:
            request = dict(origin)
            try:
                wave = max(0, int(origin.get("wave") or 1) - 1)
            except (TypeError, ValueError):
                wave = 0
            request["text"] = f"[job-results] round {wave}"
            request["person_wrote"] = text
            job_results.remember_origin(ws, new_task, request)
        clear_messages(ws, task_id)
        job_results.forget_origin(ws, task_id)
        return True
    except Exception as exc:  # noqa: BLE001 - the ordinary result path stays the fallback
        log.warning("queued message for job %s could not continue it: %s", task_id, exc)
        return False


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
