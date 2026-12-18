"""Compatibility re-exports for the canonical ``agents_workspace.userplane`` implementation."""

from agents_workspace import userplane as _impl

from agents_workspace.userplane import (
    UserPlaneUnavailable,
    _resolved_actor_user,
    hardened_workspace_env,
    is_container_workspace,
    is_shared_workspace,
    resolve_or_create_user,
    user_memory_candidates,
    user_plane_memory,
    workspace_from_dir,
)


def __getattr__(name: str):
    return getattr(_impl, name)
