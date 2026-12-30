"""Compatibility re-exports for the canonical ``agents_store.domains`` implementation."""

from agents_store import domains as _impl

from agents_store.domains import (
    A2A_ATTRS,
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
)


USER_MACHINE_ATTRS = {
    "user_machine:host_id": ("text", "one"),
    "user_machine:display_name": ("text", "one"),
    "user_machine:role": ("text", "one"),
    "user_machine:host_kind": ("text", "one"),
    "user_machine:advertised_url": ("text", "one"),
    "user_machine:os": ("text", "one"),
    "user_machine:pubkey": ("text", "one"),
    "user_machine:credential_ids": ("json", "one"),
    "user_machine:capabilities": ("json", "one"),
    "user_machine:status": ("text", "one"),
    "user_machine:sync_mode": ("text", "one"),
    "user_machine:excluded_workspaces": ("json", "one"),
    "user_machine:paired_at": ("instant", "one"),
    "user_machine:revoked_at": ("instant", "one"),
    "user_machine:dismissed": ("bool", "one"),
    "user_machine:dismissed_at": ("instant", "one"),
    "user_machine:hub_transfer": ("json", "one"),
    "user_machine:updated_at": ("instant", "one"),
}

MAIN_CLIENT_ATTRS = {
    "main_client:name": ("text", "one"),
    "main_client:avatar": ("text", "one"),
    "main_client:default_model": ("text", "one"),
    "main_client:system_prompt": ("text", "one"),
    "main_client:voice_profile": ("json", "one"),
    "main_client:created_at": ("instant", "one"),
}

# Klanker-owned extensions whose canonical package registry has not caught
# up yet. They still live in the shared ensure_domains path so hub and
# spokes accept exactly the same replicated datoms.
KLANKER_ATTRS = {
    **USER_MACHINE_ATTRS,
    "msg:event_id": ("text", "one"),
    "msg:end": ("json", "one"),
    "session:team": ("text", "one"),
    "user_ws:label": ("text", "one"),
    "user_ws:deleted_at": ("text", "one"),
    "user_ws:lifecycle_epoch": ("int", "one"),
    "user_ws:origin_host_id": ("text", "one"),
    "mission:who": ("text", "one"),
}
ALL_ATTRS = {**_impl.ALL_ATTRS, **MAIN_CLIENT_ATTRS, **KLANKER_ATTRS}


def ensure_domains(conn) -> None:
    _impl.ensure_domains(conn)
    for name, (vt, card) in {**MAIN_CLIENT_ATTRS, **KLANKER_ATTRS}.items():
        conn.execute(
            "INSERT OR IGNORE INTO attr (name, value_type, cardinality, doc)"
            " VALUES (?, ?, ?, ?)",
            (name, vt, card, "klanker sync domain extension"))


def __getattr__(name: str):
    return getattr(_impl, name)
