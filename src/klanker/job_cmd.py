"""``job.*`` for the lead: one look at, or stop, a job of this workspace.

The harness runs this through ``AGENTS_JOB_CMD`` and passes the one JSON
object on stdout through unchanged.
"""
from __future__ import annotations

import json
import sys

from .jobs import TERMINAL_JOB_STATUSES, supervisor_for


def _brief(row: dict) -> dict:
    return {
        "job_id": str(row.get("run_id") or ""),
        "specialist": str(row.get("specialist_id") or ""),
        "title": str(row.get("title") or ""),
        "status": str(row.get("status") or ""),
        "step": str(row.get("step_summary") or ""),
        "mission_id": str(row.get("mission_id") or ""),
    }


def run(ws, argv: list[str]) -> dict:
    from .job_results import result_text

    action, job_id = (argv + ["", ""])[:2]
    supervisor = supervisor_for(ws)
    if action == "list":
        rows = [row for row in supervisor.list_runs(ws_id=str(ws.id)) if row.get("specialist_id")]
        rows.sort(key=lambda row: float(row.get("started_at") or 0), reverse=True)
        return {"ok": True, "jobs": [_brief(row) for row in rows[:30]]}
    if action not in ("status", "cancel"):
        raise SystemExit(f"unknown job action: {action or '(none)'}")
    row = supervisor.get_run(job_id) if job_id else None
    if row is None:
        raise SystemExit(f"unknown job: {job_id or '(none)'}")
    open_job = str(row.get("status") or "") not in TERMINAL_JOB_STATUSES
    if action == "status":
        return {"ok": True, **_brief(row), "result": "" if open_job else result_text(row)}
    if not open_job:
        raise SystemExit(f"job {job_id} is already {row.get('status')}")
    from agents_relay.web import _terminate_pid

    _terminate_pid(int(row.get("pid") or 0))
    supervisor.mark_finished(job_id, status="canceled", exit_code=None)
    return {"ok": True, **_brief(supervisor.get_run(job_id) or row)}


def main(argv: list[str] | None = None) -> int:
    from agents_workspace import Workspace

    print(json.dumps(run(Workspace.from_env(), list(sys.argv[1:] if argv is None else argv)),
                     ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
