"""Compatibility re-exports for the canonical ``agents_workspace.actorplane`` implementation."""

from agents_workspace import actorplane as _impl

from agents_workspace.actorplane import (
    _member_rows,
    _none_memory_context,
    _one_member,
    _verified_env_plane,
    actor_uid,
    build_memory_context,
    clean_actor_uid,
    merge_actor_tuple,
    owner_actor,
    portable_memory_context,
    resolve_actor_device,
    resolve_actor_plane_uid,
    resolve_edge_actor,
    resolve_request_actor,
)


def __getattr__(name: str):
    return getattr(_impl, name)
