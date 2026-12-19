"""Deterministic-first mission grouping (klanker MISSION-2).

Missions are the durable curated project layer. The router decides —
deterministically, never model-guessed — whether one conversation event
belongs to a mission at all, and if so which one:

- Throwaway Q&A (one-shot questions, no artifact, no task, no follow-up
  chain) never mints a mission.
- A background delegation/task always attaches to a mission (auto-create
  when none exists yet).
- More than two connected turns in one session, or a produced artifact,
  promotes the session into a mission.
- An explicit pin always wins over every heuristic.

Grouping is store-first: once a session/conversation is linked to a
mission, later events attach there through the link projection, so the
in-memory turn counter is only ever needed for the pre-mission tail.
"""
from __future__ import annotations

import time
import uuid
from typing import Any

from agents_store import mission_store

# Connected-turn promotion threshold: strictly more than two turns in one
# session inside the window means the conversation stopped being Q&A.
PROMOTE_TURN_COUNT = 2
TURN_WINDOW_SEC = 6 * 3600

# (ws_id, session_id) -> [timestamps]; process-local, pre-mission only.
_TURN_CHAIN: dict[tuple[str, str], list[float]] = {}


def _now(now: float | None) -> float:
    return time.time() if now is None else float(now)


def reset_turn_chains() -> None:
    """Test hook: drop every in-memory pre-mission turn counter."""
    _TURN_CHAIN.clear()


def record_turn(ws_id: str, session_id: str, *, now: float | None = None) -> int:
    """Count one connected turn; returns the live chain length."""
    key = (str(ws_id), str(session_id))
    stamp = _now(now)
    chain = [t for t in _TURN_CHAIN.get(key, []) if stamp - t <= TURN_WINDOW_SEC]
    chain.append(stamp)
    _TURN_CHAIN[key] = chain
    return len(chain)


def chain_length(ws_id: str, session_id: str, *, now: float | None = None) -> int:
    stamp = _now(now)
    chain = [t for t in _TURN_CHAIN.get((str(ws_id), str(session_id)), []) if stamp - t <= TURN_WINDOW_SEC]
    return len(chain)


def _title_from(text: str, fallback: str = "mission") -> str:
    first = " ".join(str(text or "").strip().splitlines()[0].split()) if str(text or "").strip() else ""
    if not first:
        return fallback
    return (first[:72] + "…") if len(first) > 73 else first


def mission_for_ref(conn, ref: str, *, kind: str = "task") -> dict | None:
    """First live mission already linking ``ref`` (session/conversation/task)."""
    ref = str(ref or "").strip()
    if not ref:
        return None
    try:
        for mission in mission_store.list_missions(conn):
            if mission["meta"].get("dismissed"):
                continue
            for link in mission.get("links") or []:
                if str(link.get("kind") or "") == kind and str(link.get("ref") or "") == ref:
                    return mission
    except Exception:  # noqa: BLE001 - projection failure means ungrouped
        return None
    return None


def mission_for_session(conn, session_id: str) -> dict | None:
    return mission_for_ref(conn, session_id, kind="task")


def route_event(
    conn,
    ws,
    *,
    text: str = "",
    session_id: str = "",
    task_ref: str = "",
    artifact: bool = False,
    delegation: bool = False,
    pinned: bool = False,
    now: float | None = None,
    record: bool = True,
    actor: str = "mission-router",
) -> dict[str, Any]:
    """Group one conversation event; returns the routing decision.

    Decision shape: ``{"mission_id": str|None, "created": bool,
    "attached": bool, "reason": str}``. ``mission_id=None`` means throwaway
    Q&A — no mission row is ever minted for it.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    stamp = _now(now)
    session_id = str(session_id or "").strip()
    task_ref = str(task_ref or "").strip()
    ref = task_ref or session_id

    # 1. Store-first grouping: a linked session/task keeps its mission.
    if ref:
        existing = mission_for_ref(conn, ref)
        if existing is not None:
            return {
                "mission_id": existing["mission_id"],
                "created": False,
                "attached": True,
                "reason": "existing-link",
            }

    turns = record_turn(ws_id, session_id or ref or uuid.uuid4().hex, now=stamp) if record else 0

    promote = False
    reason = "throwaway"
    if pinned:
        promote, reason = True, "pinned"
    elif delegation or task_ref:
        promote, reason = True, "delegation" if delegation else "background-task"
    elif artifact:
        promote, reason = True, "artifact"
    elif session_id and turns > PROMOTE_TURN_COUNT:
        promote, reason = True, "connected-turns"

    if not promote:
        return {"mission_id": None, "created": False, "attached": False, "reason": reason}

    mission = mission_store.create_mission(
        conn,
        title=_title_from(text, fallback=f"mission {ref or 'session'}"),
        goal=str(text or "")[:500],
        workspace_id=ws_id,
        auto_managed=not pinned,
        now=stamp,
        actor=actor,
    )
    mission_id = str(mission["mission_id"])
    if ref:
        mission_store.add_link(conn, mission_id, kind="task", ref=ref, actor=actor)
    return {"mission_id": mission_id, "created": True, "attached": bool(ref), "reason": reason}


def attach_ref(conn, mission_id: str, ref: str, *, kind: str = "task",
               actor: str = "mission-router") -> dict:
    """Attach one task/artifact/evidence ref to a mission, dedupe-safe."""
    mission = mission_store.get_mission(conn, mission_id)
    if mission is None:
        raise mission_store.MissionNotFound(f"mission not found: {mission_id}")
    for link in mission.get("links") or []:
        if str(link.get("kind") or "") == str(kind) and str(link.get("ref") or "") == str(ref):
            return {"updated": False, "mission_id": mission["mission_id"], "link": link}
    return mission_store.add_link(conn, mission_id, kind=kind, ref=ref, actor=actor)
