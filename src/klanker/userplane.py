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


def user_plane_memory(
    ws,
    *,
    env: Mapping[str, str] | None = None,
    actor: object = None,
) -> Path | None:
    """Initialized memory dir for the explicitly resolved actor plane.

    An actor never inherits or falls back to the host owner.  Explicit
    ``AGENTS_USER_DIR``/``AGENTS_USER`` env wins only when no actor was
    supplied (legacy solo inspection paths); per-actor turns pass ``actor``
    and resolve exactly that uid on this host.  Containers remain planeless.
    """
    env_map = os.environ if env is None else env
    if ws is None or is_container_workspace(ws, env=env_map):
        return None
    host = getattr(ws, "host", None)
    if host is None:
        return None
    try:
        from .actorplane import resolve_actor_plane_uid

        uid = resolve_actor_plane_uid(ws, actor)
        if uid:
            try:
                return Path(host.resolve_user(uid, create=False).memory)
            except Exception:  # noqa: BLE001 - unknown/nonlocal plane is no plane
                return None
        if actor is not None:
            # A supplied but unresolvable actor is planeless, never owner.
            return None
        if is_shared_workspace(ws):
            return None
        raw_dir = str(env_map.get("AGENTS_USER_DIR") or "").strip()
        if raw_dir:
            udir = Path(raw_dir).expanduser()
            return udir / "memory" if (udir / "user.json").is_file() else None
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
        owner = str(owner_fn(create=False) or "").strip()
        if owner and exists_fn(owner):
            return Path(user_fn(owner).memory)
    except Exception:  # noqa: BLE001 - profile lookup must never break a turn
        return None
    return None


def _resolved_actor_user(ws, actor: object):
    """Resolve actor input to an initialized local user object, or None."""
    try:
        from .actorplane import resolve_actor_plane_uid

        uid = resolve_actor_plane_uid(ws, actor)
    except Exception:  # noqa: BLE001
        uid = ""
    if not uid:
        # A User object is already resolved and needs no registry lookup.
        if hasattr(actor, "id") and hasattr(actor, "dir"):
            return actor
        return None
    try:
        return ws.host.resolve_user(uid, create=False)
    except Exception:  # noqa: BLE001 - unresolved actor means no user plane
        return None


def hardened_workspace_env(
    ws,
    base: Mapping[str, str] | None = None,
    *,
    actor: object = None,
    **kwargs,
) -> dict[str, str]:
    """``ws.env(...)`` plus the per-actor user-plane boundary.

    ``actor`` is the already-resolved user-plane uid (or actor tuple carrying
    ``uid``).  A resolvable actor is passed explicitly as ``ws.env(user=uid)``;
    when agents-workspace's legacy shared-room zero-exception gate drops the
    vars, klanker restores exactly that initialized local plane because the
    execution-locality ruling makes this host the actor's own device.  No
    actor — or an actor that does not resolve locally — means no user plane
    at all, never owner fallback.  Containers stay planeless unconditionally.
    Multi-party workspaces remain workdir-locked fail-closed.
    """
    user = _resolved_actor_user(ws, actor)
    if user is not None:
        kwargs["user"] = user
    env = ws.env(base, **kwargs) if base is not None else ws.env(**kwargs)
    if is_shared_workspace(ws):
        env["AGENTS_WORKDIR_LOCK"] = "1"
    role = str(kwargs.get("role") or "").strip().lower()
    container = role == "container" or is_container_workspace(ws, env=base)
    if user is None or container:
        env.pop("AGENTS_USER", None)
        env.pop("AGENTS_USER_DIR", None)
    else:
        env["AGENTS_USER"] = str(user.id)
        env["AGENTS_USER_DIR"] = str(user.dir)
    return env


def user_memory_candidates(ws, *, actor: object = None) -> list[Path]:
    """Private USER/profile candidates in precedence order for ``ws``.

    With an actor tuple/uid, that actor's initialized local plane leads.
    Owner actors in solo workspaces keep the one-release legacy mirror
    fallback; non-owner/shared actors never inherit workspace residue.
    Without an actor the legacy solo-only inspection order is preserved for
    non-turn callers; shared and container workspaces still return empty.
    """
    out: list[Path] = []
    explicit_actor = actor is not None
    if explicit_actor:
        try:
            from .actorplane import resolve_actor_plane_uid

            if not resolve_actor_plane_uid(ws, actor):
                return []
        except Exception:  # noqa: BLE001
            return []
    plane = user_plane_memory(ws, actor=actor)
    if plane is not None:
        out.extend((Path(plane) / "USER.md", Path(plane) / "profile.md"))
    elif explicit_actor:
        return []
    if ws is None or is_shared_workspace(ws) or is_container_workspace(ws):
        return out if explicit_actor else []
    if explicit_actor:
        # Migration-era owner installs may still carry the owner's profile in
        # the solo workspace/host mirrors.  That compatibility fallback is
        # owner-only; a non-owner actor never inherits workspace residue.
        try:
            host = getattr(ws, "host", None)
            owner = str(host.owner_user_id(create=False) or "") if host is not None else ""
            if not owner or resolve_actor_plane_uid(ws, actor) != owner:
                return out
        except Exception:  # noqa: BLE001 - unproven owner compatibility is no fallback
            return out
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
