"""Compatibility re-exports for the canonical ``agents_sync.oplog_auth`` implementation."""

import sys as _sys
from types import ModuleType as _ModuleType

from agents_sync import oplog_auth as _impl
from agents_sync.oplog_auth import (
    DEVICE_KEY_SLUG,
    _A2A_PREFIXES,
    _DEVICE_REGISTRY_LOADER,
    _DEVICE_REGISTRY_LOCK,
    _GRACE_LOCK,
    _GRACE_WARNED,
    _UNSIGNED_FORBIDDEN_PREFIXES,
    _UNSIGNED_GRACE_COUNT,
    _a2a_trust_set,
    _bool_datom,
    _bump_grace,
    _embedded_a2a_error,
    _frame_datoms,
    _local_device_did,
    _local_user_did,
    _normalize_device_rows,
    _read_json_did,
    _refuse_auth,
    _registry_loader,
    _strict,
    _touches_a2a,
    _touches_privileged,
    _touches_signer_rev,
    _touches_unsigned_forbidden,
    _verify_did_signature,
    actor,
    all_device_pubkeys,
    all_revoked_keys,
    device_pubkey,
    device_secret_bytes,
    heal_hub_fleet_key,
    is_signer_revoked,
    load_devices,
    local_node_id,
    log,
    make_user_signer,
    make_user_verifier,
    make_ws_signer,
    make_ws_verifier,
    next_seq,
    publish_fleet_keys,
    publish_user_key,
    record_user_signer_pin,
    require_signed_ops,
    reset_unsigned_grace_count,
    resolve_user_expected_did,
    revoke_signer,
    set_device_registry_loader,
    sign_oplog_envelope,
    store_fleet_key_directory,
    store_revoked_signers,
    store_trusted_signers,
    store_user_key_did,
    unsigned_grace_count,
    user_key_slug,
    verify_oplog_envelope,
)


def _relay_device_registry_loader():
    """Resolve the relay registry lazily so env/path monkeypatches stay live."""
    from agents_relay.devices import load_devices as relay_load_devices

    return relay_load_devices()


_impl.set_device_registry_loader(_relay_device_registry_loader)


def verify_oplog_envelope(envelope, scope):
    """Verify through the relay compatibility seam used by legacy tests."""
    from agents_relay.devicekeys import verify_oplog_envelope as relay_verify

    return relay_verify(envelope, scope)


_impl.verify_oplog_envelope = verify_oplog_envelope


def __getattr__(name: str):
    return getattr(_impl, name)


class _OplogAuthModule(_ModuleType):
    """Mirror test monkeypatches into the implementation module."""

    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        if not name.startswith("__") and hasattr(_impl, name):
            setattr(_impl, name, value)

    def __delattr__(self, name):
        super().__delattr__(name)
        if not name.startswith("__") and hasattr(_impl, name):
            delattr(_impl, name)


_sys.modules[__name__].__class__ = _OplogAuthModule
