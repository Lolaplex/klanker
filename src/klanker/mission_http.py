"""Operator HTTP surface for the mission project layer (klanker MISSION-2).

Routes:

- ``GET  /v1/missions?status=&workspace=`` — list across host workspaces
- ``POST /v1/missions`` — explicit mission creation ``{"workspace", "title", ...}``
- ``GET  /v1/missions/home`` — the home chat: ``{"workspace", "session_id"}``
- ``GET  /v1/missions/<id>`` — one mission projection
- ``PATCH /v1/missions/<id>`` — manual meta edit (+ optional lock flips)
- ``POST /v1/missions/<id>/merge`` — ``{"target_id": "..."}``
- ``POST /v1/missions/<id>/split`` — ``{"link_ids": [...], "title": "..."}``
- ``POST /v1/missions/<id>/move-link`` — ``{"link_id": "...", "target_id": "..."}``
- ``POST /v1/missions/<id>/dismiss``

Missions live in the per-workspace store; the id lookup scans host
workspaces, so a mission id is resolvable without knowing its workspace.
Every mutation emits ``mission.updated`` best-effort. Auth is the shared
operator edge: device tokens never reach this surface, and no client-
supplied identity claim is ever trusted.

``POST /v1/missions/route`` normally resolves one explicit workspace id.
The reserved value ``workspace="auto"`` first runs the workspace-spanning
picker: exact private names, quick-reply context, mission-topic evidence,
single-private workspace, then strict-JSON LLM triage. Shared workspaces
are catalogued for the operator but never opened or auto-selected; when
routing evidence is insufficient the route answers ``action="ask"`` with
workspace candidates instead of guessing. A real workspace whose id is
literally ``auto`` is not supported. If the selected workspace differs
from the caller's ``current`` workspace and the per-workspace router would
keep a non-empty input inline, the input is promoted to a fresh mission in
the target workspace (``cross-workspace-create``) rather than dropped.
"""
from __future__ import annotations

import logging
import urllib.parse
from typing import Any

from agents_store import mission_store
from agents_store.db import connect

from .mission_distiller import emit_current_mission_changed
from .orchestrator_home import home_session_id, home_workspace, record_route
from .ownership import owner_uid
from .mission_router import (
    _create_orchestrator_mission,
    _orch_result,
    primary_session_for_mission,
    route_orchestrator_input,
)
from .store_domains import ensure_domains
from .workspace_router import pick_workspace, workspace_index

log = logging.getLogger(__name__)


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    return len(parts) >= 3 and parts[1] == "v1" and parts[2] == "missions"


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _open_store(ws):
    ws.dir.mkdir(parents=True, exist_ok=True)
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _workspaces(host, wanted: str = "") -> list:
    try:
        rows = list(host.list_workspaces())
    except Exception:  # noqa: BLE001 - enumeration failure is an empty set
        return []
    wanted = str(wanted or "").strip()
    if not wanted:
        return rows
    matches = [ws for ws in rows if str(ws.id) == wanted]
    if matches or wanted != "default" or not rows:
        return matches
    try:
        selected = host.select_workspace()
    except Exception:  # noqa: BLE001
        return []
    selected_id = str(getattr(selected, "id", "") or "")
    return [ws for ws in rows if str(ws.id) == selected_id]


def _with_workspace(ws, mission: dict) -> dict:
    row = dict(mission)
    row["workspace"] = str(ws.id)
    row["primary_session"] = primary_session_for_mission(mission)
    return row


def _find_mission(host, mission_id: str):
    """Locate one mission across host workspaces -> (ws, conn, mission)."""
    for ws in _workspaces(host):
        conn = None
        try:
            conn = _open_store(ws)
            mission = mission_store.get_mission(conn, mission_id)
            if mission is not None:
                return ws, conn, mission
        except Exception:  # noqa: BLE001 - one bad store never hides the rest
            pass
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
    return None, None, None


def _error(h: Any, exc: Exception) -> None:
    if isinstance(exc, mission_store.MissionNotFound):
        h.send_error(404, str(exc))
    elif isinstance(exc, mission_store.MissionLockedError):
        h.send_error(409, str(exc))
    elif isinstance(exc, mission_store.MissionError):
        h.send_error(400, str(exc))
    else:
        h.send_error(500, str(exc))


def _read_required_json(h: Any) -> dict | None:
    body = h._read_json()
    if body is None:
        return None
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return None
    return body


def _create(h: Any) -> None:
    """Create one mission explicitly in exactly one workspace."""
    body = _read_required_json(h)
    if body is None:
        return
    allowed = {
        "workspace", "title", "goal", "status", "auto_managed",
        "mission_id", "title_locked", "status_locked",
    }
    unknown = sorted(str(k) for k in body if k not in allowed)
    if unknown:
        h.send_error(400, f"unknown mission fields: {', '.join(unknown)}")
        return
    workspace_id = str(body.get("workspace") or "").strip()
    if not workspace_id:
        h.send_error(400, "workspace is required")
        return
    title = str(body.get("title") or "").strip()
    if not title:
        h.send_error(400, "title is required")
        return
    host = _host()
    matches = _workspaces(host, workspace_id)
    if not matches:
        h.send_error(404, f"workspace not found: {workspace_id}")
        return
    ws = matches[0]
    conn = None
    try:
        conn = _open_store(ws)
        try:
            result = mission_store.create_mission(
                conn,
                title=title,
                goal=str(body.get("goal") or ""),
                status=str(body.get("status") or "active"),
                workspace_id=str(ws.id),
                auto_managed=bool(body.get("auto_managed")),
                mission_id=str(body.get("mission_id") or "").strip() or None,
                actor="mission-http",
            )
            if "title_locked" in body or "status_locked" in body:
                mission_store.lock_mission(
                    conn, result["mission_id"],
                    title_locked=body.get("title_locked") if "title_locked" in body else None,
                    status_locked=body.get("status_locked") if "status_locked" in body else None,
                    actor="mission-http")
        except (mission_store.MissionError, ValueError) as exc:
            _error(h, exc)
            return
        mission_id = str(result["mission_id"])
        emit_current_mission_changed(conn, str(ws.id), mission_id, reason="manual-create")
        mission = mission_store.get_mission(conn, mission_id)
        h._write_json({"ok": True, "mission": _with_workspace(ws, mission)}, 201)
    finally:
        if conn is not None:
            conn.close()


def _list(h: Any, query: dict[str, str]) -> None:
    host = _host()
    status = str(query.get("status") or "").strip()
    workspace = str(query.get("workspace") or "").strip()
    include_archived = status == "archived" or str(query.get("include_archived") or "") == "1"
    out: list[dict] = []
    for ws in _workspaces(host, workspace):
        conn = None
        try:
            conn = _open_store(ws)
            for mission in mission_store.list_missions(conn, include_archived=True):
                meta = mission.get("meta") or {}
                if status and str(meta.get("status")) != status:
                    continue
                if not include_archived and str(meta.get("status")) == "archived":
                    continue
                out.append(_with_workspace(ws, mission))
        except Exception:  # noqa: BLE001 - one bad store never hides the rest
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    h._write_json({"ok": True, "missions": out}, 200)


def _get_one(h: Any, mission_id: str) -> None:
    _ws, conn, mission = _find_mission(_host(), mission_id)
    try:
        if mission is None:
            h.send_error(404, f"mission not found: {mission_id}")
            return
        h._write_json({"ok": True, "mission": _with_workspace(_ws, mission)}, 200)
    finally:
        if conn is not None:
            conn.close()


def _patch(h: Any, mission_id: str) -> None:
    body = _read_required_json(h)
    if body is None:
        return
    unknown = sorted(str(k) for k in body if k not in (
        "title", "goal", "status", "auto_managed", "title_locked", "status_locked"))
    if unknown:
        h.send_error(400, f"unknown or immutable mission fields: {', '.join(unknown)}")
        return
    ws, conn, mission = _find_mission(_host(), mission_id)
    if conn is None:
        h.send_error(404, f"mission not found: {mission_id}")
        return
    try:
        try:
            result = mission_store.update_mission(
                conn, mission_id,
                title=body.get("title"), goal=body.get("goal"),
                status=body.get("status"),
                auto_managed=body.get("auto_managed") if "auto_managed" in body else None,
                automatic=False, actor="mission-http")
            if "title_locked" in body or "status_locked" in body:
                mission_store.lock_mission(
                    conn, mission_id,
                    title_locked=body.get("title_locked") if "title_locked" in body else None,
                    status_locked=body.get("status_locked") if "status_locked" in body else None,
                    actor="mission-http")
        except (mission_store.MissionError, ValueError) as exc:
            _error(h, exc)
            return
        emit_current_mission_changed(conn, str(ws.id), mission["mission_id"], reason="manual-patch")
        fresh = mission_store.get_mission(conn, mission_id)
        h._write_json({"ok": True, "mission": _with_workspace(ws, fresh),
                       "updated": bool(result.get("updated"))}, 200)
    finally:
        conn.close()


def _post_action(h: Any, mission_id: str, action: str) -> None:
    body = _read_required_json(h)
    if body is None:
        return
    ws, conn, mission = _find_mission(_host(), mission_id)
    if conn is None:
        h.send_error(404, f"mission not found: {mission_id}")
        return
    try:
        try:
            if action == "merge":
                target = str(body.get("target_id") or body.get("target") or "").strip()
                if not target:
                    h.send_error(400, "target_id is required")
                    return
                result = mission_store.merge_missions(conn, mission_id, target, actor="mission-http")
            elif action == "split":
                link_ids = body.get("link_ids")
                title = str(body.get("title") or "").strip()
                if not isinstance(link_ids, list) or not link_ids:
                    h.send_error(400, "link_ids must be a non-empty list")
                    return
                if not title:
                    h.send_error(400, "title is required")
                    return
                result = mission_store.split_mission(conn, mission_id, link_ids, title, actor="mission-http")
            elif action == "move-link":
                link_id = str(body.get("link_id") or "").strip()
                target = str(body.get("target_id") or body.get("target") or "").strip()
                if not link_id:
                    h.send_error(400, "link_id is required")
                    return
                if not target:
                    h.send_error(400, "target_id is required")
                    return
                result = mission_store.move_link(conn, link_id, mission_id, target, actor="mission-http")
            elif action == "dismiss":
                result = mission_store.dismiss_mission(conn, mission_id, actor="mission-http")
            else:
                h.send_error(404, "unknown mission action")
                return
        except (mission_store.MissionError, ValueError) as exc:
            _error(h, exc)
            return
        emit_current_mission_changed(conn, str(ws.id), mission["mission_id"], reason=action)
        affected = {
            "merge": str(result.get("target") or ""),
            "split": str(result.get("mission_id") or ""),
            "move-link": str(result.get("to") or ""),
        }
        other = affected.get(action) or ""
        if other:
            emit_current_mission_changed(conn, str(ws.id), other, reason=action)
        h._write_json({"ok": True, "result": result}, 200)
    finally:
        conn.close()


def _route_input(h: Any) -> None:
    """Route one pre-turn input, optionally across the workspace catalog."""
    body = _read_required_json(h)
    if body is None:
        return
    if "text" not in body:
        h.send_error(400, "text is required")
        return
    text = str(body.get("text") or "")
    current = str(body.get("current") or "")
    workspace_id = str(body.get("workspace") or "default").strip() or "default"
    host = _host()
    if workspace_id == "auto":
        rows = _workspaces(host)
        index = workspace_index(host, rows, _open_store)
        picked = pick_workspace(
            index,
            text=text,
            current=current,
            has_attachments=bool(body.get("has_attachments", False)),
            provider=str(body.get("provider") or ""),
            model=str(body.get("model") or ""),
            use_llm=bool(body.get("use_llm", True)),
            open_store=_open_store,
        )
        picked_id = str(picked.get("workspace") or "")
        if not picked_id:
            h._write_json({
                "action": "ask",
                "mission_id": None,
                "mission_title": "",
                "session_id": "",
                "workspace": "",
                "reason": str(picked.get("reason") or "unclear"),
                "via": "heuristic",
                "candidates": [
                    {"id": str(row.get("id") or ""),
                     "label": str(row.get("label") or ""),
                     "shared": bool(row.get("shared"))}
                    for row in index
                ],
            }, 200)
            return
        matches = [row["ws"] for row in index if str(row.get("id") or "") == picked_id]
        if not matches:
            h.send_error(404, f"workspace not found: {picked_id}")
            return
    else:
        matches = _workspaces(host, workspace_id)
        if not matches:
            h.send_error(404, f"workspace not found: {workspace_id}")
            return
    ws = matches[0]
    conn = None
    try:
        conn = _open_store(ws)
        result = route_orchestrator_input(
            conn,
            ws,
            text=text,
            has_attachments=bool(body.get("has_attachments", False)),
            provider=str(body.get("provider") or ""),
            model=str(body.get("model") or ""),
            use_llm=bool(body.get("use_llm", True)),
            actor="orchestrator",
        )
        if str(result.get("action") or "") == "inline" and current \
                and str(ws.id) != current and text.strip():
            created = _create_orchestrator_mission(conn, str(ws.id), text, actor="orchestrator")
            result = _orch_result(
                "create", created["mission_id"], created["mission_title"],
                created["session_id"], "cross-workspace-create", str(result.get("via") or "fallback"),
            )
        result["workspace"] = str(ws.id)
        if body.get("from_home") and str(result.get("action") or "") in ("attach", "create"):
            home = home_workspace(host)
            uid = str(owner_uid(host, create=False) or "")
            record_route(home, home_session_id(uid), text, result,
                         label=str(getattr(ws, "label", "") or ""), user_id=uid)
        h._write_json(result, 200)
    finally:
        if conn is not None:
            conn.close()


def _dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    parts = _parts(path)
    if method == "POST" and parts[-3:] == ["v1", "missions", "route"]:
        _route_input(h)
        return True
    if len(parts) == 3:
        if method == "GET":
            _list(h, query)
        elif method == "POST":
            _create(h)
        else:
            h.send_error(405, "method not allowed")
        return True
    mission_id = urllib.parse.unquote(parts[3]) if len(parts) >= 4 else ""
    if not mission_id:
        h.send_error(404, "unknown mission route")
        return True
    if parts[3:] == ["home"] and method == "GET":
        host = _host()
        home = home_workspace(host)
        if home is None:
            h.send_error(404, "no workspace yet")
            return True
        uid = str(owner_uid(host, create=False) or "")
        h._write_json({"ok": True, "workspace": str(home.id), "session_id": home_session_id(uid)}, 200)
        return True
    if len(parts) == 4:
        if method == "GET":
            _get_one(h, mission_id)
        elif method == "PATCH":
            _patch(h, mission_id)
        else:
            h.send_error(405, "method not allowed")
        return True
    if len(parts) == 5 and method == "POST" and parts[4] in ("merge", "split", "move-link", "dismiss"):
        _post_action(h, mission_id, parts[4])
        return True
    h.send_error(404, "unknown mission route")
    return True


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle ``/v1/missions*``; caller pre-filters by :func:`route_match`."""
    try:
        return _dispatch(h, method, path, query)
    except Exception as exc:  # noqa: BLE001
        log.exception("mission route failed for %s %s: %s", method, path, exc)
        try:
            h.send_error(500, f"mission route failed: {exc}")
        except Exception:  # noqa: BLE001
            pass
        return True
