"""Team personas in one ordinary chat.

A team is a workspace persona with a ``team`` object. Its role says nothing:
every start sets the role of all personas to ``specialist``.  The chat itself stays an
ordinary web session; ``session:team`` binds it to the team and chat orders
pass the word from one speaker to the next.

A team for one chat needs no persona: then ``session:team`` holds the team
object itself.  A reader that knows only ids finds no such team and shows an
ordinary chat.
"""
from __future__ import annotations

import json
import logging
import re
import urllib.parse
from pathlib import Path
from typing import Any

log = logging.getLogger("klanker.teams")

# The answer that ends a team round: the lead closes, nobody speaks after.
ENOUGH = "Enough"
DEFAULT_LIMIT = 12
# After so many checks the lead sums up, however well it goes.
MAX_CHECKS = 3
CHECK = "[team] Check: "
LAST_WORD = "[team] Last word: "


def _store_db(ws) -> Path:
    return Path(getattr(ws, "store_db", "") or (Path(ws.dir) / "store.db"))


def _connect(ws):
    from agents_store.db import connect

    conn = connect(_store_db(ws), check_same_thread=False)
    from .store_domains import ensure_domains

    ensure_domains(conn)
    return conn


def _write_attr(ws, session: str, attr: str, value: str) -> None:
    from agents_store.ingest import ingest

    from .msgsync import actor, local_node_id, next_seq
    from agents_wire.hlc import fresh_ord

    conn = _connect(ws)
    try:
        node = local_node_id()
        origin = actor("relay", node, f"{session}:team")
        ingest(conn, origin, next_seq(conn, origin), fresh_ord(conn, node),
               [(f"session:{session}", attr, str(value), bool(value))])
    finally:
        conn.close()


def _read_attr(ws, session: str, attr: str) -> str:
    try:
        conn = _connect(ws)
        try:
            row = conn.execute(
                "SELECT v FROM v_current WHERE e = ? AND a = ?",
                (f"session:{session}", attr)).fetchone()
            return str(row[0] or "") if row else ""
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - a team lookup must never stop a chat
        return ""


def team_id_for(ws, session: str) -> str:
    """Team id bound to one session."""
    session = str(session or "").strip()
    return _read_attr(ws, session, "session:team") if session else ""


def load(ws, team_id: str) -> dict[str, Any] | None:
    """Workspace persona row for ``team_id`` when it really is a team."""
    pid = str(team_id or "").strip()
    if pid.startswith("{"):
        try:
            team = json.loads(pid)
        except ValueError:
            return None
        if not isinstance(team, dict) or not isinstance(team.get("members"), list):
            return None
        return {"id": pid, "name": "", "team": team, "system_append": str(team.get("how") or "")}
    if not pid or "/" in pid or "\\" in pid or ".." in pid:
        return None
    row = _persona(ws, pid)
    if not isinstance(row, dict) or not isinstance(row.get("team"), dict):
        return None
    return row


def _persona(ws, pid: str) -> dict[str, Any] | None:
    try:
        from agents_relay.workspaces import get_persona

        row = get_persona(ws, pid)
    except Exception:  # noqa: BLE001
        row = None
    if row is None:
        try:
            data = json.loads((Path(ws.personas) / pid / "persona.json").read_text(encoding="utf-8"))
            row = data if isinstance(data, dict) else None
        except (OSError, ValueError):
            row = None
    return row if isinstance(row, dict) else None


def valid(manifest: dict[str, Any], ws=None) -> str:
    """Error text for a bad team manifest, ``""`` for a valid one."""
    team = manifest.get("team") if isinstance(manifest, dict) else None
    if not isinstance(team, dict):
        return 'a team manifest needs a "team" object'
    members = team.get("members")
    if not isinstance(members, list):
        members = []
    members = [str(item or "").strip() for item in members]
    members = [item for item in members if item]
    if len(members) != len(set(members)):
        return "team members must be unique"
    if not 2 <= len(members) <= 6:
        return "a team needs 2 to 6 members"
    lead = str(team.get("lead") or "").strip()
    if lead not in members:
        return "the team lead must be one of its members"
    try:
        limit = int(team.get("limit", 12))
    except (TypeError, ValueError):
        return "the team limit must be a number from 2 to 50"
    if not 2 <= limit <= 50:
        return "the team limit must be from 2 to 50"
    if ws is not None:
        for pid in members:
            row = _persona(ws, pid)
            if row is None:
                return f"team member does not exist: {pid}"
            if row.get("accepts_messages") is False:
                return f"team member does not accept messages: {pid}"
    return ""


def limit_of(team: dict[str, Any]) -> int:
    """How many messages a team exchanges before its lead checks the progress."""
    try:
        return max(2, int(team.get("limit") or DEFAULT_LIMIT))
    except (TypeError, ValueError):
        return DEFAULT_LIMIT


def for_chat(ws, people: list[str], *, lead: str = "", limit: Any = None, how: str = "") -> str:
    """The value that binds one chat to these members, or ``ValueError``."""
    ids = [str(pid or "").strip() for pid in people]
    team: dict[str, Any] = {"members": ids, "lead": str(lead or "").strip() or (ids[0] if ids else "")}
    if limit is not None:
        team["limit"] = limit
    if str(how or "").strip():
        team["how"] = str(how).strip()
    problem = valid({"team": team}, ws)
    if problem:
        raise ValueError(problem)
    if limit is not None:
        team["limit"] = int(limit)
    return json.dumps(team, ensure_ascii=False)


def bind(ws, session: str, team_id: str) -> dict[str, Any]:
    """Make ``session`` a chat of this team; returns the team object."""
    row = load(ws, team_id)
    if row is None:
        raise ValueError(f"unknown team: {team_id}")
    problem = valid(row, ws)
    if problem:
        raise ValueError(problem)
    _write_attr(ws, session, "session:team", str(team_id))
    return row["team"]


def start(host, ws, team_id: str, text: str, choice: dict[str, Any] | None = None) -> dict[str, Any]:
    """Create the team chat and queue its first turn with the lead."""
    del host  # delivery is host-wide; the order itself belongs to the workspace
    from . import chat_orders

    session = chat_orders.mint_session_id()
    team = bind(ws, session, team_id)
    choice = choice or {}
    order = {
        "text": str(text or ""),
        "session": session,
        "workspace": str(ws.id),
        "persona": str(team.get("lead") or ""),
    }
    for key in ("provider", "model", "reasoning", "turn_mode", "acp_mode", "thought_level", "speed"):
        if str(choice.get(key) or ""):
            order[key] = str(choice[key])
    chat_orders.add(ws, order)
    return {"ok": True, "session": session}


def members(ws, team: dict[str, Any]) -> list[dict[str, Any]]:
    out = []
    for pid in (team.get("team") or {}).get("members") or []:
        row = _persona(ws, str(pid)) or {"id": str(pid)}
        out.append({"id": str(pid), "name": str(row.get("name") or pid)})
    return out


def _mentions(text: str, members: list[dict[str, Any]]) -> list[str]:
    """Ids of the members addressed with ``@``, in the order of the text.

    A member answers to id, name and first name; the longest match wins.
    """
    names: dict[str, str] = {}
    for member in members:
        first = member["name"].split()[0] if member["name"].split() else ""
        for key in (member["id"], member["name"], first):
            if key:
                names.setdefault(key.lower(), member["id"])
    if not names:
        return []
    known = "|".join(re.escape(key) for key in sorted(names, key=len, reverse=True))
    return [names[hit.lower()] for hit in re.findall(rf"(?i)(?<!\w)@({known})(?!\w)", str(text or ""))
            if hit.lower() in names]


def _mention_not_self(text: str, members: list[dict[str, Any]], speaker: str) -> str:
    return next((pid for pid in reversed(_mentions(text, members)) if pid != speaker), "")


def speaker_for(ws, session: str, text: str) -> str:
    """Speaker for one message of the person in a team chat."""
    tid = team_id_for(ws, session)
    row = load(ws, tid) if tid else None
    if row is None:
        return ""
    team = row.get("team") or {}
    return next(iter(_mentions(text, members(ws, row))), "") or str(team.get("lead") or "")


def _orders_dir(ws) -> Path:
    return Path(getattr(ws, "relay_state", "") or (Path(ws.dir) / "relay")) / "orders"


def drop_orders(ws, session: str) -> None:
    """A fresh message of the person supersedes waiting machine-to-machine turns."""
    session = str(session or "")
    for path in _orders_dir(ws).glob("*.json"):
        try:
            row = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(row, dict) and str(row.get("session") or "") == session and str(
                row.get("text") or "").startswith("[team] "):
            path.unlink(missing_ok=True)


def prepare_turn(ws, session: str, text: str) -> str:
    """Resolve the speaker of a person turn and drop stale team orders."""
    speaker = speaker_for(ws, session, text)
    if speaker:
        drop_orders(ws, session)
    return speaker


def _trace_messages(ws, session: str) -> list[dict[str, Any]]:
    from agents_traces.store import TraceStore

    rows = []
    try:
        events = TraceStore(traces_dir=Path(ws.traces)).iter_events(session_id=session, event_type="message")
        for ev in events:
            meta = getattr(ev, "metadata", None) or {}
            rows.append({
                "ts": str(getattr(ev, "ts", "") or ""),
                "role": str(meta.get("role") or ""),
                "content": str(meta.get("content") or meta.get("prompt") or ""),
                "metadata": meta,
            })
    except Exception:  # noqa: BLE001 - missing traces mean no follow-up
        log.debug("team trace read failed", exc_info=True)
    return sorted(rows, key=lambda row: row["ts"])


def _turn_end(meta: dict[str, Any]) -> str:
    """``question``, ``failed``, ``limit`` or ``""`` for the last answer of a turn."""
    from agents_relay.turn_end import turn_end

    return str(turn_end(meta).get("kind") or "")


def next_step(row: dict[str, Any], people: list[dict[str, Any]], messages: list[dict[str, Any]]) -> dict[str, str]:
    """What follows the newest answer of a team chat.

    ``state`` is ``go`` (with ``persona`` and ``text`` of the next turn),
    ``done``, or why it stands still: ``question``, ``failed``, ``limit``,
    ``empty``.
    """
    team = row.get("team") or {}
    lead = str(team.get("lead") or "")
    cut = -1
    for index, item in enumerate(messages):
        if item["role"] == "user" and not item["content"].startswith(("[team] ", "[resume] ")):
            cut = index
    if cut >= 0 and messages[cut]["content"].strip() == ENOUGH:
        return {"state": "done"}
    turn = messages[cut + 1:]
    answers = [item for item in turn if item["role"] == "assistant"]
    if not answers:
        return {"state": "empty"}
    newest = answers[-1]
    stopped = _turn_end(newest["metadata"])
    if stopped:
        return {"state": stopped}
    told = [item["content"] for item in turn if item["role"] == "user"]
    if any(text.startswith(LAST_WORD) for text in told):
        return {"state": "done"}
    speaker = str(newest["metadata"].get("persona") or "")
    named = _mention_not_self(newest["content"], people, speaker)
    if not named and speaker == lead:
        return {"state": "done"}
    if not named and not speaker:
        return {"state": "done"}
    n, every = len(answers), limit_of(team)
    if n >= every * MAX_CHECKS:
        return {"state": "go", "persona": lead, "text": (
            f"{LAST_WORD}the team has exchanged {n} messages and ends here. Give the user the result "
            "and say what is still open. Name nobody.")}
    # The lead who has just passed the word is checked after the next answer.
    if speaker != lead and n // every > sum(text.startswith(CHECK) for text in told):
        return {"state": "go", "persona": lead, "text": (
            f"{CHECK}{n} messages so far. If the last ones brought the task forward, say what is "
            "missing and name who goes on. If not, give the user the result and what is open, and name nobody.")}
    if not named:
        return {"state": "go", "persona": lead,
                "text": "[team] Everybody named has answered. Go on or give the user the result."}
    name = next((member["name"] for member in people if member["id"] == speaker), speaker)
    return {"state": "go", "persona": named, "text": f"[team] {name} spoke to you. Read the chat and answer."}


def after_turn(host, ws, session: str, status: str, *, request: dict[str, Any] | None = None) -> None:
    """Pass the word in a finished team turn, or let the team end."""
    del host  # orders are workspace-local; delivery belongs to the host loop
    session = str(session or "")
    if str(status or "") != "done" or not session:
        return
    tid = team_id_for(ws, session)
    if not tid:
        return
    row = load(ws, tid)
    if row is None:
        return
    step = next_step(row, members(ws, row), _trace_messages(ws, session))
    if step["state"] != "go":
        return
    text = step["text"]
    from . import chat_orders

    order = chat_orders.build_order(ws, session, text=text, session=session, workspace=str(ws.id))
    if not order.get("user_id") and isinstance(request, dict):
        from .interrupted_turns import _REQUEST_KEYS

        order = {
            key: str(request[key]) for key in _REQUEST_KEYS
            if key not in ("workdir", "project") and isinstance(request.get(key), str) and request[key]
        }
        order.update({
            "text": text,
            "session": session,
            "workspace": str(ws.id),
            "_home_session": session,
            "_home_user": str(request.get("user") or ""),
        })
    order["persona"] = step["persona"]
    order["_team_order"] = True
    chat_orders.add(ws, order)


def brief(ws, session: str, persona: str) -> str:
    """Role text for the current speaker of a team chat."""
    tid = team_id_for(ws, session)
    row = load(ws, tid) if tid else None
    if row is None:
        return ""
    team = row.get("team") or {}
    lead = str(team.get("lead") or "")
    lines = [
        "You are speaking in a team chat.",
        "Members:",
    ]
    for member in members(ws, row):
        marker = " (lead)" if member["id"] == lead else ""
        detail = ""
        try:
            row_member = _persona(ws, member["id"]) or {}
            detail = str(row_member.get("role_description") or "").strip()
            if not detail:
                detail = " ".join(str(row_member.get("system_append") or "").split())[:160]
        except Exception:  # noqa: BLE001
            detail = ""
        lines.append(f"- {member['name']} / {member['id']}{marker}" + (f": {detail}" if detail else ""))
    how = str(row.get("system_append") or "").strip()
    if how:
        lines += ["", "How this team works:", how]
    lines += [
        "",
        "Everybody reads the whole chat before answering.",
        "Use @name or @id to give the word to one other member.",
        "Without need of an answer, name nobody. The team ends when the lead names nobody: "
        "the last message of the lead is the result for the user, so it says what came out and what is open.",
        "Nobody writes files at the same time. Writing is the task of the lead, "
        "or of the one the lead names.",
    ]
    current = str(persona or "")
    if current and current == lead:
        lines.append("You lead. The user wants these members to talk about it, so hear at least one of "
                     "them before you give the result.")
    if current:
        lines.append(f"You are the current speaker: {current}.")
    return "\n".join(lines)


def persona_route(h, method: str, path: str, query: dict[str, str]) -> bool:
    """Refuse a bad team manifest; everything else goes on to the ordinary route."""
    parts = path.rstrip("/").split("/")
    if len(parts) not in (5, 6) or parts[1] != "v1" or parts[2] != "workspaces" or parts[4] != "personas":
        return False
    creating = method == "POST" and len(parts) == 5
    updating = method == "PATCH" and len(parts) == 6
    if not (creating or updating):
        return False
    body = h._read_json()
    if body is None:
        return True  # already answered as unreadable
    h._klanker_unread_body = body
    if not isinstance(body, dict):
        return False
    try:
        from .mgmt import _resolve_ws
    except Exception:  # noqa: BLE001
        return False
    ws_ref = urllib.parse.unquote(parts[3])
    try:
        ws = _resolve_ws(ws_ref)
    except Exception:  # noqa: BLE001
        return False
    pid = str(body.get("id") or "").strip() if creating else urllib.parse.unquote(parts[5])
    try:
        from agents_relay.workspaces import get_persona

        existing = get_persona(ws, pid) if pid else None
    except Exception:  # noqa: BLE001
        existing = None
    final = dict(existing or {})
    final.update(body)
    final["id"] = pid
    if final.get("team") is None:
        return False
    try:
        from agents_relay.http_adapter import _check_secret

        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
    except Exception:  # noqa: BLE001
        h.send_error(401, "unauthorized")
        return True
    problem = valid(final, ws)
    if problem:
        h.send_error(400, problem)
        return True
    return False


def route(h, method: str, path: str, query: dict[str, str]) -> bool:
    """HTTP surface for teams. Wired next to the other additive klanker routes."""
    parts = path.rstrip("/").split("/")
    # /v1/teams/start takes the members of one chat, /v1/teams/<id>/start a saved team.
    if parts[1:3] != ["v1", "teams"] or len(parts) not in (4, 5) or parts[-1] != "start":
        return False
    if method != "POST":
        h.send_error(405)
        return True
    try:
        from .mgmt import _operator_edge_allowed, _resolve_ws
    except Exception:  # noqa: BLE001
        h.send_error(503, "teams unavailable")
        return True
    if not _operator_edge_allowed(h, query, "teams"):
        return True
    body = h._read_json() or {}
    ws_id = str(body.get("workspace") or "").strip()
    if not ws_id:
        h.send_error(400, "workspace is required")
        return True
    try:
        ws = _resolve_ws(ws_id)
    except Exception:  # noqa: BLE001
        h.send_error(404, "unknown workspace")
        return True
    text = str(body.get("text") or "").strip()
    if not text:
        h.send_error(400, "text is required")
        return True
    try:
        host = getattr(h, "host", None)
        if host is None:
            from agents_workspace import Host

            host = Host.from_env()
        if len(parts) == 4:
            people = body.get("members")
            team_id = for_chat(ws, people if isinstance(people, list) else [], lead=str(body.get("lead") or ""),
                               limit=body.get("limit"), how=str(body.get("how") or ""))
        else:
            team_id = urllib.parse.unquote(parts[3])
        out = start(host, ws, team_id, text, body)
    except ValueError as exc:
        h.send_error(400, str(exc))
        return True
    h._write_json(out, 200)
    return True
