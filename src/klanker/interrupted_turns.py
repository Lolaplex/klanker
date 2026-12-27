"""Turns that end without an answer stay in the chat and can be continued.

A stopped or crashed turn used to leave no assistant row in the trace, so the
partial answer and its tool calls vanished on the next reload.

- ``remember`` keeps the request next to the run journal while the turn runs.
- ``settle`` runs when the turn ends. Without a stored answer it records what
  was streamed so far as an assistant message marked ``interrupted``.
- ``recover_on_boot`` handles requests left behind by a crash or restart: it
  records the partial answer and lets the turn continue once. A turn the user
  stopped is settled while the server lives, so it is never continued.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any

log = logging.getLogger("klanker.interrupted_turns")

MARK = "[interrupted]"
RESUME_TEXT = (
    "[resume] Klanker restarted while you were working on this. Check what is "
    "already done, do not repeat it, and finish the open request."
)
RESUME_WINDOW_SEC = 30 * 60
_REQUEST_FILE = "request.json"
_REQUEST_KEYS = (
    "text", "session", "workspace", "persona", "user_id", "provider", "model",
    "project", "workdir", "turn_mode", "reasoning", "acp_mode",
    "thought_level", "speed",
)
_shutting_down = threading.Event()


def note_shutdown() -> None:
    """Turns that die from here on belong to the restart, not to the user."""
    _shutting_down.set()


def _run_dir(entry: dict[str, Any], run: str) -> Path | None:
    journal = entry.get("journal")
    return journal._run_dir(run) if journal is not None else None


def remember(run: str, entry: dict[str, Any], params: Any, body: Any) -> None:
    meta = entry.get("meta") or {}
    if str(meta.get("mode") or "interactive") != "interactive" or not meta.get("session"):
        return
    run_dir = _run_dir(entry, run)
    if run_dir is None:
        return
    source = body if isinstance(body, dict) else {}
    row = {key: source[key] for key in _REQUEST_KEYS if isinstance(source.get(key), str) and source[key]}
    row.update({
        "text": str(getattr(params, "message", "") or ""),
        "session": str(meta["session"]),
        "workspace": str(meta.get("workspace") or ""),
        "persona": str(meta.get("persona") or ""),
        "user": str(meta.get("user") or ""),
        "started_at": time.time(),
    })
    try:
        run_dir.mkdir(parents=True, exist_ok=True)
        tmp = run_dir / (_REQUEST_FILE + ".tmp")
        tmp.write_text(json.dumps(row, ensure_ascii=False), "utf-8")
        os.replace(tmp, run_dir / _REQUEST_FILE)
    except OSError as exc:
        log.warning("turn request not stored for %s: %s", run, exc)


def _partial_text(run: str, runs_dir: Path) -> str:
    from agents_relay.run_journal import RunJournal

    parts: list[str] = []
    for row in RunJournal(runs_dir).read_after(run):
        data = row.get("data") if isinstance(row.get("data"), dict) else {}
        if data.get("type") == "turn_reset":
            parts.clear()
        elif data.get("type") == "delta":
            parts.append(str(data.get("text") or ""))
    return "".join(parts).strip()


def _error_text(run: str, runs_dir: Path) -> str:
    from agents_relay.run_journal import RunJournal

    rows = [row["data"] for row in RunJournal(runs_dir).read_after(run) if isinstance(row.get("data"), dict)]
    return next((str(row.get("error") or row.get("text") or "") for row in reversed(rows)
                 if row.get("type") == "error"), "")[:500]


def _workspace(ref: str):
    from agents_workspace import Host

    host = Host.from_env()
    return next((ws for ws in host.list_workspaces() if str(ws.id) == ref), None) or host.select_workspace()


def _record(run: str, runs_dir: Path, request: dict[str, Any], reason: str) -> bool:
    """Close the turn in the trace; False when it already has its answer."""
    from agents_traces.assemble import record_message
    from agents_traces.store import TraceStore

    ws = _workspace(str(request.get("workspace") or ""))
    session = str(request["session"])
    store = TraceStore(traces_dir=Path(ws.traces))
    since = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(float(request["started_at"]) - 1))
    turn = sorted(
        (
            ev for ev in store.iter_events(session_id=session)
            if ev.type in ("message", "tool_call") and str(ev.ts or "") >= since
        ),
        key=lambda ev: str(ev.ts or ""),
    )
    roles = [str((ev.metadata or {}).get("role") or "") if ev.type == "message" else "tool" for ev in turn]
    if roles and roles[-1] == "assistant":
        return False
    common = {
        "store": store, "channel": "web", "user": str(request.get("user") or ""),
        "user_id": str(request.get("user_id") or ""), "workspace": str(ws.id),
        "persona": str(request.get("persona") or ""), "producer": "klanker.interrupted_turns",
    }
    asked = str(request.get("text") or "")
    if "user" not in roles and asked and not asked.startswith("/"):
        record_message(session, "user", asked, **common)
    text = _partial_text(run, runs_dir)
    why = _error_text(run, runs_dir) if reason == "failed" else ""
    record_message(
        session, "assistant", f"{text}\n\n{MARK}".strip(),
        metadata_extra={"interrupted": reason, **({"error": why} if why else {})}, **common,
    )
    return True


def settle(run: str, entry: dict[str, Any], *, status: str) -> None:
    if _shutting_down.is_set():
        return
    run_dir = _run_dir(entry, run)
    path = run_dir / _REQUEST_FILE if run_dir is not None else None
    if path is None or not path.is_file():
        return
    try:
        if status != "done":
            _record(run, run_dir.parent, json.loads(path.read_text("utf-8")),
                    "stopped" if status == "canceled" else "failed")
    except Exception as exc:  # noqa: BLE001 - the turn itself is already over
        log.warning("interrupted turn %s not recorded: %s", run, exc)
    path.unlink(missing_ok=True)


def _resume(request: dict[str, Any], base_url: str, token: str) -> None:
    body = {key: request[key] for key in _REQUEST_KEYS if request.get(key)}
    body["text"] = RESUME_TEXT
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(
        f"{base_url}/v1/chat/stream", data=json.dumps(body).encode("utf-8"), headers=headers)
    # The turn keeps running after the reader leaves.
    with urllib.request.urlopen(req, timeout=60) as resp:
        resp.readline()


def recover_on_boot(host: Any, *, base_url: str, token: str) -> int:
    """Record every turn the last server left open; continue the fresh ones."""
    from agents_relay.run_supervisor import RunSupervisor, pid_alive

    resumed = 0
    for ws in host.list_workspaces():
        runs_dir = Path(ws.relay_state) / "runs"
        supervisor = RunSupervisor(runs_dir)
        for path in sorted(runs_dir.glob(f"*/{_REQUEST_FILE}")):
            run = path.parent.name
            try:
                meta = supervisor.get_run(run) or {}
                if meta.get("status") == "running" and pid_alive(int(meta.get("pid") or 0)):
                    continue  # the worker survived and still answers
                request = json.loads(path.read_text("utf-8"))
                # Claimed first: a turn that takes the server down with it
                # must not do so again on every start.
                path.unlink()
                if not _record(run, runs_dir, request, "restart"):
                    continue
                age = time.time() - float(request["started_at"])
                if age > RESUME_WINDOW_SEC or request.get("text") == RESUME_TEXT:
                    continue
                _resume(request, base_url, token)
                resumed += 1
            except Exception as exc:  # noqa: BLE001 - one bad run never hides the rest
                log.warning("interrupted turn %s not recovered: %s", run, exc)
    if resumed:
        log.info("continued %d interrupted turn(s)", resumed)
    return resumed
