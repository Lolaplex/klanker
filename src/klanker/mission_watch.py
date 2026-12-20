"""Serve-local mission projection watcher.

Detached delegation supervisors write mission milestones into the workspace
store but cannot publish into the relay's in-memory SSE bus. This poller is
the serve-process bridge from durable mission projections to canonical
``mission.updated`` events. Direct in-process writes are deduped through the
projection signature memory in :mod:`klanker.mission_distiller`.
"""
from __future__ import annotations

import logging
import threading
from pathlib import Path

from agents_store import mission_store
from agents_store.db import connect

from .delegation_watch import _workspace_entries
from .mission_distiller import (
    emit_mission_changed,
    emitted_mission_projection,
    mission_projection_signature,
    remember_emitted_mission_projection,
)

log = logging.getLogger(__name__)


class MissionWatchState:
    """Process-local scan cursor for mission projection emissions."""

    def __init__(self) -> None:
        self.signatures: dict[tuple[str, str], str] = {}
        self.initialized: set[str] = set()


def scan_mission_events(ws_id: str, ws_dir, state: MissionWatchState) -> int:
    """Scan one workspace once; returns how many mission projections were seen."""
    conn = connect(Path(ws_dir) / "store.db", check_same_thread=False)
    try:
        missions = mission_store.list_missions(conn, include_archived=True)
    except Exception:  # noqa: BLE001 - an un-migrated/missing projection means no missions
        missions = []
    finally:
        conn.close()

    ws_key = str(ws_id)
    first_scan = ws_key not in state.initialized
    seen_keys: set[tuple[str, str]] = set()
    for mission in missions:
        mission_id = str(mission.get("mission_id") or "")
        if not mission_id:
            continue
        key = (ws_key, mission_id)
        seen_keys.add(key)
        signature = mission_projection_signature(mission)
        old = state.signatures.get(key)
        state.signatures[key] = signature
        if first_scan or old == signature:
            continue
        if emitted_mission_projection(ws_key, mission):
            continue
        remember_emitted_mission_projection(ws_key, mission)
        meta = mission.get("meta") or {}
        emit_mission_changed(
            ws_key,
            mission_id,
            reason="store-scan",
            status=str(meta.get("status") or ""),
            title=str(meta.get("title") or ""),
        )
    state.initialized.add(ws_key)
    return len(seen_keys)


class MissionWatcherHandle:
    def __init__(self, stop_event: threading.Event, thread: threading.Thread) -> None:
        self.stop_event = stop_event
        self.thread = thread

    def stop(self, timeout: float = 2.0) -> None:
        self.stop_event.set()
        self.thread.join(timeout=timeout)


def start_mission_event_watcher(
    workspaces,
    *,
    interval_sec: float = 1.5,
    state: MissionWatchState | None = None,
) -> MissionWatcherHandle:
    """Start the best-effort serve-local mission SSE bridge.

    ``workspaces`` may be a static mapping/list or a zero-arg provider. The
    provider form is re-resolved every pass, so workspaces created after
    serve boot join visibility without a restart.
    """
    watch_state = state or MissionWatchState()
    stop_event = threading.Event()

    def _entries() -> dict[str, Path]:
        source = workspaces() if callable(workspaces) else workspaces
        return _workspace_entries(source)

    def _scan_all() -> None:
        for ws_id, ws_dir in sorted(_entries().items()):
            if stop_event.is_set():
                return
            try:
                scan_mission_events(ws_id, ws_dir, watch_state)
            except Exception:  # noqa: BLE001 - one workspace never kills the watcher
                log.exception("mission watcher scan failed for ws %s", ws_id)

    def _run() -> None:
        while not stop_event.is_set():
            try:
                _scan_all()
            except Exception:  # noqa: BLE001 - discovery failure retries next pass
                log.exception("mission watcher workspace discovery failed")
            stop_event.wait(max(0.5, float(interval_sec)))

    thread = threading.Thread(target=_run, name="klanker-mission-watch", daemon=True)
    thread.start()
    return MissionWatcherHandle(stop_event, thread)
