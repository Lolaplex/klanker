"""Shared user-plane resolution helpers.

The user plane is the per-human store under ``<host>/users/<uid>``.  This
module deliberately contains no sync worker logic; it is the small common
resolution layer used by onboarding, prompt construction, management API
routes, and user-store replication.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Mapping


def is_shared_workspace(ws) -> bool:
    """Fail-closed shared-workspace check used for every private-memory read."""
    try:
        fn = getattr(ws, "is_shared", None)
        return bool(callable(fn) and fn())
    except Exception:  # noqa: BLE001 - privacy gate fails closed
        return True


def is_container_workspace(ws, *, env: Mapping[str, str] | None = None) -> bool:
    """Effective container boundary, fail-closed on policy-resolution errors."""
    if ws is None:
        return False
    try:
        from agents_workspace.runtime import isolation_of

        return isolation_of(ws, env) == "container"
    except Exception:  # noqa: BLE001 - older runtime: use the raw manifest field
        return str(getattr(ws, "isolation", "") or "").strip().lower() == "container"


def user_plane_memory(ws, *, env: Mapping[str, str] | None = None) -> Path | None:
    """Initialized user-plane memory dir for a solo local workspace, else None.

    Shared/multi-member workspaces and container executions get no owner
    profile under any circumstance.  Explicit ``AGENTS_USER_DIR``/``AGENTS_USER``
    win when valid; otherwise the host owner user is used.  Missing or malformed
    state fails closed to None rather than to a legacy private path.
    """
    env_map = os.environ if env is None else env
    if ws is None or is_shared_workspace(ws) or is_container_workspace(ws, env=env_map):
        return None
    raw_dir = str(env_map.get("AGENTS_USER_DIR") or "").strip()
    if raw_dir:
        udir = Path(raw_dir).expanduser()
        return udir / "memory" if (udir / "user.json").is_file() else None
    host = getattr(ws, "host", None)
    if host is None:
        return None
    try:
        raw_user = str(env_map.get("AGENTS_USER") or "").strip()
        if raw_user:
            try:
                user = host.resolve_user(raw_user, create=False)
                return Path(user.memory)
            except Exception:  # noqa: BLE001 - explicit bad user is not owner
                return None
        owner_fn = getattr(host, "owner_user_id", None)
        exists_fn = getattr(host, "user_exists", None)
        user_fn = getattr(host, "user", None)
        if not (callable(owner_fn) and callable(exists_fn) and callable(user_fn)):
            return None
        uid = str(owner_fn(create=False) or "").strip()
        if uid and exists_fn(uid):
            return Path(user_fn(uid).memory)
    except Exception:  # noqa: BLE001 - profile lookup must never break a turn
        return None
    return None


def hardened_workspace_env(ws, base: Mapping[str, str] | None = None, **kwargs) -> dict[str, str]:
    """``ws.env(...)`` plus klanker-side shared-room hardening.

    agents-workspace currently keys ``AGENTS_WORKDIR_LOCK`` on the raw
    ``sync_policy == "shared"`` field, while the privacy boundary is the
    broader ``is_shared()`` predicate (explicit shared OR multi-member).
    Klanker cannot patch the sibling package, so every child-turn env it
    assembles goes through here: multi-party workspaces are always locked
    and never carry user-plane identity, even for legacy member-row-only
    shared rooms.  The shared check itself is fail-closed.
    """
    env = ws.env(base, **kwargs) if base is not None else ws.env(**kwargs)
    if is_shared_workspace(ws):
        env["AGENTS_WORKDIR_LOCK"] = "1"
        env.pop("AGENTS_USER", None)
        env.pop("AGENTS_USER_DIR", None)
    return env


def user_memory_candidates(ws) -> list[Path]:
    """Private USER/profile candidates in precedence order for ``ws``.

    User plane first for solo local workspaces, legacy workspace/host
    locations after it for unmigrated installs.  Shared and container
    workspaces return an empty list — legacy mirrors are exactly the
    privacy bypass this ordering replaces.
    """
    out: list[Path] = []
    plane = user_plane_memory(ws)
    if plane is not None:
        out.extend((Path(plane) / "USER.md", Path(plane) / "profile.md"))
    if ws is None or is_shared_workspace(ws) or is_container_workspace(ws):
        return []
    memory = getattr(ws, "memory", None)
    if memory is not None:
        root = Path(memory)
        out.extend((root / "USER.md", root / "profile.md", root / "user" / "USER.md"))
    host = getattr(ws, "host", None)
    host_dir = getattr(host, "dir", None)
    if host_dir:
        out.append(Path(host_dir) / "memory" / "USER.md")
    # Exact-path dedupe while preserving precedence (a user dir can be a
    # legacy memory path in very old test fixtures).
    deduped: list[Path] = []
    seen: set[str] = set()
    for path in out:
        key = str(path)
        if key not in seen:
            seen.add(key)
            deduped.append(path)
    return deduped


class UserPlaneUnavailable(ValueError):
    """The installed agents-workspace has no initialized user-plane API."""


def resolve_or_create_user(host, raw: str = ""):
    """Resolve ``raw`` through agents-workspace, creating the owner by default."""
    if not callable(getattr(host, "resolve_user", None)) or not callable(
            getattr(host, "ensure_owner_user", None)):
        raise UserPlaneUnavailable("agents-workspace user plane unavailable")
    text = str(raw or "").strip()
    if text and text not in ("local", "web"):
        return host.resolve_user(text, create=True)
    return host.ensure_owner_user()


def workspace_from_dir(workspace_dir: str | Path | None):
    """Best-effort Host/Workspace reconstruction from a ``<host>/workspaces/<id>`` path."""
    if workspace_dir is None:
        return None
    try:
        ws_dir = Path(workspace_dir)
        if ws_dir.name == "work":
            ws_dir = ws_dir.parent
        if ws_dir.parent.name != "workspaces":
            return None
        from agents_workspace import Host

        host = Host.open(ws_dir.parent.parent)
        if host.workspace_exists(ws_dir.name):
            return host.workspace(ws_dir.name)
    except Exception:  # noqa: BLE001 - path-only probes stay best-effort
        return None
    return None
