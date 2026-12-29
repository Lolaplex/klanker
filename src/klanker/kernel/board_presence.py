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
import queue
import threading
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


def resolve_host_did(host=None) -> str:
    """Resolve the host's device DID from local key material.

    Returns ``""`` when no device key exists — never raises, never mints or
    invents a DID.
    """
    try:
        try:
            from agents_relay.devicekeys import DEVICE_KEY_SLUG
        except Exception:  # noqa: BLE001 - slug constant moved/absent
            DEVICE_KEY_SLUG = "device"
        from agents_keys.store import load as _load_key

        _key, did, _path = _load_key(DEVICE_KEY_SLUG)
        return str(did or "").strip()
    except Exception:  # noqa: BLE001 - missing key material means no host DID
        return ""


class BoardPresenceBridge:
    """Wire kernel turn lifecycle events into board presence pulses.

    Subscribes to the kernel hub's ``turn`` topic and the turn manager's
    start hook, folding observations into a :class:`PresenceReporter`.  It
    never emits ``wedged``/``dark`` (the board derives those itself) and
    never fabricates background heartbeats — pulses are only ever triggered
    by real turn events.
    """

    def __init__(
        self,
        kernel,
        *,
        reporter: PresenceReporter | None = None,
        session_map: dict[str, str] | None = None,
        host_did: str | None = None,
        min_interval_s: float = 30.0,
        post_fn: Callable[[dict[str, Any]], Any] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._kernel = kernel
        if post_fn is None:

            def eff_post(payload: dict[str, Any]) -> Any:
                from ..board import board_call

                return board_call(
                    kernel,
                    tool="presence",
                    arguments={k: v for k, v in payload.items() if k != "verb"},
                    workspace_id=str(payload.get("workspace_id") or ""),
                    issuer="board.presence",
                )

            post_fn = eff_post
        eff_did = host_did if host_did is not None else resolve_host_did(getattr(kernel, "host", None))
        self.reporter = reporter or PresenceReporter(
            post_fn,
            session_map=session_map,
            host_did=eff_did,
            min_interval_s=min_interval_s,
            clock=clock,
        )
        self._lock = threading.Lock()
        # turn_id/operation_id -> (session_id, workspace_id); both keys index the same row
        self._turns: dict[str, tuple[str, str]] = {}
        # starts wait here for the pump: a slow board must never hold up a turn
        self._starts: queue.SimpleQueue[tuple[str, str, str]] = queue.SimpleQueue()
        self._stop = threading.Event()
        self._sub = None
        self._unsub_start = None
        self._thread = None

    def start(self) -> "BoardPresenceBridge":
        with self._lock:
            if self._thread is not None:
                return self
            self._stop.clear()
            self._unsub_start = self._kernel.turns.on_turn_started(self._on_turn_started)
            self._sub = self._kernel.hub.subscribe(["turn"])
            self._thread = threading.Thread(target=self._pump, name="klanker-board-presence", daemon=True)
            self._thread.start()
        return self

    def _on_turn_started(self, info: dict[str, Any]) -> None:
        session_id = str(info.get("session_id") or "")
        workspace_id = str(info.get("workspace_id") or "")
        row = (session_id, workspace_id)
        with self._lock:
            for key in (str(info.get("turn_id") or ""), str(info.get("operation_id") or "")):
                if key:
                    self._turns[key] = row
        self._starts.put((str(info.get("turn_id") or ""), session_id, workspace_id))

    def _report_starts(self) -> None:
        while True:
            try:
                turn_id, session_id, workspace_id = self._starts.get_nowait()
            except queue.Empty:
                return
            record = self._kernel.turns.peek(turn_id)
            if record is not None and record.get("status") != "running":
                continue  # over before its start was reported: its end is all there is to say
            self.reporter.note_event("turn.start", session_id=session_id, workspace_id=workspace_id, summary="running")

    def _lookup_turn(self, turn_id: str = "", operation_id: str = "") -> tuple[str, str]:
        with self._lock:
            for key in (turn_id, operation_id):
                if key and key in self._turns:
                    return self._turns[key]
        record = None
        if turn_id:
            try:
                record = self._kernel.turns.peek(turn_id)
            except Exception:  # noqa: BLE001 - lookup is best-effort
                record = None
        if record is None and operation_id:
            try:
                record = self._kernel.turns._find_turn({"operation_id": operation_id})
            except Exception:  # noqa: BLE001 - lookup is best-effort
                record = None
        if isinstance(record, dict):
            return (str(record.get("session_id") or ""), str(record.get("workspace_id") or ""))
        return ("", "")

    def _handle_event(self, event: dict[str, Any]) -> None:
        if not isinstance(event, dict):
            return
        frame = str(event.get("event") or "")
        if frame == "baseline":
            # Never fabricate activity for turns that predate this bridge.
            return
        if str(event.get("topic") or "") != "turn":
            return
        if frame == "delta":
            payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
            session_id, workspace_id = self._lookup_turn(
                str(payload.get("turn_id") or ""), str(payload.get("operation_id") or "")
            )
            if session_id:
                self.reporter.note_event(
                    "heartbeat",
                    session_id=session_id,
                    workspace_id=workspace_id,
                    summary=str(payload.get("kind") or "activity"),
                )
        elif frame == "terminal" and str(event.get("kind") or "") == "turn_end":
            result = event.get("result") if isinstance(event.get("result"), dict) else {}
            operation_id = str(event.get("operation_id") or "")
            turn_id = str(result.get("turn_id") or "")
            session_id, workspace_id = self._lookup_turn(turn_id, operation_id)
            with self._lock:
                self._turns.pop(turn_id, None)
                self._turns.pop(operation_id, None)
            if session_id:
                self.reporter.note_event(
                    "turn.end", session_id=session_id, workspace_id=workspace_id, summary="idle"
                )

    def _pump(self) -> None:
        while not self._stop.is_set():
            event = None
            try:
                event = self._sub.next_event(timeout_ms=250)
            except TimeoutError:
                pass
            except RuntimeError:
                break
            except Exception:  # noqa: BLE001 - pump must survive odd frames
                continue
            try:
                self._report_starts()
                if event is not None:
                    self._handle_event(event)
            except Exception:  # noqa: BLE001 - one bad event never kills the pump
                log.warning("board presence bridge dropped event", exc_info=True)

    def close(self) -> None:
        with self._lock:
            if self._thread is None and self._sub is None and self._unsub_start is None:
                return
            self._stop.set()
            unsub, sub, thread = self._unsub_start, self._sub, self._thread
            self._unsub_start = None
            self._sub = None
            self._thread = None
        if unsub is not None:
            try:
                unsub()
            except Exception:  # noqa: BLE001 - close is idempotent/fail-soft
                pass
        if sub is not None:
            try:
                sub.close()
            except Exception:  # noqa: BLE001
                pass
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=2.0)
