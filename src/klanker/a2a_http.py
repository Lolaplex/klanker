"""Workspace-scoped operator HTTP surface for signed inter-persona A2A."""
from __future__ import annotations

import urllib.parse
from typing import Any

from agents_store.db import connect
from agents_wire.a2a import A2AWireError

from .a2a_dispatch import a2a_dispatch_enabled
from .a2a_ops import (
    A2AOperationError,
    conversation_pause_state,
    create_a2a_message,
    emit_a2a_changed,
    list_a2a_threads,
    retry_a2a_message,
    set_a2a_pause,
)
from .store_domains import ensure_domains


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    return (
        len(parts) >= 5
        and parts[1] == "v1"
        and parts[2] == "workspaces"
        and bool(parts[3])
        and parts[4] == "a2a"
    )


def _authorize(h: Any, method: str, path: str, query: dict[str, str]) -> str:
    """Authenticate and authorize; return the decoded workspace id or ''."""
    from agents_relay.http_adapter import _check_secret, _ws_member_gate

    if not _check_secret(h, getattr(h, "relay_secret", ""), query):
        h.send_error(401, "unauthorized")
        return ""
    parts = _parts(path)
    ws_id = urllib.parse.unquote(parts[3]) if len(parts) >= 5 else ""
    if not ws_id:
        h.send_error(404, "unknown a2a route")
        return ""
    ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    if ctx.get("kind") == "device":
        role = str(ctx.get("role") or "")
        if role == "ws_member":
            reason = _ws_member_gate(ctx, method, path, parts, query)
            if reason:
                h.send_error(403, reason)
                return ""
        elif role != "host":
            h.send_error(403, "a2a requires operator, host-device, or workspace-member authority")
            return ""
    return ws_id


def _workspace(ws_id: str):
    from agents_workspace import Host

    try:
        host = Host.from_env()
        if not host.workspace_exists(ws_id):
            return None
        return host.workspace(ws_id)
    except Exception:  # noqa: BLE001 - resolution failure is unknown/refused surface
        return None


def _open_store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _error(h: Any, exc: A2AOperationError) -> None:
    h.send_error(exc.status, exc.message)


def _read_required_json(h: Any) -> dict | None:
    body = h._read_json()
    if body is None:
        return None
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return None
    return body


def _threads(h: Any, ws, conn) -> None:
    h._write_json({
        "ok": True,
        "workspace": str(ws.id),
        "paused": conversation_pause_state(conn, "*"),
        "answers": a2a_dispatch_enabled(),
        "threads": list_a2a_threads(conn),
    }, 200)


def _post_message(h: Any, ws, conn) -> None:
    body = _read_required_json(h)
    if body is None:
        return
    try:
        out = create_a2a_message(
            conn,
            ws,
            to_persona=str(body.get("to_persona") or ""),
            body=str(body.get("body") or ""),
            from_persona=str(body.get("from_persona") or ""),
            conversation_id=str(body.get("conversation_id") or ""),
            parent_message_id=str(body.get("parent_message_id") or ""),
            kind=str(body.get("kind") or ""),
        )
    except A2AOperationError as exc:
        _error(h, exc)
        return
    except (A2AWireError, ValueError) as exc:
        h.send_error(400, str(exc))
        return
    h._write_json({
        "ok": True,
        "message_id": str(out.get("message_id") or ""),
        "conversation_id": str(out.get("conversation_id") or ""),
        "created": bool(out.get("created")),
    }, 201)


def _post_retry(h: Any, ws, conn) -> None:
    body = _read_required_json(h)
    if body is None:
        return
    try:
        out = retry_a2a_message(conn, ws, str(body.get("message_id") or ""))
    except A2AOperationError as exc:
        _error(h, exc)
        return
    except (A2AWireError, ValueError) as exc:
        h.send_error(400, str(exc))
        return
    h._write_json({
        "ok": True,
        "message_id": str(out.get("message_id") or ""),
        "retry_of": str(out.get("retry_of") or ""),
        "conversation_id": str(out.get("conversation_id") or ""),
        "created": bool(out.get("created")),
    }, 201)


def _pause(h: Any, method: str, ws, conn, query: dict[str, str]) -> None:
    if method == "GET":
        conversation_id = str(query.get("conversation_id") or "")
        out = {
            "ok": True,
            "workspace": str(ws.id),
            "paused": conversation_pause_state(conn, conversation_id or "*"),
        }
        if conversation_id:
            out["conversation_id"] = conversation_id
        h._write_json(out, 200)
        return
    body = _read_required_json(h)
    if body is None:
        return
    if not isinstance(body.get("paused"), bool):
        h.send_error(400, "paused boolean is required")
        return
    conversation_id = str(body.get("conversation_id") or "").strip()
    try:
        out = set_a2a_pause(conn, paused=bool(body.get("paused")), conversation_id=conversation_id)
    except (ValueError, A2AWireError) as exc:
        h.send_error(400, str(exc))
        return
    emit_a2a_changed(
        str(ws.id),
        paused=bool(body.get("paused")),
        conversation_id=conversation_id or "*",
    )
    h._write_json({
        "ok": True,
        "workspace": str(ws.id),
        "paused": bool(out.get("paused")),
        **({"conversation_id": conversation_id} if conversation_id else {}),
    }, 200)


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle ``/v1/workspaces/<ws>/a2a/*``; caller pre-filters by prefix."""
    clean = path.rstrip("/")
    parts = _parts(clean)
    ws_id = _authorize(h, method, clean, query)
    if not ws_id:
        return True
    if len(parts) != 6 or parts[4] != "a2a":
        h.send_error(404, "unknown a2a route")
        return True
    ws = _workspace(ws_id)
    if ws is None:
        h.send_error(404, "unknown workspace")
        return True
    action = parts[5]
    conn = None
    try:
        conn = _open_store(ws)
        if action == "health" and method == "GET":
            from .a2a_dispatch import a2a_dispatch_enabled, a2a_dispatch_health

            row = a2a_dispatch_health(conn)
            if not a2a_dispatch_enabled():
                row["status"] = "disabled"
                row["enabled"] = False
            else:
                row["enabled"] = True
            row["ok"] = True
            row["workspace"] = str(ws.id)
            h._write_json(row, 200)
        elif action == "threads" and method == "GET":
            _threads(h, ws, conn)
        elif action == "messages" and method == "POST":
            _post_message(h, ws, conn)
        elif action == "retry" and method == "POST":
            _post_retry(h, ws, conn)
        elif action == "pause" and method in ("GET", "POST"):
            _pause(h, method, ws, conn, query)
        elif action in ("threads", "messages", "retry", "pause", "health"):
            h.send_error(405, "method not allowed")
        else:
            h.send_error(404, "unknown a2a route")
    finally:
        if conn is not None:
            conn.close()
    return True
