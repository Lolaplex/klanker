"""Workspace and chat commands exposed only to the home orchestrator turn."""
from __future__ import annotations

import json
import os
import re
import sys
from typing import Any

from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from .chat_orders import mint_session_id, queue_chat
from .later import create_later, dismiss_later, later_items
from .orchestrator_home import home_workspace, is_home_session
from .store_domains import ensure_domains


_UMLAUTS = str.maketrans({"ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss"})


class WorkspaceToolError(Exception):
    """One user-readable tool refusal."""


def _is_shared(ws) -> bool:
    try:
        shared = getattr(ws, "is_shared", None)
        if callable(shared):
            return bool(shared())
    except Exception:  # noqa: BLE001 - share evidence failure fails closed
        return True
    return str(getattr(ws, "sync_policy", "local") or "local") == "shared"


def _workspace(host, workspace_id: str):
    clean = str(workspace_id or "").strip()
    if clean and not host.workspace_exists(clean):
        # Models write the name they just read as often as the id.
        named = [row for row in host.list_workspaces()
                 if str(getattr(row, "label", "") or "").strip().casefold() == clean.casefold()]
        if len(named) == 1:
            clean = str(named[0].id)
    if not clean or not host.workspace_exists(clean):
        raise WorkspaceToolError(f"unknown workspace: {clean}")
    ws = host.workspace(clean)
    if _is_shared(ws):
        raise WorkspaceToolError(f"shared workspace is not available: {clean}")
    return ws


def _open_store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _internal_session(session: str, meta: dict) -> bool:
    sid = str(session or "")
    channel = str(meta.get("channel") or "")
    origin = str(meta.get("origin_channel") or "")
    return (
        is_home_session(sid)
        or sid.startswith("routine:")
        or sid.startswith("a2a-")
        or sid.startswith("ses_dlg_")
        or sid.startswith("delegation:")
        or channel in {"routine", "delegate", "delegation"}
        or origin in {"routine", "delegate", "delegation"}
    )


def _chat_rows(ws) -> list[dict]:
    from agents_relay.storeproj import synced_sessions

    try:
        live = synced_sessions(ws).get("live") or {}
    except Exception:  # noqa: BLE001 - a broken projection is an empty chat list
        return []
    rows = []
    for sid, meta in live.items():
        meta = meta if isinstance(meta, dict) else {}
        if _internal_session(str(sid), meta):
            continue
        row = {
            "session": str(sid),
            "title": str(meta.get("title") or ""),
            "last_active": str(meta.get("last_active") or ""),
            "last_role": str(meta.get("last_role") or ""),
            "last_message": str(meta.get("last_message") or "")[:200],
        }
        if "ended" in meta:
            row["ended"] = meta.get("ended")
        rows.append(row)
    rows.sort(key=lambda row: str(row.get("last_active") or ""), reverse=True)
    return rows[:6]


def _current_goal(ws) -> str:
    try:
        from agents_workspace import read_workspace_config, workspace_config

        goal = str(workspace_config(ws).get("current_goal") or "").strip()
        if goal:
            return goal
        return str(read_workspace_config(ws).get("current_goal") or "").strip()
    except Exception:  # noqa: BLE001 - an optional projection never breaks listing
        return ""


def _people(ws) -> dict[str, list[dict]]:
    """Agents and saved teams of a workspace, as far as there are any."""
    from agents_relay.workspaces import list_personas

    agents, saved = [], []
    try:
        personas = list_personas(ws)
    except Exception:  # noqa: BLE001 - an unreadable roster never hides the chats
        return {}
    for persona in personas:
        row = {"id": str(persona.get("id") or ""), "name": str(persona.get("name") or "")}
        team = persona.get("team")
        if isinstance(team, dict):
            saved.append({**row, "members": list(team.get("members") or [])})
        elif persona.get("accepts_messages") is not False:
            about = str(persona.get("role_description") or persona.get("system_append") or "")
            agents.append({**row, "does": " ".join(about.split())[:120]})
    return {**({"agents": agents[:20]} if agents else {}), **({"teams": saved[:10]} if saved else {})}


def _workspace_rows(host) -> list[dict]:
    rows = []
    for ws in host.list_workspaces():
        if _is_shared(ws):
            continue
        row = {
            "id": str(ws.id),
            "name": str(getattr(ws, "label", "") or ws.id),
            "chats": _chat_rows(ws),
            "later": [],
        }
        row.update(_people(ws))
        goal = _current_goal(ws)
        if goal:
            row["current_goal"] = goal
        conn = None
        try:
            conn = _open_store(ws)
            row["later"] = [
                {
                    "id": str(mission.get("mission_id") or ""),
                    "title": str((mission.get("meta") or {}).get("title") or ""),
                }
                for mission in later_items(conn)[:20]
            ]
        except Exception:  # noqa: BLE001 - a broken store means no later projection
            row["later"] = []
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
        rows.append(row)
    return rows


def _create_workspace(args: dict) -> dict:
    name = str(args.get("name") or "").strip()
    if not name:
        raise WorkspaceToolError("name is required")
    from agents_relay import events as relay_events
    from agents_relay.workspaces import create_workspace

    ws = create_workspace(name)
    relay_events.emit_event("workspace.changed", {"action": "create", "workspace": ws.id}, workspace=str(ws.id))
    return {"ok": True, "workspace": str(ws.id), "name": str(getattr(ws, "label", "") or name)}


def _home_parts(host):
    home = home_workspace(host)
    if home is None:
        raise WorkspaceToolError("no home workspace")
    parent = str(os.environ.get("AGENTS_PARENT_SESSION") or "")
    return home, parent


def _start_chat(host, args: dict) -> dict:
    ws = _workspace(host, args.get("workspace"))
    text = str(args.get("text") or "")
    if not text.strip():
        raise WorkspaceToolError("text is required")
    home, parent = _home_parts(host)
    session = mint_session_id()
    queue_chat(
        home,
        parent,
        ws,
        text=text,
        session=session,
        title=str(args.get("title") or ""),
        action="create",
        then=str(args.get("then") or ""),
    )
    return {"ok": True, "workspace": str(ws.id), "session": session}


def _agent_id(ws, line: str, known: dict[str, dict]) -> str:
    """The agent one line names; ``Name: what they do`` makes a new one."""
    from agents_relay import events as relay_events
    from agents_relay.workspaces import create_persona

    name, _, does = (part.strip() for part in line.partition(":"))
    low = name.lower()
    for pid, row in known.items():
        if not isinstance(row.get("team"), dict) and low in (pid.lower(), str(row.get("name") or "").lower()):
            return pid
    if not does:
        raise WorkspaceToolError(f"unknown agent: {name}. Write 'Name: what they do' to add one")
    slug = re.sub(r"[^a-z0-9]+", "-", low.translate(_UMLAUTS)).strip("-")[:40]
    if not slug:
        raise WorkspaceToolError(f"an agent needs a name with letters: {line}")
    pid, n = slug, 2
    while pid in known:
        pid, n = f"{slug}-{n}", n + 1
    try:
        row = create_persona(ws, pid, {
            "name": name, "role": "specialist", "system_append": does, "accepts_messages": True})
    except ValueError as exc:
        raise WorkspaceToolError(str(exc)) from exc
    known[pid] = row
    relay_events.emit_event("persona.changed", {"action": "create", "persona": pid}, workspace=str(ws.id))
    return pid


def _start_team(host, args: dict) -> dict:
    from agents_relay.workspaces import list_personas

    from . import teams

    ws = _workspace(host, args.get("workspace"))
    text = str(args.get("text") or "")
    if not text.strip():
        raise WorkspaceToolError("text is required")
    lines = [line.strip().lstrip("-").strip() for line in str(args.get("members") or "").splitlines()]
    lines = [line for line in lines if line]
    known = {str(row.get("id") or ""): row for row in list_personas(ws)}
    saved = {key.lower(): pid for pid, row in known.items() if isinstance(row.get("team"), dict)
             for key in (pid, str(row.get("name") or "")) if key}
    if len(lines) != 1 and not 2 <= len(lines) <= 6:
        raise WorkspaceToolError("a team needs 2 to 6 members, one per line")
    home, parent = _home_parts(host)
    session = mint_session_id()
    try:
        if len(lines) == 1:
            team_id = saved.get(lines[0].lower())
            if not team_id:
                raise WorkspaceToolError(f"no saved team {lines[0]}; give 2 to 6 members, one per line")
        else:
            team_id = teams.for_chat(ws, [_agent_id(ws, line, known) for line in lines])
        team = teams.bind(ws, session, team_id)
    except ValueError as exc:
        raise WorkspaceToolError(str(exc)) from exc
    queue_chat(
        home, parent, ws, text=text, session=session, title=str(args.get("title") or ""),
        action="create", choice={"persona": str(team["lead"])}, members=list(team["members"]),
        then=str(args.get("then") or ""),
    )
    return {"ok": True, "workspace": str(ws.id), "session": session, "members": list(team["members"])}


def _find_session(host, session: str):
    from agents_relay.storeproj import synced_sessions

    wanted = str(session or "").strip()
    workspaces = [ws for ws in host.list_workspaces() if not _is_shared(ws)]
    for ws in workspaces:
        try:
            live = synced_sessions(ws).get("live") or {}
        except Exception:  # noqa: BLE001 - one broken projection never hides the rest
            continue
        meta = live.get(wanted)
        if isinstance(meta, dict):
            return ws, meta
    # A freshly ordered chat is real before its first turn has projected a message.
    for home in workspaces:
        for path in sorted((home.relay_state / "orders").glob("*.json")):
            try:
                order = json.loads(path.read_text("utf-8"))
            except (OSError, ValueError):
                continue
            if str(order.get("session") or "") != wanted:
                continue
            target = str(order.get("workspace") or "")
            ws = next((row for row in workspaces if str(row.id) == target), None)
            if ws is not None:
                return ws, {"title": ""}
    return None, {}


def _continue_chat(host, args: dict) -> dict:
    session = str(args.get("session") or "").strip()
    text = str(args.get("text") or "")
    if not session:
        raise WorkspaceToolError("session is required")
    if not text.strip():
        raise WorkspaceToolError("text is required")
    if is_home_session(session):
        raise WorkspaceToolError("the home session cannot be continued as a topic chat")
    if session.startswith(("ses_dlg_", "delegation:", "a2a-")):
        raise WorkspaceToolError("delegate sessions cannot be continued")
    ws, meta = _find_session(host, session)
    if ws is None:
        raise WorkspaceToolError(f"unknown session: {session}")
    wanted_ws = str(args.get("workspace") or "").strip()
    if wanted_ws and str(_workspace(host, wanted_ws).id) != str(ws.id):
        raise WorkspaceToolError(f"session {session} is not in workspace {wanted_ws}")
    channel = str(meta.get("channel") or meta.get("origin_channel") or "")
    if channel in {"delegate", "delegation"}:
        raise WorkspaceToolError("delegate sessions cannot be continued")
    home, parent = _home_parts(host)
    queue_chat(
        home,
        parent,
        ws,
        text=text,
        session=session,
        title=str(meta.get("title") or ""),
        action="attach",
        then=str(args.get("then") or ""),
    )
    return {"ok": True, "workspace": str(ws.id), "session": session}


def _later_add(host, args: dict) -> dict:
    ws = _workspace(host, args.get("workspace"))
    text = str(args.get("text") or "")
    conn = None
    try:
        conn = _open_store(ws)
        mission = create_later(conn, str(ws.id), text)
        return {"ok": True, "id": str(mission["mission_id"]), "workspace": str(ws.id)}
    except (mission_store.MissionError, ValueError) as exc:
        raise WorkspaceToolError(str(exc)) from exc
    finally:
        if conn is not None:
            conn.close()


def _later_remove(host, args: dict) -> dict:
    mission_id = str(args.get("id") or "").strip()
    if not mission_id:
        raise WorkspaceToolError("id is required")
    for ws in host.list_workspaces():
        if _is_shared(ws):
            continue
        conn = None
        try:
            conn = _open_store(ws)
            if mission_store.get_mission(conn, mission_id) is None:
                continue
            dismiss_later(conn, str(ws.id), mission_id)
            return {"ok": True, "id": mission_id, "workspace": str(ws.id)}
        except mission_store.MissionError as exc:
            raise WorkspaceToolError(str(exc)) from exc
        finally:
            if conn is not None:
                conn.close()
    raise WorkspaceToolError(f"unknown later item: {mission_id}")


def run(name: str, args: dict[str, Any]) -> dict[str, Any]:
    parent = str(os.environ.get("AGENTS_PARENT_SESSION") or "")
    if not is_home_session(parent):
        raise WorkspaceToolError("workspace tools are only available in the home session")
    host = Host.from_env()
    if name == "workspace.list":
        return {"ok": True, "workspaces": _workspace_rows(host)}
    if name == "workspace.create":
        return _create_workspace(args)
    if name == "chat.start":
        return _start_chat(host, args)
    if name == "team.start":
        return _start_team(host, args)
    if name == "chat.continue":
        return _continue_chat(host, args)
    if name == "later.add":
        return _later_add(host, args)
    if name == "later.remove":
        return _later_remove(host, args)
    raise WorkspaceToolError(f"unknown workspace tool: {name}")


def main(argv: list[str] | None = None) -> int:
    try:
        parts = list(sys.argv[1:] if argv is None else argv)
        if len(parts) != 2:
            raise WorkspaceToolError("usage: python -m klanker.workspace_tool NAME JSON")
        try:
            args = json.loads(parts[1])
        except json.JSONDecodeError as exc:
            raise WorkspaceToolError(f"tool arguments are not JSON: {exc}") from exc
        if not isinstance(args, dict):
            raise WorkspaceToolError("tool arguments must be one JSON object")
        result = run(str(parts[0]), args)
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception as exc:  # noqa: BLE001 - the wire asks for one stderr error text
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
