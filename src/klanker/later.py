"""The later list: open missions that do not yet have a chat thread."""
from __future__ import annotations

import logging
import urllib.parse
from typing import Any

from agents_store import mission_store
from agents_store.db import connect

from .mission_watch import emit_current_mission_changed
from .store_domains import ensure_domains

log = logging.getLogger(__name__)

OPEN_STATUSES = {"active", "waiting", "blocked", "planned"}


def later_items(conn) -> list[dict]:
    """Open missions without a ``thread`` link, oldest first."""
    rows = []
    for mission in mission_store.list_missions(conn, include_archived=True):
        meta = mission.get("meta") or {}
        if str(mission.get("mission_id") or "").startswith("goal-"):
            continue
        if meta.get("dismissed") or str(meta.get("status") or "") not in OPEN_STATUSES:
            continue
        if any(str(link.get("kind") or "") == "thread" for link in mission.get("links") or []):
            continue
        rows.append(mission)
    return rows


def create_later(conn, workspace_id: str, text: str) -> dict:
    clean = str(text or "").strip()
    if not clean:
        raise ValueError("text is required")
    result = mission_store.create_mission(
        conn,
        title=clean[:160],
        goal=str(text or ""),
        status="active",
        workspace_id=str(workspace_id or ""),
        auto_managed=False,
        actor="klanker",
    )
    mission_id = str(result["mission_id"])
    emit_current_mission_changed(conn, str(workspace_id or ""), mission_id, reason="manual-create")
    return mission_store.get_mission(conn, mission_id)


def dismiss_later(conn, workspace_id: str, mission_id: str) -> dict:
    result = mission_store.dismiss_mission(conn, mission_id, actor="klanker")
    try:
        from . import peers

        peers.note_mission_person(_host(), conn, mission_id)
    except Exception:  # noqa: BLE001 - lifecycle writes stay authoritative
        log.debug("mission owner note failed", exc_info=True)
    emit_current_mission_changed(conn, str(workspace_id or ""), mission_id, reason="dismiss")
    return result


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    return len(parts) >= 3 and parts[1] == "v1" and parts[2] == "later"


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
    return [ws for ws in rows if str(ws.id) == wanted]


def _item(ws, mission: dict) -> dict:
    meta = mission.get("meta") or {}
    return {
        "id": str(mission.get("mission_id") or ""),
        "title": str(meta.get("title") or ""),
        "text": str(meta.get("goal") or ""),
        "workspace": str(ws.id),
        "created_at": str(meta.get("created_at") or ""),
    }


def _find_mission(host, mission_id: str):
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


def _read_required_json(h: Any) -> dict | None:
    body = h._read_json()
    if body is None:
        return None
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return None
    return body


def _list(h: Any) -> None:
    rows = []
    for ws in _workspaces(_host()):
        conn = None
        try:
            conn = _open_store(ws)
            rows.extend(_item(ws, mission) for mission in later_items(conn))
        except Exception:  # noqa: BLE001 - one bad store never hides the rest
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    h._write_json({"ok": True, "items": rows}, 200)


def _create(h: Any) -> None:
    body = _read_required_json(h)
    if body is None:
        return
    workspace_id = str(body.get("workspace") or "").strip()
    text = str(body.get("text") or body.get("title") or "")
    host = _host()
    if not workspace_id:
        from .orchestrator_home import home_workspace

        home = home_workspace(host)
        workspace_id = str(home.id) if home is not None else ""
    if not workspace_id:
        h.send_error(400, "workspace is required")
        return
    if not text.strip():
        h.send_error(400, "text is required")
        return
    matches = _workspaces(host, workspace_id)
    if not matches:
        h.send_error(404, f"workspace not found: {workspace_id}")
        return
    ws = matches[0]
    conn = None
    try:
        conn = _open_store(ws)
        mission = create_later(conn, str(ws.id), text)
        h._write_json({"ok": True, "item": _item(ws, mission)}, 201)
    except (mission_store.MissionError, ValueError) as exc:
        h.send_error(400, str(exc))
    finally:
        if conn is not None:
            conn.close()


def _delete(h: Any, mission_id: str) -> None:
    ws, conn, mission = _find_mission(_host(), mission_id)
    if conn is None:
        h.send_error(404, f"later item not found: {mission_id}")
        return
    try:
        dismiss_later(conn, str(ws.id), mission_id)
        h._write_json({"ok": True, "id": mission_id}, 200)
    except mission_store.MissionError as exc:
        h.send_error(400, str(exc))
    finally:
        conn.close()


def _start(h: Any, mission_id: str) -> None:
    from .chat_orders import mint_session_id, queue_chat
    from .orchestrator_home import home_session_id, home_workspace
    from .ownership import owner_uid

    body = h._read_json()
    picked = body if isinstance(body, dict) else {}
    host = _host()
    ws, conn, mission = _find_mission(host, mission_id)
    if conn is None:
        h.send_error(404, f"later item not found: {mission_id}")
        return
    try:
        if any(str(link.get("kind") or "") == "thread" for link in mission.get("links") or []):
            h.send_error(409, f"later item already started: {mission_id}")
            return
        home = home_workspace(host)
        if home is None:
            h.send_error(404, "no workspace yet")
            return
        uid = str(owner_uid(host, create=False) or "")
        meta = mission.get("meta") or {}
        text = str(meta.get("goal") or meta.get("title") or "")
        session = mint_session_id()
        queue_chat(
            home,
            home_session_id(uid),
            ws,
            text=text,
            session=session,
            title=str(meta.get("title") or ""),
            action="create",
            user_id=uid,
            mission_id=mission_id,
            choice={key: str(picked[key]) for key in ("provider", "model") if picked.get(key)},
        )
        mission_store.add_link(conn, mission_id, kind="thread", ref=session, actor="klanker")
        try:
            from . import peers

            peers.note_mission_person(host, conn, mission_id)
        except Exception:  # noqa: BLE001 - the started thread stays authoritative
            log.debug("mission owner note failed", exc_info=True)
        emit_current_mission_changed(conn, str(ws.id), mission_id, reason="start")
        h._write_json({"ok": True, "workspace": str(ws.id), "session": session}, 200)
    except mission_store.MissionError as exc:
        h.send_error(400, str(exc))
    finally:
        conn.close()


def _dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    del query
    parts = _parts(path)
    if len(parts) == 3:
        if method == "GET":
            _list(h)
        elif method == "POST":
            _create(h)
        else:
            h.send_error(405, "method not allowed")
        return True
    mission_id = urllib.parse.unquote(parts[3]) if len(parts) >= 4 else ""
    if len(parts) == 4 and method == "DELETE":
        _delete(h, mission_id)
        return True
    if len(parts) == 5 and method == "POST" and parts[4] == "start":
        _start(h, mission_id)
        return True
    h.send_error(404, "unknown later route")
    return True


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle ``/v1/later*``; caller pre-filters by :func:`route_match`."""
    try:
        return _dispatch(h, method, path, query)
    except Exception as exc:  # noqa: BLE001
        log.exception("later route failed for %s %s: %s", method, path, exc)
        try:
            h.send_error(500, f"later route failed: {exc}")
        except Exception:  # noqa: BLE001
            pass
        return True
