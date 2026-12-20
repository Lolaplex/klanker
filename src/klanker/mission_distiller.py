"""Incremental mission distillation (klanker MISSION-2).

The distiller is incremental-only by contract: it runs on a task status
transition, a produced artifact, session settle, or a compaction summary —
never as a bulk re-scan. Every write goes through ``automatic=True`` so user locks
(``title_locked``/``status_locked``) gate it at the store layer; a locked
field is a loud skip, not a forced overwrite.

Lifecycle automation:

- auto-close: when every task link of a mission is observed done, the
  mission closes ``done``.
- auto-archive: an auto-managed mission with no update for more than
  seven days is archived by :func:`sweep_inactive`.

Every state or summary change emits one best-effort ``mission.updated``
SSE — emission never blocks or rolls back the write.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any

from agents_store import mission_store

log = logging.getLogger(__name__)

ARCHIVE_AFTER_SEC = 7 * 24 * 3600
TERMINAL_TASK_STATUSES = {"done", "failed", "stopped", "cancelled"}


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


def _parse_iso(value: Any) -> float:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return 0.0


def _iso_now(now: float | None = None) -> str:
    stamp = time.time() if now is None else float(now)
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat()


def _activity_stamp(mission: dict) -> float:
    """Latest observable mission activity as a unix timestamp.

    Meta edits are activity, but so are distilled milestones: summary and
    milestone lanes intentionally do not rewrite ``meta.updated_at``.
    """
    meta = mission.get("meta") or {}
    stamps = [_parse_iso(meta.get("updated_at") or meta.get("created_at"))]
    stamps.extend(_parse_iso((row or {}).get("ts"))
                  for row in (mission.get("milestones") or []))
    return max(stamps or [0.0])


def distill_task_transition(
    conn,
    ws,
    *,
    mission_id: str,
    task_id: str,
    status: str,
    summary: str = "",
    now: float | None = None,
    actor: str = "mission-distiller",
) -> dict[str, Any]:
    """Fold one task status transition into its mission, incrementally.

    Adds exactly one milestone, refreshes ``next_action``, and auto-closes
    the mission when every linked task reached a terminal state. Locked
    fields are respected: a locked auto-close is skipped loudly in the
    result (``locked=True``), never forced.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    mission = mission_store.get_mission(conn, mission_id)
    if mission is None:
        raise mission_store.MissionNotFound(f"mission not found: {mission_id}")
    status = str(status or "").strip() or "note"
    stamp = _iso_now(now)
    text = str(summary or "").strip() or f"task {task_id} -> {status}"
    kind = "outcome" if status == "done" else ("correction" if status in TERMINAL_TASK_STATUSES else "note")
    out: dict[str, Any] = {"mission_id": mission["mission_id"], "locked": False, "closed": False}

    mission_store.add_milestone(
        conn, mission_id, kind=kind, text=text[:500],
        evidence_ref=str(task_id or "") or None, ts=stamp, actor=actor)

    decisions = list(mission["summary"].get("decisions") or [])
    outcomes = list(mission["summary"].get("outcomes") or [])
    if status == "done" and text not in outcomes:
        outcomes.append(text[:200])
    next_action = "" if status in TERMINAL_TASK_STATUSES else f"task {task_id} {status}"
    mission_store.set_summary(
        conn, mission_id, decisions=decisions, outcomes=outcomes[-20:],
        next_action=next_action, automatic=True, now=stamp, actor=actor)
    emit_mission_changed(ws_id, mission["mission_id"], reason="task-transition",
                         task_id=str(task_id), status=status)

    # Auto-close: conservative goal-reached rule — every linked task's
    # latest observed terminal milestone is a successful outcome (never a
    # failed/stopped/cancelled correction) AND zero open questions remain.
    fresh = mission_store.get_mission(conn, mission_id)
    if fresh is not None and str(fresh["meta"].get("status")) not in ("done", "archived"):
        task_refs = [str(l.get("ref") or "") for l in fresh.get("links") or []
                     if str(l.get("kind") or "") == "task"]
        if task_refs and status in TERMINAL_TASK_STATUSES:
            milestones = list(fresh.get("milestones") or [])

            def _latest_terminal(ref: str) -> str:
                seen = [m for m in milestones
                        if str(m.get("evidence_ref") or "") == ref
                        and str(m.get("kind") or "") in ("outcome", "correction")]
                return str(seen[-1].get("kind") or "") if seen else ""

            latest = {ref: _latest_terminal(ref) for ref in task_refs}
            all_terminal = all(latest[ref] for ref in task_refs)
            if all_terminal:
                open_questions = list((fresh.get("summary") or {}).get("open_questions") or [])
                failures = [ref for ref in task_refs if latest[ref] != "outcome"]
                if failures:
                    # Terminal but not successful: the goal is not reached,
                    # the mission stays open for an operator decision.
                    out["close_skipped"] = "failed-tasks"
                elif open_questions:
                    out["close_skipped"] = "open-questions"
                else:
                    try:
                        mission_store.update_mission(
                            conn, mission_id, status="done", automatic=True,
                            now=stamp, actor=actor)
                        out["closed"] = True
                        mission_store.add_milestone(
                            conn, mission_id, kind="close",
                            text="auto-closed: all linked tasks done, goal reached",
                            ts=stamp, actor=actor)
                        emit_mission_changed(ws_id, mission["mission_id"], reason="auto-close",
                                             status="done")
                    except mission_store.MissionLockedError:
                        out["locked"] = True
    return out


def distill_artifact(
    conn,
    ws,
    *,
    mission_id: str,
    artifact_ref: str,
    summary: str = "",
    now: float | None = None,
    actor: str = "mission-distiller",
) -> dict[str, Any]:
    """Fold one produced artifact into its mission (link + outcome milestone)."""
    ws_id = str(getattr(ws, "id", "") or "")
    mission = mission_store.get_mission(conn, mission_id)
    if mission is None:
        raise mission_store.MissionNotFound(f"mission not found: {mission_id}")
    stamp = _iso_now(now)
    attached = False
    if not any(str(l.get("ref") or "") == str(artifact_ref) and str(l.get("kind") or "") == "artifact"
               for l in mission.get("links") or []):
        mission_store.add_link(conn, mission_id, kind="artifact", ref=str(artifact_ref), actor=actor)
        attached = True
    mission_store.add_milestone(
        conn, mission_id, kind="outcome",
        text=(str(summary or "").strip() or f"artifact {artifact_ref}")[:500],
        evidence_ref=str(artifact_ref), ts=stamp, actor=actor)
    emit_mission_changed(ws_id, mission["mission_id"], reason="artifact",
                         artifact=str(artifact_ref))
    return {"mission_id": mission["mission_id"], "attached": attached}


def distill_compaction(
    conn,
    ws,
    *,
    mission_id: str,
    session_id: str,
    summary: str,
    now: float | None = None,
    actor: str = "mission-distiller",
) -> dict[str, Any]:
    """Fold one session compaction summary into its mission timeline.

    A compaction is compressed context, not a successful outcome: it is a
    curated ``note`` milestone with the thread as evidence, and it never
    mutates title/status or invents brief fields the summary did not type.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    mission = mission_store.get_mission(conn, mission_id)
    if mission is None:
        raise mission_store.MissionNotFound(f"mission not found: {mission_id}")
    text = " ".join(str(summary or "").split())
    if not text:
        return {"mission_id": mission["mission_id"], "distilled": False}
    stamp = _iso_now(now)
    mission_store.add_milestone(
        conn, mission_id, kind="note", text=f"compaction: {text[:460]}",
        evidence_ref=str(session_id or "") or None, ts=stamp, actor=actor)
    emit_mission_changed(ws_id, mission["mission_id"], reason="compaction",
                         session_id=str(session_id or ""))
    return {"mission_id": mission["mission_id"], "distilled": True}


def sweep_inactive(conn, ws, *, now: float | None = None,
                   inactive_sec: float = ARCHIVE_AFTER_SEC,
                   actor: str = "mission-distiller") -> list[dict[str, Any]]:
    """Auto-archive auto-managed missions inactive for more than 7 days.

    Manual (pinned) missions are never auto-archived — the user owns their
    lifecycle. Locked statuses are skipped loudly in the result rows.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    stamp = time.time() if now is None else float(now)
    archived: list[dict[str, Any]] = []
    try:
        missions = mission_store.list_missions(conn)
    except Exception:  # noqa: BLE001 - projection failure means nothing to sweep
        return archived
    for mission in missions:
        meta = mission.get("meta") or {}
        if str(meta.get("status")) in ("done", "archived") and meta.get("closed_at"):
            continue
        if not meta.get("auto_managed"):
            continue
        updated = _activity_stamp(mission)
        if not updated or stamp - updated <= inactive_sec:
            continue
        row = {"mission_id": mission["mission_id"], "locked": False, "archived": False}
        try:
            mission_store.update_mission(
                conn, mission["mission_id"], status="archived",
                automatic=True, now=stamp, actor=actor)
            row["archived"] = True
            emit_mission_changed(ws_id, mission["mission_id"], reason="auto-archive",
                                 status="archived")
        except mission_store.MissionLockedError:
            row["locked"] = True
        archived.append(row)
    return archived


def sweep_workspace_lifecycle(ws) -> list[dict[str, Any]]:
    """Sweep one workspace when this host owns its automatic execution.

    Ownerless local workspaces sweep locally; owner-stamped shared workspaces
    sweep only on the stamped execution owner so archival is not multi-fired
    across a fleet. Store/setup failures propagate to the caller's per-
    workspace error isolation.
    """
    from agents_store.db import connect

    from .routine import execution_owner_allows
    from .store_domains import ensure_domains

    if not execution_owner_allows(ws):
        return []
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn)
        return sweep_inactive(conn, ws)
    finally:
        conn.close()


def sweep_mission_lifecycle(workspaces) -> dict[str, list[dict[str, Any]]]:
    """Best-effort one-shot lifecycle sweep over every supplied workspace."""
    out: dict[str, list[dict[str, Any]]] = {}
    for ws in workspaces or ():
        ws_id = str(getattr(ws, "id", "") or "")
        if not ws_id:
            continue
        try:
            rows = sweep_workspace_lifecycle(ws)
        except Exception:  # noqa: BLE001 - one workspace never stops the rest
            log.exception("mission lifecycle sweep failed for ws %s", ws_id)
            continue
        if rows:
            out[ws_id] = rows
    return out


class MissionSweeperHandle:
    def __init__(self, stop_event: threading.Event, thread: threading.Thread) -> None:
        self.stop_event = stop_event
        self.thread = thread

    def stop(self, timeout: float = 2.0) -> None:
        self.stop_event.set()
        self.thread.join(timeout=timeout)


def start_mission_sweeper(workspace_provider, *, interval_sec: float = 3600.0) -> MissionSweeperHandle:
    """Start the periodic auto-archive lifecycle worker.

    ``workspace_provider`` is re-called every pass so workspaces created after
    serve boot join the sweep without a restart. The first pass is immediate:
    an already-overdue mission must not wait another hour after boot.
    """
    stop_event = threading.Event()

    def _run() -> None:
        while not stop_event.is_set():
            try:
                workspaces = list(workspace_provider())
            except Exception:  # noqa: BLE001 - next pass retries discovery
                log.exception("mission workspace discovery failed")
                workspaces = []
            if workspaces:
                sweep_mission_lifecycle(workspaces)
            if stop_event.wait(max(0.1, float(interval_sec))):
                return

    thread = threading.Thread(target=_run, name="klanker-mission-sweep", daemon=True)
    thread.start()
    return MissionSweeperHandle(stop_event, thread)
