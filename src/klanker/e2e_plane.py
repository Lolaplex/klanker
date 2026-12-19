"""Compatibility re-exports for the canonical ``agents_sync.e2e_plane`` implementation."""

import sys as _sys
from types import ModuleType as _ModuleType

from agents_sync import e2e_plane as _impl
from agents_sync.e2e_plane import (
    _KEYFILE_VERSION,
    _PLANES,
    _b64d,
    _b64e,
    _env_forces_e2e,
    _keys_dir,
    _read_state,
    _safe_id,
    _write_state,
    accept_keywrap_bundles,
    build_recipient_bundles,
    current_key,
    enable_plane_e2e,
    load_plane_keys,
    log,
    plane_e2e_enabled,
    plane_key_path,
    plane_require_e2e,
    plane_state,
    rotate_plane_key,
    seal_frame,
    unseal_frame,
)


def __getattr__(name: str):
    return getattr(_impl, name)


class _E2EPlaneModule(_ModuleType):
    """Mirror test monkeypatches into the implementation module."""

    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        if not name.startswith("__") and hasattr(_impl, name):
            setattr(_impl, name, value)

    def __delattr__(self, name):
        super().__delattr__(name)
        if not name.startswith("__") and hasattr(_impl, name):
            delattr(_impl, name)


_sys.modules[__name__].__class__ = _E2EPlaneModule
