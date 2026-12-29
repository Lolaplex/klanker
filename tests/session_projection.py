"""Write the messages of one chat into a store, as the sync does event by event."""
from pathlib import Path

from klanker.msgsync import _refresh_session, ensure_domain, local_node_id, project_event


def project_session(conn, ws_dir, session_id, events, *, node=None, traces_dir=None):
    ensure_domain(conn)
    node = node or local_node_id()
    stats = {"projected": 0, "skipped": 0}
    evs = sorted(
        (e for e in events
         if getattr(e, "type", "") in ("message", "frame", "memory_context")
         and str(getattr(e, "session", session_id) or session_id) == session_id),
        key=lambda e: getattr(e, "ts", "") or "")
    for ev in evs:
        if not getattr(ev, "session", None):
            try:
                ev.session = session_id
            except AttributeError:
                pass
        stats[project_event(conn, node, ev, traces_dir=traces_dir, ws_id=Path(ws_dir).name)] += 1
    _refresh_session(conn, session_id, node)
    return stats
