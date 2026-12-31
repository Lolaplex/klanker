"""Polled operator overview: waiting, running, finished, planned, goal, later."""
from __future__ import annotations

import json
import logging
import re
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"}
_RESULT_WINDOW_SEC = 7 * 86400
_RUN_STATE: dict[tuple[str, str, str], dict[str, Any]] = {}
_RESULT_CACHE: dict[tuple[str, str, str], dict[str, Any]] = {}


def _reset_state() -> None:
    _RUN_STATE.clear()
    _RESULT_CACHE.clear()


def _parse_time(value: Any) -> datetime | None:
    if isinstance(value, (int, float)) and value:
        return datetime.fromtimestamp(float(value), timezone.utc)
    text = str(value or "").strip()
    if not text:
        return None
    try:
        row = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if row.tzinfo is None:
        row = row.replace(tzinfo=timezone.utc)
    return row.astimezone(timezone.utc)


def _epoch(value: Any) -> float:
    row = _parse_time(value)
    return row.timestamp() if row is not None else 0.0


def _iso(row: datetime) -> str:
    return row.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _now_iso() -> str:
    return _iso(datetime.now(timezone.utc))


def _open_store(ws):
    from agents_store.db import connect

    from .store_domains import ensure_domains

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _synced_sessions(ws) -> dict[str, dict]:
    try:
        from agents_relay.storeproj import synced_sessions

        rows = synced_sessions(ws).get("live") or {}
        return {str(sid): meta for sid, meta in rows.items() if isinstance(meta, dict)}
    except Exception:  # noqa: BLE001 - one unreadable projection is an empty chat set
        return {}


def _authoritative_session_personas(ws) -> dict[str, str]:
    """Persona per session from the relay session registry, when available.

    The message projection (``_synced_sessions``) only knows the persona a
    message carried; the registry knows the session owner. Empty when relay
    or traces are unavailable — callers fall back to the projection.
    """
    try:
        from agents_relay.workspaces import list_sessions
    except Exception:  # noqa: BLE001 - relay session registry unavailable
        return {}
    try:
        rows = list_sessions(ws, include_empty=True, include_internal=True)
    except Exception:  # noqa: BLE001 - no traces plane means no registry rows
        return {}
    out: dict[str, str] = {}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        persona = str(row.get("persona") or "")
        sid = str(row.get("id") or "")
        if sid and persona:
            out[sid] = persona
    return out


def _is_home(session: str) -> bool:
    try:
        from .orchestrator_home import is_home_session

        return bool(is_home_session(session))
    except Exception:  # noqa: BLE001
        return str(session or "").startswith("ses_home_")


def _is_delegate(session: str, meta: dict | None = None) -> bool:
    meta = meta or {}
    return (
        str(session or "").startswith(("ses_dlg_", "delegation:", "a2a-"))
        or str(meta.get("channel") or "") == "delegate"
        or str(meta.get("origin_channel") or "") == "delegate"
    )


def _is_routine(session: str, meta: dict | None = None) -> bool:
    meta = meta or {}
    return (
        str(session or "").startswith("routine:")
        or str(meta.get("channel") or "") == "routine"
        or str(meta.get("origin_channel") or "") == "routine"
    )


def _skip_session(session: str, meta: dict | None = None) -> bool:
    return _is_home(session) or _is_delegate(session, meta) or _is_routine(session, meta)


def _active_pairs() -> set[tuple[str, str]]:
    try:
        from agents_relay import web

        return {(str(ws), str(sid)) for ws, sid in web.active_sessions()}
    except Exception:  # noqa: BLE001 - without the web plane nothing runs here
        return set()


def _sort_time(row: dict) -> float:
    return _epoch(row.get("created_at") or row.get("at"))


def _waiting_cards(host, ws, sessions: dict[str, dict] | None = None) -> list[dict]:
    from agents_store import needsyou_store

    from . import waiting

    sessions = sessions if sessions is not None else _synced_sessions(ws)
    rows: list[dict] = []
    try:
        rows.extend(dict(row) for row in waiting.entries(host, workspace=str(ws.id)))
    except Exception:  # noqa: BLE001 - live waiting rows never hide stored items
        log.exception("waiting entries unavailable for %s", ws.id)
    conn = None
    try:
        conn = _open_store(ws)
        for row in needsyou_store.list_items(conn, status="open"):
            item = dict(row)
            item["workspace"] = str(ws.id)
            rows.append(item)
    except Exception:  # noqa: BLE001 - a missing store means no stored items
        pass
    finally:
        if conn is not None:
            conn.close()

    seen: set[str] = set()
    cards: list[dict] = []
    for item in sorted(rows, key=_sort_time):
        ident = str(item.get("id") or "").strip()
        if not ident or ident in seen or ident.startswith("seen:"):
            continue
        seen.add(ident)
        session = str(item.get("session") or "")
        meta = sessions.get(session, {})
        if session and _skip_session(session, meta):
            continue
        created = str(item.get("created_at") or "") or _now_iso()
        card = {
            "key": f"waiting:{ident}",
            "kind": "waiting",
            "title": str(item.get("title") or item.get("text") or item.get("type") or "Needs you"),
            "at": created,
            "item": item,
        }
        if session:
            card["session"] = session
        cards.append(card)
    return cards


def _parse_plan(preview: str) -> list[dict]:
    rows = []
    for raw in str(preview or "").splitlines():
        line = raw.strip()
        if len(line) < 2:
            continue
        mark, text = line[0], line[1:].strip()
        state = {"✓": "done", "→": "now", "○": "open"}.get(mark)
        if state and text:
            rows.append({"text": text, "state": state})
    return rows


def _plan_window(rows: list[dict]) -> list[dict]:
    if len(rows) <= 3:
        return list(rows)
    current = next((index for index, row in enumerate(rows) if row["state"] == "now"), -1)
    if current >= 0:
        start = max(0, min(current - 1, len(rows) - 3))
    elif any(row["state"] == "done" for row in rows):
        start = len(rows) - 3
    else:
        start = 0
    return list(rows[start:start + 3])


def _run_entry(run_id: str) -> dict | None:
    try:
        from agents_relay import web

        with web._ACTIVE_LOCK:
            return web._ACTIVE.get(str(run_id or ""))
    except Exception:  # noqa: BLE001
        return None


def _ingest_work_rows(state: dict, rows: list[dict]) -> None:
    for row in rows:
        try:
            seq = int(row.get("seq") or 0)
        except (TypeError, ValueError):
            seq = 0
        state["seq"] = max(int(state.get("seq") or 0), seq)
        data = row.get("data") if isinstance(row.get("data"), dict) else {}
        kind = str(data.get("type") or row.get("event") or "")
        tool = str(data.get("tool") or "")
        if kind == "tool_start" and tool:
            state["tool"] = tool
        if kind in ("tool_end", "tool_progress") and tool == "todo_list":
            steps = _parse_plan(str(data.get("result_preview") or ""))
            if steps:
                state["steps"] = steps


def _starting_chat(ws, run_id: str, session: str) -> dict:
    """A chat whose first message has not reached the store yet, from its run."""
    from . import teams

    try:
        order = json.loads((ws.relay_state / "runs" / run_id / "request.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {
        "title": _plain(order.get("text"))[:80],
        "persona": str(order.get("persona") or ""),
        "team": teams.team_id_for(ws, session),
    }


def _team_bits(ws, session: str, meta: dict) -> dict:
    """Who is in a team and what it said last, or nothing."""
    from . import teams

    row = teams.load(ws, str(meta.get("team") or "")) if meta.get("team") else None
    if row is None:
        return {}
    names = {member["id"]: member["name"] for member in teams.members(ws, row)}
    said = []
    for event in sorted(_session_events(ws, session), key=lambda item: _epoch(item.get("ts"))):
        role, text = _message_parts(event)
        if role == "user" and not text.startswith("[team] "):
            said = []
        elif role == "assistant" and text:
            who = str((event.get("metadata") or {}).get("persona") or event.get("persona") or "")
            said.append({"name": names.get(who, who), "text": _plain(text)[:200]})
    return {
        "kind": "team",
        "messages": said[-2:],
        "count": len(said),
        "limit": teams.limit_of(row.get("team") or {}),
        "members": list(names),
    }


def _running_helpers(host) -> dict[tuple[str, str], list[float]]:
    """Start times of the running helpers, by the chat that ordered them."""
    from . import jobs

    found: dict[tuple[str, str], list[float]] = {}
    for job_ws in host.list_workspaces():
        try:
            running = jobs.supervisor_for(job_ws).list_runs(ws_id=str(job_ws.id), status="running")
        except Exception:  # noqa: BLE001 - one bad job plane means no helpers there
            continue
        root = Path(getattr(job_ws, "relay_state", "") or (Path(job_ws.dir) / "relay")) / "runs"
        for job in running:
            task_id = str(job.get("run_id") or "")
            if not task_id:
                continue
            try:
                origin = json.loads((root / task_id / "origin.json").read_text("utf-8"))
            except (OSError, ValueError):
                continue
            session = str(origin.get("session") or "")
            if session:
                key = (str(origin.get("workspace") or job_ws.id), session)
                found.setdefault(key, []).append(float(job.get("started_at") or 0) or time.time())
    return found


def _helper_cards(ws, sessions: dict[str, dict], active: set[tuple[str, str]], helpers: dict) -> list[dict]:
    """A chat that has answered while its helpers still run."""
    cards = []
    for (ws_id, session), starts in sorted(helpers.items()):
        meta = sessions.get(session)
        if ws_id != str(ws.id) or (ws_id, session) in active or meta is None or _skip_session(session, meta):
            continue
        cards.append({
            "key": f"work:{session}",
            "kind": "work",
            "title": str(meta.get("title") or "Chat"),
            "at": _iso(datetime.fromtimestamp(min(starts), timezone.utc)),
            "session": session,
            "persona": str(meta.get("persona") or ""),
            "steps": [], "done": 0, "total": 0, "tool": "",
            "helpers": len(starts),
        })
    return cards


def _work_cards(ws, sessions: dict[str, dict], active: set[tuple[str, str]], helpers: dict) -> list[dict]:
    try:
        from agents_relay import web
        from agents_relay.run_journal import RunJournal
    except Exception:  # noqa: BLE001
        return []

    cards = []
    live_runs: set[str] = set()
    for active_ws, active_session in active:
        live_info = web.active_run_info(active_ws, active_session)
        if live_info and not live_info.get("done"):
            live_runs.add(str(live_info.get("run_id") or ""))
    for ws_id, session in sorted(active):
        if ws_id != str(ws.id) or _skip_session(session, sessions.get(session, {})):
            continue
        info = web.active_run_info(ws_id, session)
        if not info or info.get("done"):
            continue
        run_id = str(info.get("run_id") or "")
        if not run_id:
            continue
        live_runs.add(run_id)
        key = (ws_id, session, run_id)
        state = _RUN_STATE.setdefault(key, {"seq": 0, "steps": [], "tool": ""})
        entry = _run_entry(run_id)
        journal = entry.get("journal") if isinstance(entry, dict) else None
        if journal is None:
            journal = RunJournal(ws.relay_state / "runs")
        try:
            _ingest_work_rows(state, journal.read_after(run_id, int(state.get("seq") or 0)))
        except Exception:  # noqa: BLE001 - a broken journal must not break polling
            log.exception("run journal unreadable for %s", run_id)
        steps = list(state.get("steps") or [])
        meta = sessions.get(session) or _starting_chat(ws, run_id, session)
        started = _parse_time(info.get("started_at")) or datetime.now(timezone.utc)
        cards.append({
            "key": f"work:{session}",
            "kind": "work",
            "title": str(meta.get("title") or "Chat"),
            "at": _iso(started),
            "session": session,
            "persona": str(meta.get("persona") or ""),
            "steps": _plan_window(steps),
            "done": sum(1 for row in steps if row.get("state") == "done"),
            "total": len(steps),
            "tool": str(state.get("tool") or ""),
            "helpers": len(helpers.get((ws_id, session)) or ()),
            **_team_bits(ws, session, meta),
        })
    for key in list(_RUN_STATE):
        if key[2] not in live_runs:
            _RUN_STATE.pop(key, None)
    return cards


def _message_parts(event: dict) -> tuple[str, str]:
    meta = event.get("metadata") if isinstance(event.get("metadata"), dict) else {}
    role = str(event.get("role") or meta.get("role") or "")
    text = str(event.get("text") or meta.get("content") or "")
    return role, text


def _session_events(ws, session: str) -> list[dict]:
    try:
        from agents_relay.storeproj import union_events
        from agents_relay.temporary import traces_dir
        from agents_traces.store import TraceStore

        local = [
            event.to_dict() if hasattr(event, "to_dict") else dict(event)
            for event in TraceStore(traces_dir(ws, session)).iter_events(session_id=session)
        ]
        return union_events(ws, session, local)
    except Exception:  # noqa: BLE001 - a chat without local traces can still be synced-only
        try:
            from agents_relay.storeproj import union_events

            return union_events(ws, session, [])
        except Exception:  # noqa: BLE001
            return []


def _is_image(row: dict) -> bool:
    name = str(row.get("name") or "").lower()
    mime = str(row.get("mime") or "").lower()
    return mime.startswith("image/") or Path(name).suffix in _IMAGE_EXTS


def _result_bits(ws, session: str, last_active: str, text: str) -> dict:
    key = (str(ws.id), session, last_active)
    cached = _RESULT_CACHE.get(key)
    if cached is not None:
        return dict(cached)
    for old in list(_RESULT_CACHE):
        if old[:2] == key[:2] and old != key:
            _RESULT_CACHE.pop(old, None)

    events = _session_events(ws, session)
    user_times = [
        _epoch(event.get("ts"))
        for event in events
        if _message_parts(event)[0] == "user" and _epoch(event.get("ts"))
    ]
    last_user = max(user_times, default=0.0)

    try:
        from agents_relay import artifacts as relay_artifacts

        artifact_rows = [
            row for row in relay_artifacts.list_workspace_artifacts(ws, session=session)
            if isinstance(row, dict) and not relay_artifacts.is_upload(row)
        ]
    except Exception:  # noqa: BLE001 - no artifact index means no files
        artifact_rows = []
    produced = [
        row for row in artifact_rows
        if last_user and _epoch(row.get("created_at")) > last_user
    ]
    produced.sort(key=lambda row: _epoch(row.get("created_at")), reverse=True)

    added_values = []
    removed_values = []
    for event in events:
        if str(event.get("type") or "") != "file_edit" or _epoch(event.get("ts")) <= last_user:
            continue
        if event.get("lines_added") is not None and event.get("lines_removed") is not None:
            try:
                added_values.append(int(event.get("lines_added") or 0))
                removed_values.append(int(event.get("lines_removed") or 0))
            except (TypeError, ValueError):
                pass

    images = [row for row in produced if _is_image(row) and str(row.get("url") or "")]
    files = [row for row in produced if not _is_image(row)]
    bits: dict[str, Any] = {"text": text}
    if images:
        bits.update({
            "kind": "images",
            "images": [str(row.get("url") or "") for row in images[:3]],
            "file_count": len(images),
        })
    elif files:
        bits.update({
            "kind": "result",
            "files": [str(row.get("name") or row.get("id") or "") for row in files[:3]],
            "file_count": len(files),
        })
        if added_values:
            bits["added"] = sum(added_values)
            bits["removed"] = sum(removed_values)
    else:
        bits["kind"] = "answer"
    _RESULT_CACHE[key] = dict(bits)
    if len(_RESULT_CACHE) > 500:
        _RESULT_CACHE.pop(next(iter(_RESULT_CACHE)), None)
    return bits


def _plain(text: Any) -> str:
    """One line for a card, without the marks of the formatting."""
    out = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", str(text or ""))
    out = re.sub(r"(^|\s)(#{1,6}|[-*+]|>)\s+", r"\1", out)
    return " ".join(re.sub(r"\*\*|__|`+", "", out).split())


def _result_cards(ws, sessions: dict[str, dict], active: set[tuple[str, str]], waiting: list[dict]) -> list[dict]:
    waiting_sessions = {str((card.get("item") or {}).get("session") or card.get("session") or "") for card in waiting}
    now = time.time()
    candidates = []
    for session, meta in sessions.items():
        if _skip_session(session, meta):
            continue
        if (str(ws.id), session) in active or session in waiting_sessions:
            continue
        if str(meta.get("last_role") or "") != "assistant":
            continue
        last_active = str(meta.get("last_active") or "")
        stamp = _epoch(last_active)
        if not stamp or now - stamp > _RESULT_WINDOW_SEC:
            continue
        candidates.append((stamp, session, meta, last_active))
    candidates.sort(key=lambda row: (row[0], row[1]), reverse=True)
    cards = []
    for _stamp, session, meta, last_active in candidates[:3]:
        text = _plain(meta.get("last_message"))
        if text.endswith("[interrupted]"):
            text = text.removesuffix("[interrupted]").rstrip()
            if not text:
                continue
        bits = _result_bits(ws, session, last_active, text)
        title = str(meta.get("title") or text or "Chat")
        card = {
            "key": f"chat:{session}",
            "kind": str(bits.pop("kind", "answer")),
            "title": title,
            "at": last_active,
            "session": session,
            **bits,
        }
        cards.append(card)
    return cards


def _date_card(ws, planned_rows: list[dict] | None = None) -> dict | None:
    if planned_rows is None:
        try:
            from . import planned

            planned_rows = planned.rows()
        except Exception:  # noqa: BLE001 - no schedule plane means no date card
            return None
    rows = planned_rows
    now = datetime.now(timezone.utc)
    horizon = now + timedelta(days=7)
    best: tuple[datetime, dict] | None = None
    for row in rows:
        if str(row.get("scope") or "") != "workspace" or str(row.get("workspace") or "") != str(ws.id):
            continue
        when = _parse_time(row.get("next_run"))
        if when is None or when < now or when > horizon:
            continue
        if best is None or when < best[0]:
            best = (when, row)
    if best is None:
        return None
    when, row = best
    stamp = _iso(when)
    return {
        "key": f"date:{ws.id}",
        "kind": "date",
        "title": str(row.get("text") or row.get("name") or "Planned"),
        "at": stamp,
        "when": stamp,
    }


def _goal_card(conn, ws) -> dict | None:
    from agents_store import mission_store

    goal_id = f"goal-{ws.id}"
    goal = mission_store.get_mission(conn, goal_id)
    meta = (goal or {}).get("meta") or {}
    text = str(meta.get("title") or "").strip()
    if not goal or not text or meta.get("dismissed") or str(meta.get("status") or "") == "archived":
        return None
    done = 0
    total = 0
    for mission in mission_store.list_missions(conn, include_archived=True):
        if str(mission.get("mission_id") or "") == goal_id:
            continue
        row = mission.get("meta") or {}
        if row.get("dismissed") or bool(row.get("auto_managed")):
            continue
        total += 1
        if str(row.get("status") or "") == "done":
            done += 1
    return {
        "key": f"goal:{ws.id}",
        "kind": "goal",
        "title": text,
        "at": str(meta.get("updated_at") or meta.get("created_at") or "") or _now_iso(),
        "text": text,
        "done": done,
        "total": total,
    }


def _later_card(conn, ws) -> dict | None:
    from .later import later_items

    rows = later_items(conn)
    if not rows:
        return None
    items = []
    for mission in rows[:3]:
        meta = mission.get("meta") or {}
        items.append({
            "id": str(mission.get("mission_id") or ""),
            "title": str(meta.get("title") or ""),
        })
    first_meta = rows[0].get("meta") or {}
    return {
        "key": f"later:{ws.id}",
        "kind": "later",
        "title": "Later",
        "at": str(first_meta.get("created_at") or "") or _now_iso(),
        "items": items,
        "count": len(rows),
    }


def workspace_cards(host, ws, planned_rows: list[dict] | None = None, helpers: dict | None = None) -> list[dict]:
    sessions = _synced_sessions(ws)
    active = _active_pairs()
    waiting = _waiting_cards(host, ws, sessions)
    helpers = _running_helpers(host) if helpers is None else helpers
    asking = {(str(ws.id), str((c.get("item") or {}).get("session") or c.get("session") or "")) for c in waiting}
    work = _work_cards(ws, sessions, active, helpers) + _helper_cards(ws, sessions, active | asking, helpers)
    results = _result_cards(ws, sessions, active | set(helpers), waiting)
    session_cards = [c for c in waiting + work + results if c.get("session")]
    needs_auth = any(
        not str((sessions.get(str(c.get("session") or "")) or {}).get("persona") or "")
        for c in session_cards
    )
    auth_personas = _authoritative_session_personas(ws) if needs_auth else {}
    for card in session_cards:
        sid = str(card.get("session") or "")
        resolved = str((sessions.get(sid) or {}).get("persona") or "") or auth_personas.get(sid, "")
        if resolved or not card.get("persona"):
            card["persona"] = resolved
    tail: list[dict] = []
    date = _date_card(ws, planned_rows)
    if date is not None:
        tail.append(date)
    conn = None
    try:
        conn = _open_store(ws)
        goal = _goal_card(conn, ws)
        if goal is not None:
            tail.append(goal)
        later = _later_card(conn, ws)
        if later is not None:
            tail.append(later)
    except Exception:  # noqa: BLE001 - store-backed cards are absent before the first store write
        log.debug("store cards unavailable for %s", ws, exc_info=True)
    finally:
        if conn is not None:
            conn.close()
    return waiting + work + results + tail


def overview_payload(host) -> dict:
    rows = []
    try:
        from . import planned

        planned_rows = planned.rows()
    except Exception:  # noqa: BLE001 - no schedule plane means no date cards
        planned_rows = []
    helpers = _running_helpers(host)
    for ws in host.list_workspaces():
        try:
            cards = workspace_cards(host, ws, planned_rows, helpers)
        except Exception:  # noqa: BLE001 - one bad workspace never blanks the overview
            log.exception("overview cards failed for %s", getattr(ws, "id", ""))
            cards = []
        rows.append({
            "id": str(ws.id),
            "name": str(ws.label or ws.id),
            "cards": cards,
        })
    return {"ok": True, "workspaces": rows}


def set_goal(host, workspace_id: str, text: str) -> dict:
    matches = [ws for ws in host.list_workspaces() if str(ws.id) == str(workspace_id)]
    if not matches:
        raise LookupError(f"workspace not found: {workspace_id}")
    ws = matches[0]
    clean = " ".join(str(text or "").split())[:500]
    conn = None
    try:
        from agents_store import mission_store

        conn = _open_store(ws)
        goal_id = f"goal-{ws.id}"
        existing = mission_store.get_mission(conn, goal_id)
        if clean:
            if existing is None:
                mission_store.create_mission(
                    conn,
                    title=clean,
                    workspace_id=str(ws.id),
                    mission_id=goal_id,
                    auto_managed=False,
                    actor="klanker",
                )
            else:
                mission_store.update_mission(
                    conn, goal_id, title=clean, status="active", auto_managed=False, actor="klanker")
        elif existing is not None:
            mission_store.update_mission(conn, goal_id, status="archived", actor="klanker")
    finally:
        if conn is not None:
            conn.close()
    return {"ok": True, "workspace": str(ws.id), "text": clean}


class MoveError(ValueError):
    def __init__(self, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.status = status


def _user_messages(ws, session: str) -> list[tuple[float, str]]:
    rows = []
    for event in _session_events(ws, session):
        role, text = _message_parts(event)
        if role == "user" and text.strip():
            rows.append((_epoch(event.get("ts")), text.strip()))
    rows.sort()
    return rows


def move_chat(host, workspace_id: str, session: str, target_id: str) -> dict:
    from agents_relay import web
    from agents_relay.workspaces import delete_session

    from . import chat_orders
    from .orchestrator_home import home_session_id, home_workspace
    from .ownership import owner_uid

    source_id = str(workspace_id or "").strip()
    target_id = str(target_id or "").strip()
    session = str(session or "").strip()
    if not source_id or not target_id or not session:
        raise MoveError("workspace, session and to are required", 400)
    workspaces = {str(ws.id): ws for ws in host.list_workspaces()}
    source = workspaces.get(source_id)
    target = workspaces.get(target_id)
    if source is None:
        raise MoveError(f"workspace not found: {source_id}", 404)
    if target is None:
        raise MoveError(f"workspace not found: {target_id}", 404)
    if target_id == source_id:
        raise MoveError("the target workspace is already the chat's workspace")
    if target.is_shared():
        raise MoveError("shared workspaces cannot be move targets")
    meta = _synced_sessions(source).get(session, {})
    if _is_home(session) or _is_delegate(session, meta):
        raise MoveError("this chat cannot be moved")

    if chat_orders.retarget_queued(host, session, source_id, target_id):
        persona = str(meta.get("persona") or getattr(source, "default_persona", "default") or "default")
        delete_session(source, persona, session)
        return {"ok": True, "workspace": target_id, "session": session}

    user_rows = _user_messages(source, session)
    if len(user_rows) != 1:
        raise MoveError("only a chat with exactly one user message can be moved")
    text = user_rows[0][1]

    info = web.active_run_info(source_id, session)
    if info and info.get("active"):
        web.stop_session(source_id, session, wait_sec=0)

    home = home_workspace(host)
    if home is None:
        raise MoveError("no workspace yet", 404)
    uid = str(owner_uid(host, create=False) or "")
    chat_orders.queue_chat(
        home,
        home_session_id(uid),
        target,
        text=text,
        session=session,
        title=str(meta.get("title") or text),
        action="move",
        user_id=uid,
    )
    persona = str(meta.get("persona") or getattr(source, "default_persona", "default") or "default")
    delete_session(source, persona, session)
    return {"ok": True, "workspace": target_id, "session": session}


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    if len(parts) == 3 and parts[1] == "v1" and parts[2] == "overview":
        return True
    if len(parts) == 5 and parts[1] == "v1" and parts[2] == "workspaces" and parts[4] == "goal":
        return True
    return len(parts) == 4 and parts[1] == "v1" and parts[2] == "chats" and parts[3] == "move"


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _read_required_json(h: Any) -> dict | None:
    body = h._read_json()
    if body is None:
        return None
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return None
    return body


def _write_error(h: Any, status: int, message: str) -> None:
    try:
        h._write_json({"ok": False, "error": message}, status)
    except Exception:  # noqa: BLE001
        h.send_error(status, message)


def _dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    del query
    parts = _parts(path)
    if len(parts) == 3 and parts[2] == "overview":
        if method != "GET":
            h.send_error(405, "method not allowed")
            return True
        h._write_json(overview_payload(_host()), 200)
        return True
    if len(parts) == 5 and parts[2] == "workspaces" and parts[4] == "goal":
        if method != "PUT":
            h.send_error(405, "method not allowed")
            return True
        body = _read_required_json(h)
        if body is None:
            return True
        ws_id = urllib.parse.unquote(str(parts[3]))
        try:
            h._write_json(set_goal(_host(), ws_id, str(body.get("text") or "")), 200)
        except LookupError as exc:
            _write_error(h, 404, str(exc))
        except Exception as exc:  # noqa: BLE001
            _write_error(h, 400, str(exc))
        return True
    if len(parts) == 4 and parts[2] == "chats" and parts[3] == "move":
        if method != "POST":
            h.send_error(405, "method not allowed")
            return True
        body = _read_required_json(h)
        if body is None:
            return True
        try:
            result = move_chat(
                _host(),
                str(body.get("workspace") or ""),
                str(body.get("session") or ""),
                str(body.get("to") or ""),
            )
            h._write_json(result, 200)
        except MoveError as exc:
            _write_error(h, exc.status, str(exc))
        return True
    h.send_error(404, "unknown overview route")
    return True


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle the overview routes; caller pre-filters with :func:`route_match`."""
    try:
        return _dispatch(h, method, path, query)
    except Exception as exc:  # noqa: BLE001
        log.exception("overview route failed for %s %s: %s", method, path, exc)
        _write_error(h, 500, f"overview route failed: {exc}")
        return True
