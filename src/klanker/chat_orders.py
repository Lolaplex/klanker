"""File queue for chats the home turn asks to start or continue."""
from __future__ import annotations

import json
import logging
import os
import time
import uuid
from pathlib import Path
from typing import Any

log = logging.getLogger("klanker.chat_orders")

_GIVE_UP_SEC = 24 * 3600.0
_SERVER_ERROR_SEC = 120.0


def mint_session_id() -> str:
    """Same shape as the web app's freshly minted chat session id."""
    return f"ses_{uuid.uuid4().hex[:12]}"


def _orders_dir(ws) -> Path:
    return Path(getattr(ws, "relay_state", "") or (Path(ws.dir) / "relay")) / "orders"


def add(home_ws, order: dict[str, Any]) -> str:
    """Queue one order atomically in the home workspace; returns its id."""
    row = dict(order)
    row.setdefault("created_at", time.time())
    order_id = f"{time.time_ns()}-{uuid.uuid4().hex[:8]}"  # sent in the order they were given
    path = _orders_dir(home_ws) / f"{order_id}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(row, ensure_ascii=False), "utf-8")
    os.replace(tmp, path)
    return order_id


def retarget_queued(host, session: str, workspace: str, target: str) -> bool:
    """Rewrite one still-queued order for ``session`` to another workspace."""
    session = str(session or "")
    workspace = str(workspace or "")
    target = str(target or "")
    if not session or not workspace or not target:
        return False
    for ws in host.list_workspaces():
        folder = _orders_dir(ws)
        if not folder.is_dir():
            continue
        for path in sorted(folder.glob("*.json")):
            try:
                row = json.loads(path.read_text("utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(row, dict):
                continue
            if str(row.get("session") or "") != session or str(row.get("workspace") or "") != workspace:
                continue
            row["workspace"] = target
            tmp = path.with_name(path.name + ".tmp")
            tmp.write_text(json.dumps(row, ensure_ascii=False), "utf-8")
            os.replace(tmp, path)
            return True
    return False


def build_order(home_ws, home_session: str, *, text: str, session: str, workspace: str,
                user_id: str = "") -> dict[str, Any]:
    """One chat-stream request inheriting the running home turn's picks."""
    from .interrupted_turns import _REQUEST_KEYS
    from .job_results import running_request

    running = running_request(home_ws, home_session)
    row = {
        key: running[key]
        for key in _REQUEST_KEYS
        # The folder belongs to the workspace, not to the one who asks.
        if key not in ("workdir", "project") and isinstance(running.get(key), str) and running[key]
    }
    row.update({
        "text": str(text or ""),
        "session": str(session or ""),
        "workspace": str(workspace or ""),
        "persona": str(running.get("persona") or "default"),
    })
    if not row.get("user_id") and user_id:
        row["user_id"] = str(user_id)
    row["_home_session"] = str(home_session or "")
    row["_home_user"] = str(running.get("user") or "")
    row["created_at"] = time.time()
    return row


def queue_chat(home_ws, home_session: str, target_ws, *, text: str, session: str,
               title: str = "", action: str = "create", user_id: str = "",
               mission_id: str = "", choice: dict[str, str] | None = None,
               members: list[str] | None = None, then: str = "") -> dict[str, Any]:
    """Queue a chat order, leave its route card in the home chat and await its result."""
    from .chat_results import remember
    from agents_relay.workspaces import set_session_title

    from .orchestrator_home import record_route_card

    clean_title = " ".join(str(title or "").split())[:160]
    if clean_title:
        set_session_title(target_ws, session, clean_title)
    order = build_order(
        home_ws,
        home_session,
        text=text,
        session=session,
        workspace=str(target_ws.id),
        user_id=user_id,
    )
    order.update(choice or {})
    if mission_id:
        order["mission_id"] = str(mission_id)
    # First the await: a chat that ends quickly must find it.
    remember(home_ws, home_session, order, title=clean_title or str(text or "")[:60], then=then)
    add(home_ws, order)
    record_route_card(
        home_ws,
        home_session,
        {
            "action": action,
            "session_id": session,
            "workspace": str(target_ws.id),
            "mission_title": clean_title or str(text or "")[:60],
            "members": members or [],
        },
        label=str(getattr(target_ws, "label", "") or ""),
        user=str(order.get("_home_user") or ""),
        user_id=str(order.get("user_id") or ""),
    )
    payload = {
        "workspace": str(getattr(target_ws, "id", "") or ""),
        "workspace_label": str(getattr(target_ws, "label", "") or getattr(target_ws, "id", "") or ""),
        "home_workspace": str(getattr(home_ws, "id", "") or ""),
        "home_session": str(home_session or ""),
        "session": str(session or ""),
        "action": "attach" if action == "attach" else "create",
    }
    try:
        from agents_relay.events import emit_event

        emit_event("chat.routed", payload, workspace=payload["workspace"])
    except Exception:  # noqa: BLE001 - relay events are best-effort and never block queueing
        pass
    return order


def _record_failed_start(ws, order: dict[str, Any], status: int) -> None:
    from agents_traces.assemble import record_message
    from agents_traces.store import TraceStore

    # Ordered in Klanker's chat: it is told there. Else the chat itself says it.
    session = str(order.get("_home_session") or order.get("session") or "")
    try:
        record_message(
            session,
            "assistant",
            f"could not be started: HTTP {int(status)}",
            store=TraceStore(traces_dir=Path(ws.traces)),
            channel="web",
            workspace=str(ws.id),
            user=str(order.get("_home_user") or ""),
            user_id=str(order.get("user_id") or ""),
            persona=str(order.get("persona") or ""),
            producer="klanker.chat_orders",
        )
    except Exception:  # noqa: BLE001 - the dropped order is already loud in the log
        log.exception("failed chat start for %s could not be recorded", order.get("session"))


def _note_mission_started(host, order: dict[str, Any]) -> None:
    mission_id = str(order.get("mission_id") or "").strip()
    workspace = str(order.get("workspace") or "").strip()
    if not mission_id or not workspace:
        return
    try:
        from agents_store.db import connect

        from .peers import note_mission_person
        from .store_domains import ensure_domains

        matches = [ws for ws in host.list_workspaces() if str(ws.id) == workspace]
        if not matches:
            return
        conn = connect(matches[0].dir / "store.db", check_same_thread=False)
        try:
            ensure_domains(conn)
            note_mission_person(host, conn, mission_id)
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - a delivered chat must not fail on this note
        log.debug("mission owner note failed", exc_info=True)


def deliver_due(host, send) -> int:
    """Deliver queued chat orders once; retryable HTTP states stay queued."""
    from .chat_results import forget

    started = 0
    for ws in host.list_workspaces():
        for path in sorted(_orders_dir(ws).glob("*.json")):
            try:
                order = json.loads(path.read_text("utf-8"))
                if not isinstance(order, dict):
                    raise ValueError("order is not an object")
                text = str(order["text"])
                str(order["session"])
                str(order["workspace"])
            except (OSError, ValueError, KeyError, TypeError):
                log.warning("unreadable chat order dropped: %s", path)
                path.unlink(missing_ok=True)
                continue
            status = int(send(order, text) or 0)
            if status == 200:
                started += 1
                _note_mission_started(host, order)
                path.unlink(missing_ok=True)
                continue
            age = time.time() - float(order.get("created_at") or 0)
            if status in (0, 409, 503) and age < _GIVE_UP_SEC:
                continue
            if status >= 500 and age < _SERVER_ERROR_SEC:
                continue
            log.error("chat order for %s refused: HTTP %s", order.get("session"), status)
            path.unlink(missing_ok=True)
            forget(ws, str(order.get("session") or ""))
            _record_failed_start(ws, order, status)
    return started
