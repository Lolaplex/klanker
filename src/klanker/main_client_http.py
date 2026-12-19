"""Operator HTTP surface for the singular main client + specialist roster
(klanker MAIN-1 downstream).

Routes:

- ``GET   /v1/main-client`` — the one user-plane main-client profile
- ``PATCH /v1/main-client`` — mutate name/avatar/default_model/system_prompt/
  voice_profile only; ``id`` and ``created_at`` are immutable, unknown keys
  are rejected at the userplane layer and mirrored here as 400s
- ``GET   /v1/specialists?workspace=`` — role=specialist persona roster with
  reachability/activity status; equal-rank client personas are never listed

Auth identity is fail-closed: the shared operator edge authenticates the
caller, the user plane resolves to the host owner plane only, and no
client-supplied user/identity claim is ever consulted.
"""
from __future__ import annotations

from typing import Any

from agents_workspace import userplane as up

from .specialists import list_all_specialists


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    return (
        (len(parts) == 3 and parts[1] == "v1" and parts[2] == "main-client")
        or (len(parts) == 3 and parts[1] == "v1" and parts[2] == "specialists")
    )


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _owner_user(host):
    """Fail-closed owner-plane resolution; never client-identity-driven.

    Resolution never CREATES the owner: on a fresh hub host the owner plane
    is adopted through user convergence, and minting it here (even as a
    read side effect) would sever that adoption. No owner yet is a loud
    503, not a silent mint.
    """
    try:
        uid = str(host.owner_user_id(create=False) or "") \
            if callable(getattr(host, "owner_user_id", None)) else ""
        if not uid:
            return None
        return host.resolve_user(uid, create=False)
    except Exception:  # noqa: BLE001 - unavailable plane is a loud 503 at the edge
        return None


def _get_main_client(h: Any) -> None:
    host = _host()
    user = _owner_user(host)
    if user is None:
        h.send_error(503, "user plane unavailable")
        return
    try:
        profile = up.ensure_main_client(user)
    except ValueError as exc:
        h.send_error(409, str(exc))
        return
    h._write_json({"ok": True, "main_client": profile}, 200)


def _patch_main_client(h: Any) -> None:
    body = h._read_json()
    if body is None:
        return
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return
    host = _host()
    user = _owner_user(host)
    if user is None:
        h.send_error(503, "user plane unavailable")
        return
    try:
        profile = up.update_main_client(user, body)
    except ValueError as exc:
        h.send_error(400, str(exc))
        return
    h._write_json({"ok": True, "main_client": profile}, 200)


def _get_specialists(h: Any, query: dict[str, str]) -> None:
    host = _host()
    rows = list_all_specialists(host, workspace=str(query.get("workspace") or ""))
    h._write_json({"ok": True, "specialists": rows}, 200)


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle ``/v1/main-client`` and ``/v1/specialists``; caller pre-filters."""
    parts = _parts(path)
    if parts[2] == "main-client":
        if method == "GET":
            _get_main_client(h)
        elif method == "PATCH":
            _patch_main_client(h)
        else:
            h.send_error(405, "method not allowed")
        return True
    if parts[2] == "specialists":
        if method != "GET":
            h.send_error(405, "method not allowed")
            return True
        _get_specialists(h, query)
        return True
    h.send_error(404, "unknown main-client route")
    return True
