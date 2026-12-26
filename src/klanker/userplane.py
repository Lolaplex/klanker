"""Compatibility re-exports for the canonical ``agents_workspace.userplane`` implementation."""

import json
import os
from pathlib import Path

from agents_workspace import userplane as _impl
from agents_workspace.userplane import hardened_workspace_env as _impl_hardened_workspace_env

from agents_workspace.userplane import (
    UserPlaneUnavailable,
    _resolved_actor_user,
    is_container_workspace,
    is_shared_workspace,
    resolve_or_create_user,
    user_memory_candidates,
    user_plane_memory,
    workspace_from_dir,
)

WORKSPACE_SAFE_ALLOW_SUBDIRS: tuple[str, ...] = ("work", "topics", "skills", "rules", "blobs", "content")


def hardened_workspace_env(ws, *args, **kwargs) -> dict[str, str]:
    out = _impl_hardened_workspace_env(ws, *args, **kwargs)
    ws_dir = getattr(ws, "dir", None)
    if ws_dir:
        base = Path(ws_dir)
        existing = [
            p.strip()
            for p in str(out.get("AGENTS_WORKDIR_ALLOW") or "").split(os.pathsep)
            if p.strip()
        ]
        for sub in WORKSPACE_SAFE_ALLOW_SUBDIRS:
            candidate = str(base / sub)
            if candidate not in existing:
                existing.append(candidate)
        out["AGENTS_WORKDIR_ALLOW"] = os.pathsep.join(existing)
        try:
            meta = json.loads((base / "workspace.json").read_text())
        except (OSError, ValueError):
            meta = {}
        if isinstance(meta, dict) and meta.get("workdir_lock") is False:
            members = meta.get("members") if isinstance(meta.get("members"), list) else []
            multi_user = len(members) > 1 or any(
                isinstance(m, dict) and str(m.get("role") or "") not in ("", "owner")
                for m in members
            )
            if not multi_user:
                out.pop("AGENTS_WORKDIR_LOCK", None)
    return out


def __getattr__(name: str):
    return getattr(_impl, name)
