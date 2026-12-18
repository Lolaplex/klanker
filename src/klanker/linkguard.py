"""Compatibility re-exports for the canonical ``agents_workspace.linkguard`` implementation."""

from agents_workspace import linkguard as _impl

from agents_workspace.linkguard import (
    FILE_ATTRIBUTE_REPARSE_POINT,
    escapes_through_link,
    is_link_or_reparse,
    scan_blocked,
    unlink_link_or_reparse,
)


def __getattr__(name: str):
    return getattr(_impl, name)
