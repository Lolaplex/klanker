"""Session branching: fork an existing trace session into a new session id.

The append-only store stays append-only — a fork re-appends the source
session's events under a fresh id. The original history is never rewritten,
so exploratory branches cannot falsify the parent thread.
"""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
from pathlib import Path
from typing import TYPE_CHECKING, Callable

if TYPE_CHECKING:
    from agents_traces.models import TraceEvent

log = logging.getLogger("klanker")

#: Left in the original chat. The web client translates this exact text.
BRANCH_NOTE = ("Part of this chat was written on another computer without "
               "contact. It is now a chat of its own, marked with \u21b3.")


def fork_session(
    source: str,
    new_id: str = "",
    *,
    ws=None,
    traces_dir: Path | None = None,
    through_message: int | None = None,
    keep: Callable[[TraceEvent], bool] | None = None,
) -> str:
    """Copy the history of ``source`` into a new session id. Returns it.

    With ``ws`` the copy includes messages that were written on another
    device: those exist here only as synced rows, never as trace events.
    """
    from agents_traces.store import TraceStore

    source = (source or "").strip()
    if not source:
        raise ValueError("source session id is required")
    cand = (new_id or "").strip()
    if cand:
        from .session import validate_session_id

        cand = validate_session_id(cand)
    if ws is not None and traces_dir is None:
        traces_dir = Path(ws.traces)
    store = TraceStore(traces_dir) if traces_dir is not None else TraceStore()
    events = store.get_events_for_session(source)
    if ws is not None:
        events = _with_synced_messages(ws, source, events)
    if not events:
        raise ValueError(f"unknown or empty session: {source}")
    if through_message is not None:
        if isinstance(through_message, bool) or not isinstance(through_message, int) or through_message < 1:
            raise ValueError("through_message must be a positive message index")
        seen = 0
        cut = 0
        for idx, event in enumerate(events):
            meta = getattr(event, "metadata", None) or {}
            if getattr(event, "type", "") == "message" and (meta.get("content") or getattr(event, "result", "")):
                seen += 1
                if seen == through_message:
                    cut = idx + 1
                    break
        if not cut:
            raise ValueError("through_message exceeds the session history")
        events = events[:cut]
    if keep is not None:
        events = [event for event in events if keep(event)]
    sid = cand or f"ses_fork_{secrets.token_hex(4)}"

    def key(event) -> tuple:
        return (event.ts, event.type,
                json.dumps(event.metadata or {}, sort_keys=True, default=str))

    # A copy that a crash cut short is finished, not repeated.
    copied = {key(e) for e in store.get_events_for_session(sid)} if cand else ()
    for event in events:
        if key(event) in copied:
            continue
        event.session = sid
        if event.transport == "replicated":
            event.transport = "local"  # the copy is this device's own
        store.append(event)
    return sid


def _with_synced_messages(ws, source: str, events: list) -> list:
    """``events`` merged with synced messages, minus deleted ones."""
    from agents_relay.storeproj import union_events
    from agents_traces.models import TraceEvent

    scope = "workspace" if ws.is_syncable() else "none"
    out = []
    for row in union_events(ws, source, [event.to_dict() for event in events]):
        event = TraceEvent.from_dict(row)
        if row.get("origin") == "store":
            event.origin_class = "first_party"
            event.sync_scope = scope
        out.append(event)
    return out


def branch_diverged(conn, ws, session_id: str, *,
                    node: str) -> tuple[str, str]:
    """Move messages written here after another device took the chat over.

    Both devices then have a clean history: the chat goes on at its new
    owner, and what was written here meanwhile becomes a chat of its own.
    Messages from before the takeover stay: this device owned the chat then.
    Call it once no turn runs here, so that the last answer moves too.
    Returns (new session id, title of the original) or two empty strings.
    """
    from .msgsync import (_fresh_ord, _ms, _refresh_session, actor, ingest,
                          next_seq, project_event, project_traces,
                          session_messages)
    from .remote_dispatch import _fleet_route, _lease_holder, _own_device_ids
    from .session import bind_session

    row = conn.execute(
        "SELECT c.v, MAX(d.ord) FROM v_current c JOIN datom d"
        " ON d.e = c.e AND d.a = c.a AND d.v = c.v"
        " WHERE c.e = ? AND c.a = 'session:host' GROUP BY c.v",
        (f"session:{session_id}",)).fetchone()
    if row is None or (_fleet_route(row[0]) or row[0]) in _own_device_ids():
        return "", ""
    since = int(str(row[1]).split(".", 1)[0])
    project_traces(conn, ws.dir, traces_dir=ws.traces, node=node,
                   ws_id=str(ws.id))
    late = [m for m in session_messages(conn, session_id)
            if (_ms(str(m.get("ts") or "")) or 0) > since
            and m.get("text") != BRANCH_NOTE]
    mine = [m for m in late if m.get("host") == node]
    if not mine:
        return "", ""
    theirs = {(m.get("ts"), m.get("role")) for m in late
              if m.get("host") != node}
    title = str(next((v for (v,) in conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'session:title'",
        (f"session:{session_id}",))), "") or session_id)
    # The same takeover always yields the same id, so a retry after a crash
    # finishes the branch instead of making another one.
    key = f"{session_id}|{row[1]}|{node}".encode()
    sid = f"ses_fork_{hashlib.sha256(key).hexdigest()[:12]}"
    fork_session(
        session_id, sid, ws=ws,
        keep=lambda e: e.type != "message"
        or (e.ts, str((e.metadata or {}).get("role") or "")) not in theirs)
    project_traces(conn, ws.dir, traces_dir=ws.traces, node=node,
                   ws_id=str(ws.id))
    bind_session(conn, sid, _lease_holder(), node=node)
    origin = actor("proj", node, session_id)
    ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node),
           [(m["e"], "msg:deleted", "true", True) for m in mine])
    from agents_traces.models import TraceEvent

    project_event(conn, node, TraceEvent(
        ts=str(mine[0]["ts"]), session=session_id, type="message",
        metadata={"role": "system", "content": BRANCH_NOTE}))
    _refresh_session(conn, session_id, node)
    return sid, title


def announce_branch(ws, sid: str, title: str) -> None:
    from agents_relay.workspaces import set_session_title

    from .notifsync import emit_klanker_notification

    name = f"\u21b3 {title}"[:160]
    try:
        set_session_title(ws, sid, name)
        emit_klanker_notification(
            type="chat.branched", title=name, workspace=str(ws.id),
            session=sid, dedupe_key=sid, source="sync",
            body="This chat went on on two computers. "
                 "What was written on this one is now a chat of its own.")
    except Exception:  # noqa: BLE001 - the branch itself already exists
        log.warning("session %s: branch notice failed", sid, exc_info=True)
