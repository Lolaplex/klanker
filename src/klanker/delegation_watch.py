"""Serve-local delegation lifecycle watcher.

A detached supervisor cannot publish into the relay's in-memory SSE bus.
This small poller is the serve-process bridge from durable store facts to
canonical delegation events. It never carries relay secrets anywhere: it
reads local workspace stores in-process and emits on the local bus only.
"""
from __future__ import annotations

import logging
import threading
from pathlib import Path

from agents_store.db import connect

from .a2a_dispatch import get_a2a_claim
from .a2a_store import _all_message_envelopes
from .delegation import _emit, _reply_text

log = logging.getLogger(__name__)

# Delegation supervision terminalizes the first executor failure rather than
# silently depending on an optional wake-dispatcher retry, so ``failed`` is a
# terminal lifecycle signal here even though generic A2A claims may retry it.
TERMINAL_CLAIM_STATES = {"done", "failed", "dead_letter", "invalid"}


class DelegationWatchState:
    """Process-local scan cursor for watcher-started/terminal emissions."""

    def __init__(self) -> None:
        self.started: set[tuple[str, str]] = set()
        self.terminal: set[tuple[str, str]] = set()


def _workspace_entries(workspaces) -> dict[str, Path]:
    if isinstance(workspaces, dict):
        out = {}
        for ws_id, row in workspaces.items():
            path = row.get("dir") if isinstance(row, dict) else row
            if path:
                out[str(ws_id)] = Path(path)
        return out
    out = {}
    for row in workspaces or ():
        if isinstance(row, (tuple, list)) and len(row) >= 2:
            out[str(row[0])] = Path(row[1])
        elif getattr(row, "id", None) and getattr(row, "dir", None):
            out[str(row.id)] = Path(row.dir)
    return out


def _brief_summary(text: str) -> str:
    """Recover the operator brief from the scoped brief envelope text."""
    lines = str(text or "").splitlines()
    if not lines or lines[0].strip() != "[task-brief]":
        return " ".join(str(text or "").split())[:200]
    body: list[str] = []
    for line in lines[1:]:
        if not body and (not line.strip() or line.startswith(("mission: ", "task: "))):
            continue
        if line in ("[topic]", "[what you learned here before]"):
            break
        body.append(line)
    return " ".join(" ".join(body).split())[:200]


def scan_delegation_events(ws_id: str, ws_dir, state: DelegationWatchState) -> int:
    """Scan one workspace once; returns how many delegation messages were seen."""
    if not (Path(ws_dir) / "store.db").is_file():
        return 0
    conn = connect(Path(ws_dir) / "store.db", check_same_thread=False)
    seen = 0
    try:
        for envelope in _all_message_envelopes(conn):
            payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
            metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
            if metadata.get("delegation") is not True:
                continue
            message_id = str(envelope.get("message_id") or "")
            marker = (str(ws_id), message_id)
            mission_id = str(metadata.get("mission_id") or "")
            task_id = str(metadata.get("task_id") or "")
            specialist = str((envelope.get("to") or {}).get("persona") or "")
            if not (message_id and task_id and specialist):
                if marker not in state.started:  # say it once, not at every look
                    state.started.add(marker)
                    log.warning("delegation watcher skipping malformed message in %s: %s", ws_id, message_id)
                continue
            seen += 1
            if marker not in state.started:
                state.started.add(marker)
                _emit("delegation.started", str(ws_id), mission_id=mission_id,
                      task_id=task_id, specialist=specialist,
                      summary=_brief_summary(str(payload.get("text") or "")),
                      message_id=message_id)
            if marker in state.terminal:
                continue
            claim = get_a2a_claim(conn, message_id)
            claim_state = str((claim or {}).get("state") or "")
            if claim_state not in TERMINAL_CLAIM_STATES:
                continue
            state.terminal.add(marker)
            if claim_state == "done":
                kind = "delegation.done"
                summary = _reply_text(conn, str((claim or {}).get("result_msg_id") or "")) or "done"
            else:
                kind = "delegation.failed"
                summary = str((claim or {}).get("error") or claim_state)[:200]
            _emit(kind, str(ws_id), mission_id=mission_id, task_id=task_id,
                  specialist=specialist, summary=summary, message_id=message_id)
        return seen
    finally:
        conn.close()


class DelegationWatcherHandle:
    def __init__(self, stop_event: threading.Event, thread: threading.Thread) -> None:
        self.stop_event = stop_event
        self.thread = thread

    def stop(self, timeout: float = 2.0) -> None:
        self.stop_event.set()
        self.thread.join(timeout=timeout)


def start_delegation_event_watcher(
    workspaces,
    *,
    interval_sec: float = 1.5,
    state: DelegationWatchState | None = None,
) -> DelegationWatcherHandle:
    """Start the best-effort serve-local delegation SSE bridge.

    ``workspaces`` may be a static mapping/list or a zero-arg provider. The
    provider form is re-resolved every pass, so workspaces created after
    serve boot join visibility without a restart.
    """
    watch_state = state or DelegationWatchState()
    stop_event = threading.Event()

    def _entries() -> dict[str, Path]:
        source = workspaces() if callable(workspaces) else workspaces
        return _workspace_entries(source)

    def _scan_all() -> None:
        for ws_id, ws_dir in sorted(_entries().items()):
            if stop_event.is_set():
                return
            try:
                scan_delegation_events(ws_id, ws_dir, watch_state)
            except Exception:  # noqa: BLE001 - one workspace never kills the watcher
                log.exception("delegation watcher scan failed for ws %s", ws_id)

    def _run() -> None:
        while not stop_event.is_set():
            try:
                _scan_all()
            except Exception:  # noqa: BLE001 - discovery failure retries next pass
                log.exception("delegation watcher workspace discovery failed")
            stop_event.wait(max(0.5, float(interval_sec)))

    thread = threading.Thread(target=_run, name="klanker-delegation-watch", daemon=True)
    thread.start()
    return DelegationWatcherHandle(stop_event, thread)
