"""Operator-visible chats and approvals waiting for the person."""
from __future__ import annotations

import time
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from agents_store import needsyou_store
from agents_store.db import connect

from .store_domains import ensure_domains

_BASE_URL = ""
_TOKEN = ""
_RETRY_FAILED = (
    "[resume] The last answer broke off. Check what is already done, do not "
    "repeat it, and finish the open request."
)

# What nobody answered for two weeks is history, not a waiting question.
_FORGET_SEC = 14 * 86400


def set_local_api(base_url: str, token: str) -> None:
    """Remember how this serve process reaches its own relay."""
    global _BASE_URL, _TOKEN
    _BASE_URL = str(base_url or "")
    _TOKEN = str(token or "")


def _workspaces(host, wanted: str = "") -> list:
    try:
        rows = list(host.list_workspaces())
    except Exception:  # noqa: BLE001 - enumeration failure is an empty set
        return []
    wanted = str(wanted or "").strip()
    return [ws for ws in rows if not wanted or str(ws.id) == wanted]


def _iso_time(value: Any) -> str:
    if isinstance(value, (int, float)) and value:
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(float(value)))
    return str(value or "")


def _approval_entries(host, workspace: str) -> list[dict]:
    try:
        from agents_relay import approvals

        rows = approvals.pending_rows(
            Path(host.run) / "approvals", workspace=str(workspace or ""))
    except Exception:  # noqa: BLE001 - approvals are absent before the first ask
        return []
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        if str(row.get("status") or "pending") not in ("pending", "open"):
            continue
        ident = str(row.get("id") or "").strip()
        if not ident:
            continue
        request = row.get("request") if isinstance(row.get("request"), dict) else {}
        title = str(
            row.get("summary") or row.get("tool")
            or request.get("summary") or request.get("tool") or "")
        out.append({
            "id": f"approval:{ident}",
            "type": "approval",
            "approval_id": ident,
            "title": title,
            "session": str(row.get("session") or ""),
            "workspace": str(row.get("workspace") or ""),
            "created_at": _iso_time(row.get("created_at")),
            "status": "open",
        })
    return out


def _open_store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _dismissed_items(ws) -> set[str]:
    conn = None
    try:
        conn = _open_store(ws)
        rows = needsyou_store.list_items(conn, include_resolved=True)
        return {str(row.get("id") or "") for row in rows
                if str(row.get("id") or "").startswith("seen:")}
    except Exception:  # noqa: BLE001 - no store means no dismissals
        return set()
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def _active_pairs() -> set[tuple[str, str]]:
    try:
        from agents_relay import web

        return {(str(ws), str(sid)) for ws, sid in web.active_sessions()}
    except Exception:  # noqa: BLE001 - no relay web plane in embedded tests
        return set()


def _is_delegate(session: str, meta: dict) -> bool:
    return (
        str(session).startswith(("ses_dlg_", "delegation:", "a2a-"))
        or str(meta.get("channel") or "") == "delegate"
        or str(meta.get("origin_channel") or "") == "delegate"
    )


def _chat_entries(host, workspace: str) -> list[dict]:
    try:
        from agents_relay.storeproj import synced_sessions
    except Exception:  # noqa: BLE001
        return []
    from .interrupted_turns import waiting_until

    active = _active_pairs()
    now = time.time()
    out: list[dict] = []
    for ws in _workspaces(host, workspace):
        ws_id = str(ws.id)
        dismissed = _dismissed_items(ws)
        try:
            live = synced_sessions(ws).get("live") or {}
        except Exception:  # noqa: BLE001 - one bad projection never hides the rest
            continue
        for sid, meta in live.items():
            sid = str(sid)
            if not isinstance(meta, dict):
                continue
            end = meta.get("ended") if isinstance(meta.get("ended"), dict) else {}
            ended_at = str(meta.get("ended_at") or "")
            if not end or now - _epoch(ended_at) > _FORGET_SEC:
                continue
            if _is_delegate(sid, meta):
                continue
            if (ws_id, sid) in active:
                continue
            if str(end.get("kind") or "") == "limit" and waiting_until(ws, sid) > now:
                continue
            if f"seen:{sid}:{ended_at}" in dismissed:
                continue
            options = end.get("options") if isinstance(end.get("options"), list) else []
            out.append({
                "id": f"chat:{ws_id}:{sid}",
                "type": str(end.get("kind") or ""),
                "title": str(meta.get("title") or ""),
                "text": str(end.get("text") or ""),
                "options": [str(option) for option in options],
                "session": sid,
                "persona": str(meta.get("persona") or ""),
                "workspace": ws_id,
                "created_at": ended_at,
                "status": "open",
            })
    return out


def entries(host, workspace: str = "") -> list[dict]:
    """Open approvals plus chats whose last message needs the person."""
    wanted = str(workspace or "").strip()
    rows = _approval_entries(host, wanted) + _chat_entries(host, wanted)
    rows.sort(key=lambda row: str(row.get("created_at") or ""))
    return rows


def dismiss(ws, conn, session: str, ended_at: str) -> dict:
    """Sync a dismissal marker for exactly this ended chat state."""
    item_id = f"seen:{session}:{ended_at}"
    item = needsyou_store.get_item(conn, item_id)
    if item is None:
        item = needsyou_store.create_item(
            conn,
            type="decision",
            title=f"Seen chat {session}",
            item_id=item_id,
            actor="waiting",
        )
    if str(item.get("status") or "") != "resolved":
        item = needsyou_store.resolve_item(
            conn, item_id, action="reject", note="seen", actor="operator")
    _clear_notice(session)
    return item


def _clear_notice(session: str) -> None:
    """The bell keeps no entry of a chat that waits no longer."""
    try:
        from agents_relay import notifications
    except ImportError:  # relay notification plane absent
        return
    for notif_type in ("question", "failure"):
        try:
            notifications.resolve_by_ref(None, session, notif_type=notif_type)
        except Exception:  # noqa: BLE001 - resolution is best-effort
            pass


def _workspace(host, ws_id: str):
    for ws in _workspaces(host, ws_id):
        return ws
    return None


def _epoch(ts: str) -> float:
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError, OverflowError):
        return 0.0


def _session_meta(ws, sid: str) -> dict:
    try:
        from agents_relay.storeproj import synced_sessions

        row = (synced_sessions(ws).get("live") or {}).get(sid) or {}
        return row if isinstance(row, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def announce(ws_id: str, rows: list[tuple[str, str, str, dict]]) -> None:
    """Notify for newly ended turns and resolve notifications users answered."""
    try:
        from agents_relay import notifications
        from agents_workspace import Host

        host = Host.from_env()
    except Exception:  # noqa: BLE001 - relay notification plane absent
        return
    latest: dict[str, tuple[str, str, dict]] = {}
    try:
        for row in rows or []:
            try:
                sid, ts, role, end = row
            except (TypeError, ValueError):
                continue
            sid, ts, role = str(sid), str(ts), str(role)
            if not sid:
                continue
            if role == "user":
                _clear_notice(sid)
            if role in ("user", "assistant"):
                current = latest.get(sid)
                if current is None or ts >= current[0]:
                    latest[sid] = (ts, role, end if isinstance(end, dict) else {})
        ws = _workspace(host, str(ws_id))
        now = time.time()
        for sid, (ts, role, end) in latest.items():
            if role != "assistant" or not end:
                continue
            if now - _epoch(ts) > 600:
                continue
            meta = _session_meta(ws, sid) if ws is not None else {}
            if _is_delegate(sid, meta):
                continue
            kind = str(end.get("kind") or "")
            if kind == "limit" and ws is not None:
                try:
                    from .interrupted_turns import waiting_until

                    if waiting_until(ws, sid) > now:
                        continue
                except Exception:  # noqa: BLE001
                    pass
            title = str(meta.get("title") or "")
            if not title:
                title = {"question": "Question", "limit": "Usage limit"}.get(kind, "Turn failed")
            persona = str(meta.get("persona") or getattr(ws, "default_persona", "") or "default")
            try:
                notifications.emit_notification(
                    None,
                    type="question" if kind == "question" else "failure",
                    title=title,
                    body=str(end.get("text") or ""),
                    workspace=str(ws_id),
                    session=sid,
                    persona=persona,
                    # A tapped push opens this address: the chat, not the start page.
                    url="/?" + urlencode({"workspace": ws_id, "persona": persona, "session": sid}),
                    ref_id=sid,
                    dedupe_key=f"waiting:{sid}:{ts}",
                    skip_channels={"telegram", "discord"},
                )
            except Exception:  # noqa: BLE001 - one notification never blocks projection
                pass
    except Exception:  # noqa: BLE001 - notification is never a projection failure
        pass


def _last_model(ws, session: str) -> dict[str, str]:
    """Provider and model of the newest answer in the chat; empty when unknown."""
    from agents_traces.store import TraceStore

    newest, picks = "", {}
    for ev in TraceStore(traces_dir=Path(ws.traces)).iter_events(session_id=session):
        meta = getattr(ev, "metadata", None) or {}
        if getattr(ev, "type", "") != "message" or meta.get("role") != "assistant" or not meta.get("provider"):
            continue
        if str(ev.ts) >= newest:
            newest = str(ev.ts)
            picks = {key: str(meta[key]) for key in ("provider", "model") if meta.get(key)}
    return picks


def answer(host, ws, session: str, text: str) -> int:
    """Start a turn in ``session``; HTTP status, 0 when not configured."""
    del host  # the synced row already carries the per-chat turn fields
    if not _BASE_URL:
        return 0
    try:
        from agents_relay.storeproj import synced_sessions

        from . import job_results

        sid = str(session)
        meta = (synced_sessions(ws).get("live") or {}).get(sid) or {}
        origin = {
            "session": sid,
            "workspace": str(ws.id),
            **_last_model(ws, sid),
        }
        persona = str(meta.get("persona") or "") if isinstance(meta, dict) else ""
        if persona:
            origin["persona"] = persona
        return int(job_results._send(origin, str(text or ""), _BASE_URL, _TOKEN))
    except Exception:  # noqa: BLE001 - HTTP send failures read as unreachable
        return 0
