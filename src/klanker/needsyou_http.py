"""Unified operator HTTP surface for the "Needs You" queue (klanker#396).

Routes:

- ``GET  /v1/needs-you?status=&workspace=&type=`` — store items plus live
  waiting approvals/chats across host workspaces, with currently running chats
  under ``working``
- ``POST /v1/needs-you/<id>/approve`` — resolve a store item with approve (+ optional ``note``)
- ``POST /v1/needs-you/<id>/reject`` — resolve a store item with reject (+ optional ``note``)
- ``POST /v1/needs-you/<id>/snooze`` — snooze a store item (not a resolution)
- ``POST /v1/needs-you/<id>/reply`` — store item: resolve with a reply note;
  ``chat:`` item: send the note as the person's answer into that chat
- ``POST /v1/needs-you/<id>/retry`` — restart an interrupted ``chat:`` turn
- ``POST /v1/needs-you/<id>/dismiss`` — dismiss exactly the current ``chat:`` end state

Items live in per-workspace stores; the id lookup scans host workspaces so an
item id resolves without knowing its workspace — same rule as ``/v1/missions``.
Resolving an item auto-unblocks the linked mission when the human approved a
budget escalation: the mission's ``mission:budget`` blob has ``paused`` and
``paused_reason`` cleared so the orchestrator can resume it. Rejections leave
the mission paused — the human decided the spend was not justified. Auth is
the shared operator edge; device tokens never reach this surface.
"""
from __future__ import annotations

import urllib.parse
from typing import Any

from agents_store import needsyou_store
from agents_store.db import connect

from .store_domains import ensure_domains

ACTIONS = ("approve", "reject", "snooze", "reply", "retry", "dismiss")


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    return len(parts) >= 3 and parts[1] == "v1" and parts[2] == "needs-you"


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _open_store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _workspaces(host, wanted: str = "") -> list:
    try:
        rows = list(host.list_workspaces())
    except Exception:  # noqa: BLE001 - enumeration failure is an empty set
        return []
    wanted = str(wanted or "").strip()
    return [ws for ws in rows if not wanted or str(ws.id) == wanted]


def _with_workspace(ws, item: dict) -> dict:
    row = dict(item)
    row["workspace"] = str(ws.id)
    return row


def _find_item(host, item_id: str):
    """Locate one item across host workspaces -> (ws, conn, item)."""
    for ws in _workspaces(host):
        conn = None
        try:
            conn = _open_store(ws)
            item = needsyou_store.get_item(conn, item_id)
            if item is not None:
                return ws, conn, item
        except Exception:  # noqa: BLE001 - one bad store never hides the rest
            pass
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
    return None, None, None


def _read_required_json(h: Any) -> dict | None:
    body = h._read_json()
    if body is None:
        return None
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return None
    return body


def _emit_changed(ws_id: str, item: dict) -> None:
    try:
        from agents_relay import events as relay_events

        relay_events.emit_event(
            "needsyou.changed",
            {
                "item_id": str(item.get("id") or ""),
                "status": str(item.get("status") or ""),
            },
            workspace=str(ws_id),
        )
    except Exception:  # noqa: BLE001 - fan-out is best-effort, never blocks the write
        pass


def _list(h: Any, query: dict[str, str]) -> None:
    host = _host()
    status = str(query.get("status") or "").strip()
    item_type = str(query.get("type") or "").strip()
    workspace = str(query.get("workspace") or "").strip()
    include_resolved = str(query.get("include_resolved") or "").lower() in ("1", "true", "yes")
    items: list[dict] = []
    for ws in _workspaces(host, workspace):
        conn = None
        try:
            conn = _open_store(ws)
            rows = needsyou_store.list_items(conn, status=status, include_resolved=include_resolved)
            items.extend(
                _with_workspace(ws, row) for row in rows
                if not str(row.get("id") or "").startswith("seen:")
            )
        except Exception:  # noqa: BLE001 - one bad store never hides the rest
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    try:
        from . import waiting

        items.extend(waiting.entries(host, workspace=workspace))
    except Exception:  # noqa: BLE001 - live waiting rows never hide stored items
        pass
    if status:
        items = [row for row in items if str(row.get("status") or "") == status]
    if item_type:
        items = [row for row in items if str(row.get("type") or "") == item_type]
    items.sort(key=lambda row: str(row.get("created_at") or ""))
    working: list[dict] = []
    try:
        from agents_relay.web import active_sessions

        working = [
            {"workspace": str(ws), "session": str(session)}
            for ws, session in active_sessions()
            if not workspace or str(ws) == workspace
        ]
    except Exception:  # noqa: BLE001 - active-run inspection is best-effort
        pass
    h._write_json({"ok": True, "items": items, "count": len(items), "working": working}, 200)


def _unblock_budget_mission(conn, item: dict, body: dict, *, actor: str) -> dict | None:
    """Approve-resolution of a budget item unpauses the linked mission.

    Uses the store lane's designed downstream path: ``extend_budget`` clears
    the pause atomically and applies any guardrail extensions the operator
    passed in the approval body. Rejections never reach here — a rejected
    budget escalation leaves the mission paused on purpose.
    """
    mission_id = str(item.get("blocking_mission_id") or "").strip()
    if not mission_id or str(item.get("type") or "") != "budget":
        return None
    blob = needsyou_store.get_budget(conn, mission_id)
    if not blob or not blob.get("paused"):
        return None
    needsyou_store.extend_budget(
        conn,
        mission_id,
        token_budget=body.get("token_budget"),
        time_budget_s=body.get("time_budget_s"),
        max_parallel_children=body.get("max_parallel_children"),
        actor=actor,
    )
    return {"mission_id": mission_id, "unpaused": True}


def _workspace_by_id(host, ws_id: str):
    for ws in _workspaces(host, ws_id):
        return ws
    return None


def _waiting_entry(host, ws_id: str, item_id: str) -> dict | None:
    try:
        from . import waiting

        for row in waiting.entries(host, workspace=ws_id):
            if str(row.get("id") or "") == item_id:
                return row
    except Exception:  # noqa: BLE001 - lookup failure is a missing entry
        pass
    return None


def _chat_payload(entry: dict, status: str = "") -> dict:
    row = dict(entry)
    if status:
        row["status"] = status
    return row


def _post_chat_action(h: Any, item_id: str, action: str, note: str, host) -> None:
    if action not in ("reply", "retry", "dismiss"):
        h.send_error(400, f"{action} is not valid for a waiting chat")
        return
    parts = item_id.split(":", 2)
    if len(parts) != 3 or not parts[1] or not parts[2]:
        h.send_error(404, f"needs-you item not found: {item_id}")
        return
    ws_id, session = parts[1], parts[2]
    ws = _workspace_by_id(host, ws_id)
    entry = _waiting_entry(host, ws_id, item_id) if ws is not None else None
    if ws is None or entry is None:
        h.send_error(404, f"needs-you item not found: {item_id}")
        return

    from . import waiting

    if action == "dismiss":
        conn = None
        try:
            conn = _open_store(ws)
            waiting.dismiss(ws, conn, session, str(entry.get("created_at") or ""))
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
        item = _chat_payload(entry, "resolved")
        _emit_changed(ws_id, item)
        h._write_json({"ok": True, "workspace": ws_id, "item": item}, 200)
        return

    if action == "reply":
        text = note
    elif str(entry.get("type") or "") == "limit":
        from .interrupted_turns import LIMIT_TEXT

        text = LIMIT_TEXT
    else:
        text = waiting._RETRY_FAILED
    status = waiting.answer(host, ws, session, text)
    if status == 409:
        h.send_error(409, "a turn is already running in this chat")
        return
    if status == 0:
        h.send_error(503, "the running server did not answer")
        return
    if status != 200:
        h.send_error(status if 400 <= status < 600 else 502, f"turn start failed: HTTP {status}")
        return
    item = _chat_payload(entry)
    _emit_changed(ws_id, item)
    h._write_json({"ok": True, "workspace": ws_id, "item": item}, 200)


def _post_action(h: Any, item_id: str, action: str) -> None:
    body = h._read_json()
    if body is not None and not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return
    body = body or {}
    note = str(body.get("note") or "")
    if action == "reply" and not note.strip():
        h.send_error(400, "reply requires a non-empty note")
        return
    host = _host()
    if item_id.startswith("approval:"):
        h.send_error(400, "use the approvals route for approval items")
        return
    if item_id.startswith("chat:"):
        _post_chat_action(h, item_id, action, note, host)
        return
    if action in ("retry", "dismiss"):
        h.send_error(400, f"{action} is only valid for waiting chats")
        return
    ws, conn, item = _find_item(host, item_id)
    if ws is None or item is None:
        h.send_error(404, f"needs-you item not found: {item_id}")
        return
    try:
        actor = "operator"
        if action == "snooze":
            out = needsyou_store.snooze_item(conn, item_id, actor=actor)
            unblock = None
        else:
            try:
                out = needsyou_store.resolve_item(conn, item_id, action=action, note=note, actor=actor)
            except needsyou_store.NeedsYouError as exc:
                h.send_error(400, str(exc))
                return
            unblock = None
            if action == "approve":
                unblock = _unblock_budget_mission(conn, out, body, actor=actor)
        _emit_changed(str(ws.id), out)
        payload = {
            "ok": True,
            "workspace": str(ws.id),
            "item": _with_workspace(ws, out),
        }
        if unblock:
            payload["unblocked"] = unblock
        h._write_json(payload, 200)
    except needsyou_store.NeedsYouNotFound as exc:
        h.send_error(404, str(exc))
    except needsyou_store.NeedsYouError as exc:
        h.send_error(400, str(exc))
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle ``/v1/needs-you*``; caller pre-filters by :func:`route_match`."""
    parts = _parts(path)
    if len(parts) == 3:
        if method != "GET":
            h.send_error(405, "method not allowed")
            return True
        _list(h, query)
        return True
    item_id = urllib.parse.unquote(parts[3]) if len(parts) >= 4 else ""
    if not item_id:
        h.send_error(404, "unknown needs-you route")
        return True
    if len(parts) == 5 and method == "POST" and parts[4] in ACTIONS:
        _post_action(h, item_id, parts[4])
        return True
    if len(parts) == 5 and parts[4] in ACTIONS:
        h.send_error(405, "method not allowed")
        return True
    h.send_error(404, "unknown needs-you route")
    return True
