"""Persona-to-persona (a2a) shared conversation rooms and lead-worker team orchestration.

Stdlib only. No harness internals.

- ``a2a_conversation_key`` mints a stable, order-independent conversation key
  for a persona pair so every turn in both directions resolves to one shared
  ``ses_*`` session.
- ``A2ARoomStore`` keeps the shared thread: both personas see each other's
  prior turns, each carrying ``msg_user_name`` for its sender.
- ``TeamOrchestrator`` decomposes one goal into >=2 child sessions with
  explicit parent/child trace linkage, collects handoff results, and joins
  them into one lead outcome. Parallel sessions that never exchange results
  fail loud with ``TeamNoExchangeError``.
"""

from __future__ import annotations

import hashlib
import logging
import time
import uuid
from pathlib import Path
from typing import Callable, Dict, List, Optional

log = logging.getLogger(__name__)


def a2a_conversation_key(persona_a: str, persona_b: str) -> str:
    """Canonical order-independent conversation key for a persona pair."""
    a, b = sorted([persona_a.strip(), persona_b.strip()])
    return f"a2a:{a}:{b}"


def _session_id_for_key(conversation_key: str) -> str:
    digest = hashlib.sha256(conversation_key.encode("utf-8")).hexdigest()
    return f"ses_{digest[:24]}"


def resolve_a2a_room_session(ws, persona_a: str, persona_b: str, *, workspace_id: str = "") -> tuple[str, str]:
    """Return ``(conversation_key, session_id)`` for a persona pair in ``ws``.

    Reuses any existing ``ses_*`` bound to ``conversation_key`` in the
    workspace SessionStore regardless of which persona spoke first;
    otherwise returns the canonical ``ses_<hash>`` of workspace and pair, so
    turns in both directions always land in one shared room session and the
    same pair in another workspace gets a session of its own.
    """
    key = a2a_conversation_key(persona_a, persona_b)
    if ws is not None:
        try:
            from agents_traces.identity import SessionStore

            existing = [
                rec
                for rec in SessionStore(ws).list()
                if rec.conversation == key and str(rec.id or "").startswith("ses_")
            ]
            if existing:
                rec = max(existing, key=lambda r: (r.last_active or r.created_at, r.id))
                return key, rec.id
        except Exception:
            pass
    owner = workspace_id or str(getattr(ws, "id", "") or "")
    return key, _session_id_for_key(f"{owner}:{key}")


class A2ARoomStore:
    """Maps a conversation key to one stable session id and its shared thread."""

    def __init__(self, clock: Callable[[], float] = time.time) -> None:
        self._clock = clock
        self._sessions: Dict[str, str] = {}
        self._threads: Dict[str, List[dict]] = {}

    def resolve_session(self, persona_a: str, persona_b: str) -> str:
        """One stable ``ses_*`` per conversation key, minted on first use."""
        key = a2a_conversation_key(persona_a, persona_b)
        if key not in self._sessions:
            self._sessions[key] = _session_id_for_key(key)
            self._threads[key] = []
        return self._sessions[key]

    def append_turn(self, sender: str, recipient: str, text: str) -> dict:
        """Record one turn into the shared thread of the sender/recipient room."""
        key = a2a_conversation_key(sender, recipient)
        session_id = self.resolve_session(sender, recipient)
        turn = {
            "session_id": session_id,
            "conversation_key": key,
            "sender": sender,
            "recipient": recipient,
            "text": text,
            "msg_user_name": sender,
            "ts": self._clock(),
        }
        self._threads[key].append(turn)
        return turn

    def history(self, persona_a: str, persona_b: str) -> List[dict]:
        """Full shared thread — both personas see each other's prior turns."""
        key = a2a_conversation_key(persona_a, persona_b)
        return list(self._threads.get(key, []))


class TeamNoExchangeError(RuntimeError):
    """Parallel child sessions never exchanged results — oracle says no."""


def team_spawn_record(
    *,
    parent_session_id: str,
    child_session_id: str,
    task: str,
    task_id: str = "",
    mission_id: str = "",
    specialist: str = "",
) -> dict:
    """Canonical ``team:spawn`` trace record (pure builder)."""
    record = {
        "kind": "team:spawn",
        "parent_session_id": parent_session_id,
        "child_session_id": child_session_id,
        "task": task,
    }
    if task_id:
        record["task_id"] = task_id
    if mission_id:
        record["mission_id"] = mission_id
    if specialist:
        record["specialist"] = specialist
    return record


def team_handoff_record(
    *,
    parent_session_id: str,
    child_session_id: str,
    result: str,
    task_id: str = "",
    mission_id: str = "",
    specialist: str = "",
    status: str = "",
) -> dict:
    """Canonical ``team:handoff`` trace record (pure builder)."""
    record = {
        "kind": "team:handoff",
        "parent_session_id": parent_session_id,
        "child_session_id": child_session_id,
        "result": result,
    }
    if task_id:
        record["task_id"] = task_id
    if mission_id:
        record["mission_id"] = mission_id
    if specialist:
        record["specialist"] = specialist
    if status:
        record["status"] = status
    return record


def team_join_record(
    *,
    parent_session_id: str,
    exchanged: int,
    child_session_ids: Optional[List[str]] = None,
    wave: Optional[int] = None,
    mission_ids: Optional[List[str]] = None,
) -> dict:
    """Canonical ``team:join`` trace record (pure builder)."""
    record = {
        "kind": "team:join",
        "parent_session_id": parent_session_id,
        "child_session_id": None,
        "exchanged": int(exchanged),
    }
    if child_session_ids is not None:
        record["child_session_ids"] = list(child_session_ids)
    if wave is not None:
        record["wave"] = wave
    if mission_ids is not None:
        record["mission_ids"] = list(mission_ids)
    return record


def _traces_dir_for(ws, session_id: str):
    """Resolve the traces directory for a workspace/session."""
    try:
        from agents_relay.temporary import traces_dir

        return traces_dir(ws, session_id)
    except Exception:
        return getattr(ws, "traces", None) or (Path(ws.dir) / "traces")


def record_team_event(ws, session_id: str, record: dict) -> bool:
    """Append one team trace record to the session's TraceStore.

    Never raises — a tracing failure must not break execution.
    """
    if ws is None or not session_id:
        return False
    try:
        from agents_traces.models import TraceEvent
        from agents_traces.store import TraceStore

        store = TraceStore(_traces_dir_for(ws, session_id))
        store.append(
            TraceEvent(session=str(session_id), type="team", metadata=dict(record))
        )
        return True
    except Exception as exc:  # noqa: BLE001 - tracing must never break execution
        log.debug("record_team_event failed for %s: %s", session_id, exc)
        return False


def record_team_spawn(
    ws,
    *,
    parent_session_id: str,
    child_session_id: str,
    task: str,
    task_id: str = "",
    mission_id: str = "",
    specialist: str = "",
    origin_ws=None,
) -> dict:
    """Build a ``team:spawn`` record and emit it to child and lead sessions."""
    record = team_spawn_record(
        parent_session_id=parent_session_id,
        child_session_id=child_session_id,
        task=task,
        task_id=task_id,
        mission_id=mission_id,
        specialist=specialist,
    )
    record_team_event(ws, child_session_id, record)
    if parent_session_id:
        record_team_event(origin_ws or ws, parent_session_id, record)
    return record


def record_team_join(
    origin_ws,
    *,
    parent_session_id: str,
    handoffs: List[dict],
    wave: int = 1,
) -> Optional[dict]:
    """Emit handoff records plus one join record for exchanged results.

    Zero exchange means no join event at all — returns ``None``.
    """
    exchanged_items = [
        item
        for item in handoffs
        if str(item.get("result") or "").strip()
    ]
    if not exchanged_items:
        return None

    child_session_ids: List[str] = []
    mission_ids = set()
    for item in exchanged_items:
        handoff = team_handoff_record(
            parent_session_id=parent_session_id,
            child_session_id=item.get("child_session_id", ""),
            result=item["result"],
            task_id=item.get("task_id", ""),
            mission_id=item.get("mission_id", ""),
            specialist=item.get("specialist", ""),
            status=item.get("status", ""),
        )
        record_team_event(origin_ws, parent_session_id, handoff)
        child_session_id = item.get("child_session_id", "")
        if child_session_id:
            record_team_event(item.get("ws") or origin_ws, child_session_id, handoff)
            child_session_ids.append(child_session_id)
        if item.get("mission_id"):
            mission_ids.add(item["mission_id"])

    join = team_join_record(
        parent_session_id=parent_session_id,
        exchanged=len(exchanged_items),
        child_session_ids=child_session_ids,
        wave=wave,
        mission_ids=sorted(mission_ids),
    )
    record_team_event(origin_ws, parent_session_id, join)
    return join


class TeamOrchestrator:
    """Lead session spawning child sessions with explicit trace linkage.

    Child workers are callables ``(task: str) -> str``. Each child runs in its
    own session id, linked to the lead via a trace record carrying both
    ``parent_session_id`` and ``child_session_id``. Results are handed back to
    the lead and joined into one outcome. If no child produced a result (zero
    exchange), ``TeamNoExchangeError`` is raised — parallel sessions that
    never exchange fail the oracle.
    """

    def __init__(self, lead_session_id: Optional[str] = None) -> None:
        self.lead_session_id = lead_session_id or f"ses_{uuid.uuid4().hex[:24]}"
        self.trace_records: List[dict] = []

    def spawn_child(self, task: str) -> str:
        """Mint a child session id and record explicit parent/child linkage."""
        child_id = f"ses_{uuid.uuid4().hex[:24]}"
        self.trace_records.append(team_spawn_record(
            parent_session_id=self.lead_session_id,
            child_session_id=child_id,
            task=task,
        ))
        return child_id

    def run(
        self,
        goal: str,
        subtasks: List[str],
        workers: List[Callable[[str], Optional[str]]],
    ) -> dict:
        """Execute subtasks across child sessions and join results.

        ``workers[i]`` executes ``subtasks[i]`` in a fresh child session.
        A worker returning ``None`` means its child produced no handoff
        result. If every child returned nothing — zero exchanged results —
        raise ``TeamNoExchangeError``.
        """
        if len(subtasks) != len(workers):
            raise ValueError("subtasks and workers must be the same length")
        if len(subtasks) < 2:
            raise ValueError("a team requires at least two child subtasks")

        child_results: List[dict] = []
        exchanged = 0
        for task, worker in zip(subtasks, workers):
            child_id = self.spawn_child(task)
            result = worker(task)
            if result is not None:
                exchanged += 1
                self.trace_records.append(team_handoff_record(
                    parent_session_id=self.lead_session_id,
                    child_session_id=child_id,
                    result=result,
                ))
                child_results.append({
                    "child_session_id": child_id,
                    "task": task,
                    "result": result,
                })

        if exchanged == 0:
            raise TeamNoExchangeError(
                f"goal {goal!r}: child sessions never exchanged results"
            )

        outcome = {
            "goal": goal,
            "lead_session_id": self.lead_session_id,
            "child_results": child_results,
            "joined": "\n".join(r["result"] for r in child_results),
        }
        self.trace_records.append(team_join_record(
            parent_session_id=self.lead_session_id,
            exchanged=exchanged,
        ))
        return outcome
