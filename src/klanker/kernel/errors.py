"""abi/v1 error taxonomy and internal verb exceptions."""
from __future__ import annotations

from typing import Any


RETRYABLE_CODES = frozenset({
    "provider_unavailable",
    "host_offline",
    "lease_conflict",
    "timeout",
})

ERROR_CODES = frozenset({
    "unauthorized",
    "forbidden",
    "not_found",
    "invalid_request",
    "conflict",
    "missing_capability",
    "ambiguous_capability",
    "provider_unavailable",
    "host_offline",
    "wip_unpushed",
    "lease_conflict",
    "hop_limit",
    "cancelled",
    "timeout",
    "internal",
})


def retryable(code: str) -> bool:
    return code in RETRYABLE_CODES


class VerbError(Exception):
    """An abi/v1 semantic failure raised by a kernel verb implementation."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
        if code not in ERROR_CODES:
            raise ValueError(f"unknown abi/v1 error code {code!r}")
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = dict(details or {})


def missing_capability(message: str, *, wave: str, surface: str) -> VerbError:
    """Uniform honest-capability error for ABI surfaces owned by a later wave."""
    return VerbError(
        "missing_capability",
        message,
        {"wave": wave, "surface": surface},
    )
