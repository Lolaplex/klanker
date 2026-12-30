"""Chats the home chat ordered report back there when they are finished.

``relay/awaits/<session>.json`` in the home workspace means: this chat still
has to report. It is host-local like the origins of helper jobs and survives a
restart. A finished chat leaves a ``[result]`` card, which costs no model call.
Only an order with something left to do, or a failure, wakes the home chat.
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

log = logging.getLogger("klanker.chat_results")

MARK = "[chat-results]"
_MARK_RE = re.compile(re.escape(MARK) + r" round (\d+)")
_GIVE_UP_SEC = 14 * 86400.0
# A chat that waits for the person needs no look at every tick.
_LOOK_AGAIN_SEC = 15.0
_CARD_CAP = 600
_TEXT_CAP = 8000
_later: dict[str, float] = {}


def _dir(ws) -> Path:
    return Path(ws.relay_state) / "awaits"


def _read(path: Path) -> dict[str, Any]:
    try:
        row = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return row if isinstance(row, dict) else {}


def remember(home_ws, home_session: str, order: dict[str, Any], *, title: str = "", then: str = "") -> None:
    """The chat of ``order`` reports to ``home_session`` when it is finished."""
    from .chat_orders import build_order
    from .job_results import running_request

    found = _MARK_RE.match(str(running_request(home_ws, home_session).get("text") or ""))
    row = {
        "session": str(order["session"]),
        "workspace": str(order["workspace"]),
        "title": str(title or ""),
        "then": str(then or "").strip(),
        "round": (int(found.group(1)) if found else 0) + 1,
        "created_at": time.time(),
        "home": build_order(home_ws, home_session, text="", session=home_session,
                            workspace=str(home_ws.id), user_id=str(order.get("user_id") or "")),
    }
    path = _dir(home_ws) / f"{row['session']}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(row, ensure_ascii=False), "utf-8")
    os.replace(tmp, path)


def forget(home_ws, session: str) -> None:
    (_dir(home_ws) / f"{session}.json").unlink(missing_ok=True)


def _retarget(row: dict[str, Any], host) -> Any:
    """The workspace of the chat now; the person can move a chat."""
    from .overview import _synced_sessions

    known = host.workspace(row["workspace"]) if host.workspace_exists(row["workspace"]) else None
    if known is not None and row["session"] in _synced_sessions(known):
        return known
    return next((ws for ws in host.list_workspaces() if row["session"] in _synced_sessions(ws)), known)


def _pending(host, session: str) -> bool:
    """Something of this chat still runs or is about to."""
    from .overview import _active_pairs

    if any(sid == session for _ws, sid in _active_pairs()):
        return True
    for room in host.list_workspaces():
        state = Path(room.relay_state)
        for pattern in ("orders/*.json", "waiting/*.json", "runs/*/origin.json"):
            if any(_read(path).get("session") == session for path in state.glob(pattern)):
                return True
    return False


def outcome(ws, session: str, since: float) -> tuple[str, str] | None:
    """``(status, last answer)`` of a chat where nothing runs; ``None`` while it waits."""
    from . import teams
    from .overview import _epoch, _message_parts, _session_events

    rows = []
    for event in sorted(_session_events(ws, session), key=lambda item: _epoch(item.get("ts"))):
        role, text = _message_parts(event)
        if role in ("user", "assistant"):
            meta = event.get("metadata") if isinstance(event.get("metadata"), dict) else {}
            rows.append({
                "role": role, "content": text, "at": _epoch(event.get("ts")),
                "metadata": {**meta, "persona": meta.get("persona") or event.get("persona") or ""},
            })
    # Time stamps can be whole seconds.
    if not rows or rows[-1]["role"] != "assistant" or rows[-1]["at"] < int(since):
        return None
    last = rows[-1]
    kind = teams._turn_end(last["metadata"])
    if kind == "failed":
        return "failed", str(last["metadata"].get("error") or last["content"])
    if kind:
        return None
    if last["metadata"].get("interrupted"):
        return "stopped", ""
    row = teams.load(ws, teams.team_id_for(ws, session))
    if row is not None and teams.next_step(row, teams.members(ws, row), rows)["state"] != "done":
        return None
    return "done", last["content"]


def _message(row: dict[str, Any], ws, status: str, text: str) -> str:
    from .job_results import max_waves

    lines = [f"{MARK} round {row['round']}"]
    if status == "failed":
        lines.append("A chat you started broke off. Tell the user in one or two sentences what happened "
                     "and what can be done. Start it again only when the reason is gone.")
    else:
        lines.append("A chat you started is finished. The user already sees its result as a card here, "
                     "so do not repeat it. Do now what was left to do.")
    if row["then"]:
        lines.append(f"Left to do, as you noted it: {row['then']}")
    if int(row["round"]) >= max_waves():
        lines.append("This was the last automatic round. Start nothing new now: tell the user where "
                     "things stand and what you need.")
    head = {"session": row["session"], "workspace": str(ws.id), "title": row["title"], "status": status}
    body = text.strip()
    if len(body) > _TEXT_CAP:
        body = body[:_TEXT_CAP] + "\n(cut; the chat has the rest)"
    return "\n".join([*lines, "", f"[chat] {json.dumps(head, ensure_ascii=False)}", body or "(no text)"])


def deliver_finished(host) -> int:
    """Report every ordered chat that is finished; returns how many."""
    from . import chat_orders, teams
    from .orchestrator_home import record_result_card
    from .overview import _plain

    told = 0
    for home_ws in host.list_workspaces():
        for path in sorted(_dir(home_ws).glob("*.json")):
            if time.monotonic() < _later.get(str(path), 0.0):
                continue
            row = _read(path)
            if not row.get("session") or not isinstance(row.get("home"), dict):
                log.error("unreadable chat await dropped: %s", path)
                path.unlink(missing_ok=True)
                continue
            session, since = str(row["session"]), float(row.get("created_at") or 0)
            if _pending(host, session):
                continue
            ws = _retarget(row, host)
            found = outcome(ws, session, since) if ws is not None else None
            if found is None:
                if time.time() - since > _GIVE_UP_SEC:
                    path.unlink(missing_ok=True)
                    _later.pop(str(path), None)
                else:
                    _later[str(path)] = time.monotonic() + _LOOK_AGAIN_SEC
                continue
            _later.pop(str(path), None)
            path.unlink(missing_ok=True)
            status, text = found
            if status == "stopped":  # the person did that and needs no report
                continue
            told += 1
            home = row["home"]
            team = teams.load(ws, teams.team_id_for(ws, session)) or {}
            record_result_card(home_ws, str(home["session"]), {
                "session_id": session,
                "workspace": str(ws.id),
                "workspace_label": str(getattr(ws, "label", "") or ""),
                "title": str(row.get("title") or ""),
                "status": status,
                "text": _plain(text)[:_CARD_CAP],
                "members": list((team.get("team") or {}).get("members") or []),
            }, user=str(home.get("_home_user") or ""), user_id=str(home.get("user_id") or ""))
            if row.get("then") or status == "failed":
                chat_orders.add(home_ws, {**home, "text": _message(row, ws, status, text)})
    return told
