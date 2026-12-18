"""Compatibility re-exports for the canonical ``agents_store.domains`` implementation."""

from agents_store import domains as _impl

from agents_store.domains import (
    A2A_ATTRS,
    ALL_ATTRS,
    ARTIFACT_ATTRS,
    BOARD_ATTRS,
    FLEET_KEY_ATTRS,
    INBOX_ATTRS,
    MAP_ATTRS,
    MIGRATE_ATTRS,
    MSG_ATTRS,
    NOTIF_ATTRS,
    NOTIF_PREF_ATTRS,
    SCHED_RUN_ATTRS,
    SIGNER_REV_ATTRS,
    STATE_ATTRS,
    UFILE_ATTRS,
    USER_KEY_ATTRS,
    ensure_domains,
)


def __getattr__(name: str):
    return getattr(_impl, name)
