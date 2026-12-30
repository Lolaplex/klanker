"""Results of handed-out jobs come back to the chat that ordered them.

``origin.json`` next to a job manifest means: this result still has to reach
its chat. It is host-local, so exactly one computer wakes the lead, and it
survives a restart. When no job of a chat is open any more, the lead gets one
turn with all results. See ``docs/ORCHESTRATION.md``.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .jobs import TERMINAL_JOB_STATUSES, finish_job, origin_session_for, supervisor_for

log = logging.getLogger("klanker.job_results")

MARK = "[job-results]"
JOB_LINE = "[job]"
_ORIGIN_FILE = "origin.json"
_REQUEST_FILE = "request.json"
_MARK_RE = re.compile(re.escape(MARK) + r" round (\d+)")
_SPAWN_GRACE_SEC = 60.0
_GIVE_UP_SEC = 24 * 3600.0
_RESULT_CAP = 8000


def limit(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, "") or default))
    except ValueError:
        return default


def max_waves() -> int:
    return limit("KLANKER_MAX_LEAD_WAVES", 8)


def _runs_dir(ws) -> Path:
    return Path(getattr(ws, "relay_state", "") or (Path(ws.dir) / "relay")) / "runs"


def _read(path: Path) -> dict[str, Any]:
    try:
        row = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return row if isinstance(row, dict) else {}


def running_request(ws, session: str) -> dict[str, Any]:
    """The request of the turn that runs in ``session`` right now, or ``{}``."""
    session = str(session or "").strip()
    if not session:
        return {}
    rows = [row for path in _runs_dir(ws).glob(f"*/{_REQUEST_FILE}")
            if (row := _read(path)).get("session") == session]
    return max(rows, key=lambda row: float(row.get("started_at") or 0), default={})


def wave_of(request: dict[str, Any]) -> int:
    """How many automatic lead turns in a row led to this one."""
    found = _MARK_RE.match(str(request.get("text") or ""))
    return int(found.group(1)) if found else 0


def remember_origin(ws, task_id: str, request: dict[str, Any]) -> None:
    """Order the result of ``task_id`` back into the chat of ``request``."""
    row = {key: value for key, value in request.items() if key not in ("text", "started_at")}
    row.update({"task_id": str(task_id), "wave": wave_of(request) + 1, "created_at": time.time()})
    path = _runs_dir(ws) / str(task_id) / _ORIGIN_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(row, ensure_ascii=False), "utf-8")
    os.replace(tmp, path)


def forget_origin(ws, task_id: str) -> None:
    (_runs_dir(ws) / str(task_id) / _ORIGIN_FILE).unlink(missing_ok=True)


def origin_session_for_job(ws, job: dict[str, Any]) -> str:
    """Ordering chat of one job, preferring its durable origin card."""
    task_id = str(job.get("run_id") or "")
    if task_id:
        origin = _read(_runs_dir(ws) / task_id / _ORIGIN_FILE)
        session = str(origin.get("session") or "").strip()
        if session:
            return session
    return str(origin_session_for(job) or "").strip()


def open_jobs_for_origin_session(ws, session: str) -> list[dict[str, Any]]:
    """Open helper jobs ordered by one chat across this host's workspaces."""
    session = str(session or "").strip()
    if not session:
        return []
    host = getattr(ws, "host", None)
    try:
        workspaces = list(host.list_workspaces()) if host is not None else [ws]
    except Exception:  # noqa: BLE001 - enumeration failure falls back to the target room
        workspaces = [ws]
    if not any(str(getattr(row, "id", "") or "") == str(getattr(ws, "id", "") or "") for row in workspaces):
        workspaces.append(ws)
    rows: list[dict[str, Any]] = []
    for room in workspaces:
        try:
            jobs = supervisor_for(room).list_runs()
        except Exception:  # noqa: BLE001 - one unreadable room never hides the rest
            continue
        for job in jobs:
            if not str(job.get("specialist_id") or "").strip():
                continue
            if str(job.get("status") or "") in TERMINAL_JOB_STATUSES:
                continue
            if origin_session_for_job(room, job) == session:
                rows.append(job)
    return rows


def result_text(job: dict[str, Any]) -> str:
    for turn in reversed(job.get("turns") or []):
        if isinstance(turn, dict) and turn.get("kind") == "result":
            return str(turn.get("text") or turn.get("summary") or "")
    return str(job.get("error") or job.get("step_summary") or "")


def _settle_dead(ws, job: dict[str, Any], origin: dict[str, Any]) -> dict[str, Any]:
    """A job whose process is gone is over; it must not block its chat."""
    from agents_relay.run_supervisor import pid_alive

    if str(job.get("status") or "") in TERMINAL_JOB_STATUSES:
        return job
    pid = int(job.get("pid") or 0)
    if pid > 0 and pid_alive(pid):
        return job
    if time.time() - float(origin.get("created_at") or 0) < _SPAWN_GRACE_SEC and pid <= 0:
        return job
    text = "The specialist's process ended before it could report."
    return finish_job(
        ws, str(job.get("run_id") or origin["task_id"]), status="failed", error=text, exit_code=1,
        turn_entry={"kind": "result", "status": "failed", "text": text},
    ) or job


def message_for(jobs: list[dict[str, Any]], wave: int, wrote: dict[str, str] | None = None) -> str:
    lines = [
        f"{MARK} round {wave}",
        "All jobs of this chat are finished. Check them against the request. If something is "
        "missing, continue that job with continue_task; otherwise answer the user.",
    ]
    if wave >= max_waves():
        lines.append("This was the last automatic round. Hand out no more work now: tell the "
                     "user where things stand and what you need.")
    if wrote:
        lines.append("person_wrote is what the user told that helper directly. It replaces what you had "
                     "ordered there, so do not correct it back.")
    for job in jobs:
        head = {
            "task_id": str(job.get("run_id") or ""),
            "specialist": str(job.get("specialist_id") or ""),
            "status": str(job.get("status") or ""),
            "title": str(job.get("title") or ""),
        }
        said = (wrote or {}).get(head["task_id"])
        if said:
            head["person_wrote"] = said[:1000]
        text = result_text(job).strip()
        if len(text) > _RESULT_CAP:
            text = text[:_RESULT_CAP] + f"\n(cut; job.status {head['task_id']} has the rest)"
        lines += ["", f"{JOB_LINE} {json.dumps(head, ensure_ascii=False)}", text or "(no text)"]
    return "\n".join(lines)


def _send(origin: dict[str, Any], text: str, base_url: str, token: str) -> int:
    """Start the lead turn; HTTP status, 0 when the server did not answer."""
    from .interrupted_turns import _REQUEST_KEYS

    body = {key: origin[key] for key in _REQUEST_KEYS if origin.get(key)}
    body["text"] = text
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(
        f"{base_url}/v1/chat/stream", data=json.dumps(body).encode("utf-8"), headers=headers)
    try:
        # The turn keeps running after the reader leaves.
        with urllib.request.urlopen(req, timeout=60) as resp:
            resp.readline()
            return int(resp.status)
    except urllib.error.HTTPError as exc:
        return int(exc.code)
    except OSError:
        return 0


def deliver_ready(host, send) -> int:
    """Wake every lead whose jobs are all finished; returns how many."""
    chats: dict[tuple[str, str], list[tuple[Any, dict, dict]]] = {}
    for ws in host.list_workspaces():
        supervisor = supervisor_for(ws)
        for path in _runs_dir(ws).glob(f"*/{_ORIGIN_FILE}"):
            origin = _read(path)
            if not origin.get("session") or not origin.get("task_id"):
                log.error("unreadable job origin dropped: %s", path)
                path.unlink(missing_ok=True)
                continue
            job = supervisor.get_run(path.parent.name) or {"run_id": path.parent.name, "status": "failed"}
            job = _settle_dead(ws, job, origin)
            if str(job.get("status") or "") in TERMINAL_JOB_STATUSES:
                from .jobs import continue_queued

                if continue_queued(host, ws, job, origin):
                    continue
            key = (str(origin.get("workspace") or ""), str(origin["session"]))
            chats.setdefault(key, []).append((ws, origin, job))
    woken = 0
    for (origin_ws_id, session), rows in chats.items():
        if any(str(job.get("status") or "") not in TERMINAL_JOB_STATUSES for _w, _o, job in rows):
            continue
        rows.sort(key=lambda row: float(row[1].get("created_at") or 0))
        origin = rows[-1][1]
        # The user stopped them all: nothing to report back.
        if any(job.get("status") != "canceled" for _w, _o, job in rows):
            wave = max(int(row[1].get("wave") or 1) for row in rows)
            wrote = {str(row["task_id"]): str(row["person_wrote"]) for _w, row, _j in rows if row.get("person_wrote")}
            status = send(origin, message_for([job for _w, _o, job in rows], wave, wrote))
            if status != 200:
                if status not in (0, 409, 503):
                    log.error("job results for %s refused: HTTP %s", session, status)
                if time.time() - float(origin.get("created_at") or 0) < _GIVE_UP_SEC:
                    continue
                log.error("job results for %s dropped after a day", session)
            else:
                woken += 1
                origin_ws = (
                    host.workspace(origin_ws_id)
                    if origin_ws_id and host.workspace_exists(origin_ws_id)
                    else rows[0][0]
                )
                handoffs = [
                    {
                        "ws": ws,
                        "child_session_id": str(job.get("session_id") or f"a2a-{row_origin['task_id']}"),
                        "task_id": str(job.get("run_id") or row_origin["task_id"]),
                        "mission_id": str(job.get("mission_id") or ""),
                        "specialist": str(job.get("specialist_id") or ""),
                        "status": str(job.get("status") or ""),
                        "result": result_text(job).strip()[:1000],
                    }
                    for ws, row_origin, job in rows
                    if job.get("status") == "done" and result_text(job).strip()
                ]
                try:
                    from .a2a_room import record_team_join

                    record_team_join(origin_ws, parent_session_id=session, handoffs=handoffs, wave=wave)
                except Exception as exc:  # noqa: BLE001 - tracing must never break delivery
                    log.debug("team join recording failed for %s: %s", session, exc)
        for ws, _origin, job in rows:
            forget_origin(ws, str(_origin["task_id"]))
    return woken


class ResultDelivery:
    """Serve-side loop; one per host process."""

    def __init__(self, host, *, base_url: str, token: str, interval_sec: float = 2.0) -> None:
        self._host = host
        self._interval = interval_sec
        self._base_url, self._token = base_url, token
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="klanker-job-results", daemon=True)
        self._pause: dict[str, tuple[float, float]] = {}

    def start(self) -> "ResultDelivery":
        self._thread.start()
        return self

    def stop(self, timeout: float = 2.0) -> None:
        self._stop.set()
        self._thread.join(timeout=timeout)

    def _paced_send(self, origin: dict[str, Any], text: str) -> int:
        """A chat that refuses is asked again later and later, up to a minute."""
        session = str(origin["session"])
        due, wait = self._pause.get(session, (0.0, 0.0))
        if time.monotonic() < due:
            return 409
        status = _send(origin, text, self._base_url, self._token)
        if status == 200:
            self._pause.pop(session, None)
        else:
            wait = min(60.0, max(2.0, wait * 2))
            self._pause[session] = (time.monotonic() + (2.0 if status == 409 else wait), wait)
        return status

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            try:
                deliver_ready(self._host, self._paced_send)
            except Exception:  # noqa: BLE001 - one bad round never ends delivery
                log.exception("job result delivery failed")
            try:
                from .interrupted_turns import continue_due

                continue_due(self._host, self._paced_send)
            except Exception:  # noqa: BLE001
                log.exception("continuing after a limit failed")
            try:
                from .chat_orders import deliver_due

                deliver_due(self._host, self._paced_send)
            except Exception:  # noqa: BLE001
                log.exception("chat order delivery failed")
            try:
                from .chat_results import deliver_finished

                deliver_finished(self._host)
            except Exception:  # noqa: BLE001
                log.exception("chat result delivery failed")
            try:
                from .msgsync import project_uncovered

                project_uncovered(self._host)
            except Exception:  # noqa: BLE001
                log.exception("messages could not be projected")
