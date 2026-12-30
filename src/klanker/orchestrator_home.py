"""The home chat: the layer above the workspaces.

It is one ordinary lead session per user in the home workspace. Its workspace
tools start or continue chats explicitly; a ``[route]`` card stays here, and a
``[result]`` card follows when the chat is finished, so the home chat shows and
remembers what was ordered where. Everything else is answered here by the same
engine.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any

ROUTE_MARK = "[route]"
RESULT_MARK = "[result]"
_PREFIX = "ses_home_"


def home_session_id(uid: str = "") -> str:
    clean = str(uid or "").strip()
    return _PREFIX + (hashlib.sha256(clean.encode()).hexdigest()[:12] if clean else "local")


def is_home_session(session: str) -> bool:
    return str(session or "").startswith(_PREFIX)


def home_workspace(host):
    rows = list(host.list_workspaces())
    return next((ws for ws in rows if getattr(ws, "is_home", False)), None) or (rows[0] if rows else None)


def _common(ws, *, user: str = "", user_id: str = "") -> dict[str, Any]:
    from pathlib import Path

    from agents_traces.store import TraceStore

    return {
        "store": TraceStore(traces_dir=Path(ws.traces)), "channel": "web", "workspace": str(ws.id),
        "user": user, "user_id": user_id, "producer": "klanker.orchestrator_home",
    }


def _card(result: dict[str, Any], label: str = "") -> dict[str, Any]:
    return {
        **({"members": result["members"]} if result.get("members") else {}),
        "action": str(result.get("action") or ""),
        "mission_id": str(result.get("mission_id") or ""),
        "mission_title": str(result.get("mission_title") or ""),
        "session_id": str(result.get("session_id") or ""),
        "workspace": str(result.get("workspace") or ""),
        "workspace_label": label,
    }


def record_route_card(ws, session: str, result: dict[str, Any], *, label: str = "",
                      user: str = "", user_id: str = "") -> None:
    """Write only the assistant route card of a routing decision."""
    from agents_traces.assemble import record_message

    record_message(
        session,
        "assistant",
        f"{ROUTE_MARK} {json.dumps(_card(result, label), ensure_ascii=False)}",
        **_common(ws, user=user, user_id=user_id),
    )


def record_result_card(ws, session: str, card: dict[str, Any], *, user: str = "", user_id: str = "") -> None:
    """Write what a chat ordered here came to."""
    from agents_traces.assemble import record_message

    record_message(
        session,
        "assistant",
        f"{RESULT_MARK} {json.dumps(card, ensure_ascii=False)}",
        **_common(ws, user=user, user_id=user_id),
    )
