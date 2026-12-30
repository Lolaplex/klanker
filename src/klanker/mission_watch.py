"""Mission change announcements and serve-local projection watcher.

Manual mission writes emit ``mission.updated`` best-effort through this small
module. Detached processes can still change the workspace store without access
to the relay's in-memory SSE bus, so the watcher bridges durable projection
changes into the serve process. Direct in-process writes are deduped through
projection signatures.
"""
from __future__ import annotations

import hashlib
import json
import logging
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any

from agents_store import mission_store
from agents_store.db import connect

from .delegation_watch import _workspace_entries

log = logging.getLogger(__name__)

_EMITTED_PROJECTION_LIMIT = 4096
_emitted_projection_lock = threading.Lock()
_emitted_projections: OrderedDict[tuple[str, str, str], None] = OrderedDict()


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


def mission_projection_signature(mission: dict) -> str:
    """Stable content signature for one mission projection.

    Milestone/link lanes are cardinality-many rows without a meaningful
    projection order, so the signature canonicalizes their order; otherwise
    SQLite row order could look like a mission change when nothing changed.
    """
    milestones = sorted((mission.get("milestones") or []), key=_canonical_json)
    links = sorted((mission.get("links") or []), key=_canonical_json)
    shape = {
        "mission_id": str(mission.get("mission_id") or ""),
        "meta": mission.get("meta") or {},
        "summary": mission.get("summary") or {},
        "participants": sorted(str(p) for p in (mission.get("participants") or [])),
        "milestones": milestones,
        "links": links,
    }
    return hashlib.sha256(_canonical_json(shape).encode("utf-8")).hexdigest()


def remember_emitted_mission_projection(ws_id: str, mission: dict) -> str:
    """Remember that this serve process already emitted this exact projection."""
    signature = mission_projection_signature(mission)
    key = (str(ws_id or ""), str(mission.get("mission_id") or ""), signature)
    with _emitted_projection_lock:
        _emitted_projections[key] = None
        _emitted_projections.move_to_end(key)
        while len(_emitted_projections) > _EMITTED_PROJECTION_LIMIT:
            _emitted_projections.popitem(last=False)
    return signature


def emitted_mission_projection(ws_id: str, mission: dict) -> bool:
    """True when this process already emitted exactly this projection."""
    key = (str(ws_id or ""), str(mission.get("mission_id") or ""), mission_projection_signature(mission))
    with _emitted_projection_lock:
        return key in _emitted_projections


def reset_emitted_mission_projections() -> None:
    """Test hook: drop process-local direct-emission dedupe memory."""
    with _emitted_projection_lock:
        _emitted_projections.clear()


def emit_mission_changed(ws_id: str, mission_id: str, **extra: Any) -> None:
    """Best-effort mission.updated SSE; absence of the bus is inert."""
    try:
        from agents_relay import events as relay_events

        relay_events.emit_mission_updated(
            {"mission_id": str(mission_id), **extra},
            workspace=str(ws_id or ""),
        )
    except Exception:  # noqa: BLE001 - SSE is fan-out, never write-gating
        pass


def emit_current_mission_changed(conn, ws_id: str, mission_id: str, **extra: Any) -> None:
    """Emit after a durable write and remember the exact emitted projection.

    The serve-local watcher uses the same process-local memory. Direct HTTP
    writes therefore stay single-emission, while writes made by a detached
    process are still bridged by the watcher.
    """
    try:
        mission = mission_store.get_mission(conn, mission_id)
        if mission is not None:
            remember_emitted_mission_projection(ws_id, mission)
    except Exception:  # noqa: BLE001 - projection memory must never gate SSE
        pass
    emit_mission_changed(ws_id, mission_id, **extra)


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
