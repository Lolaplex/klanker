"""Compatibility re-exports for the canonical ``agents_store.a2a_store`` implementation."""

import sys as _sys
from types import ModuleType as _ModuleType

from agents_store import a2a_store as _impl
from agents_store.a2a_store import (
    A2AWireError,
    CLAIM_PREFIX,
    MSG_PREFIX,
    _CLAIM_STATES,
    _UPDATE_STATES,
    _all_message_envelopes,
    _atomic_ingest,
    _atomic_json_write,
    _canonical_json,
    _conn,
    _current,
    _decode_envelope,
    _host_key_did,
    _json_dict,
    _msg_envelope,
    _origin,
    _secret_bytes,
    actor,
    append_a2a_message,
    canonical_json_bytes,
    claim_winner,
    ensure_domains,
    fresh_ord,
    ingest,
    local_node_id,
    next_seq,
    project_a2a_threads,
    record_a2a_claim,
    validate_a2a_transition,
    verify_a2a_claim,
    verify_a2a_message,
)

make_actor = actor


def __getattr__(name: str):
    return getattr(_impl, name)


class _A2AStoreModule(_ModuleType):
    """Mirror test monkeypatches into the implementation module."""

    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        target = "actor" if name == "make_actor" else name
        if not target.startswith("__") and hasattr(_impl, target):
            setattr(_impl, target, value)

    def __delattr__(self, name):
        super().__delattr__(name)
        target = "actor" if name == "make_actor" else name
        if not target.startswith("__") and hasattr(_impl, target):
            delattr(_impl, target)


_sys.modules[__name__].__class__ = _A2AStoreModule
