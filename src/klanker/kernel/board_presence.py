"""Live presence reporter: kernel/Podium turn events -> board presence.

Wave slice for ``plugin-board-live`` (challenges/plugin-board-live/entry.md):
the board side of ``verb=presence`` claims/pulses is landed; this module is
the feeder.  It maps kernel presence events (``turn.start``, ``turn.end``,
``heartbeat``, ``idle``) into board payload shapes::

    {"verb": "presence", "actor_did", "session_id", "workspace_id",
     "state", "summary", "ts"}

Discipline inherited from the board contract:

- the reporter never translates state — kernel vocabulary is passed
  verbatim; the board derives ``awaiting/wedged/dark`` itself and refuses
  those values with a 422, so they must never be emitted here.
- dispatch is fail-soft: a network error must never crash the turn loop
  that feeds this reporter.
- redundant pulses inside ``min_interval_s`` are deduped so the wire only
  carries state changes and honest heartbeats.
"""
from __future__ import annotations

import logging
import time
from typing import Any, Callable

log = logging.getLogger("klanker.kernel.board_presence")

# kernel events this reporter consumes
EVENTS = {"turn.start", "turn.end", "heartbeat", "idle"}

# event -> wire state (verbatim kernel vocabulary; never wedged/dark)
_EVENT_STATES = {
    "turn.start": "working",
    "turn.end": "idle",
    "heartbeat": "working",
    "idle": "idle",
}


def resolve_session_did(
    session_id: str,
    *,
    session_map: dict[str, str] | None = None,
    host_did: str = "",
) -> str:
    """Resolve a session id to an agent DID.

    Order: explicit session->DID map wins, then the host DID as fallback.
    Returns ``""`` when nothing resolves — an unresolved session must not
    produce a cross-DID claim (the board refuses them anyway).
    """
    sid = str(session_id or "").strip()
    if not sid:
        return ""
    if session_map:
        mapped = str(session_map.get(sid) or "").strip()
        if mapped:
            return mapped
    return str(host_did or "").strip()


class PresenceReporter:
    """Fold kernel presence events into board ``verb=presence`` payloads.

    ``post_fn(payload)`` is the outbound seam — production wires it to the
    board connector's mediated transport, tests stub it.  Exceptions from
    ``post_fn`` are swallowed (fail-soft) and counted; the reporter never
    raises into the turn loop.
    """

    def __init__(
        self,
        post_fn: Callable[[dict[str, Any]], Any],
        *,
        session_map: dict[str, str] | None = None,
        host_did: str = "",
        workspace_id: str = "",
        min_interval_s: float = 30.0,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._post_fn = post_fn
        self._session_map = dict(session_map or {})
        self._host_did = str(host_did or "").strip()
        self._workspace_id = str(workspace_id or "").strip()
        self._min_interval_s = float(min_interval_s)
        self._clock = clock
        self.post_error_count = 0
        # session_id -> (state, last_post_ts)
        self._last: dict[str, tuple[str, float]] = {}

    def note_event(
        self,
        kind: str,
        *,
        session_id: str,
        workspace_id: str = "",
        summary: str = "",
        ts: float | None = None,
    ) -> dict[str, Any] | None:
        """Handle one kernel presence event.  Returns the payload when a
        post was attempted, ``None`` when the event was deduped, unknown,
        or the session did not resolve to a DID.  Never raises."""
        try:
            if kind not in EVENTS:
                return None
            sid = str(session_id or "").strip()
            if not sid:
                return None
            did = resolve_session_did(sid, session_map=self._session_map, host_did=self._host_did)
            if not did:
                log.debug("presence event %s dropped: no DID for session %s", kind, sid)
                return None
            now = float(ts if ts is not None else self._clock())
            state = _EVENT_STATES[kind]
            if not self._should_post(sid, state, now):
                return None
            payload = {
                "verb": "presence",
                "actor_did": did,
                "session_id": sid,
                "workspace_id": str(workspace_id or self._workspace_id or "").strip(),
                "state": state,
                "summary": str(summary or ""),
                "ts": round(now, 3),
            }
            self._dispatch(payload)
            self._last[sid] = (state, now)
            return payload
        except Exception:  # noqa: BLE001 - the reporter must never crash the turn loop
            self.post_error_count += 1
            log.warning("presence reporter dropped event %r", kind, exc_info=True)
            return None

    def _should_post(self, sid: str, state: str, now: float) -> bool:
        """Dedupe/throttle: state changes always post; same-state pulses
        only post when ``min_interval_s`` has elapsed since the last one."""
        last = self._last.get(sid)
        if last is None:
            return True
        last_state, last_ts = last
        if state != last_state:
            return True
        return (now - last_ts) >= self._min_interval_s

    def _dispatch(self, payload: dict[str, Any]) -> None:
        try:
            self._post_fn(payload)
        except Exception:  # noqa: BLE001 - network failures are fail-soft
            self.post_error_count += 1
            log.warning("board presence post failed", exc_info=True)
