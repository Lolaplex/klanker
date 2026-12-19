"""Frozen external share snapshot builder (klanker#374).

Produces immutable SHA-256 content-addressed bundles stripped of private
internal threads/secrets — the payload side of the relay share routes.
"""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any

# Keys that never cross the freeze boundary — internal threads, secrets,
# op-logs, auth material.
_PRIVATE_KEYS = frozenset({
    "op_log", "oplog", "threads", "internal_threads", "secrets", "secret",
    "api_key", "api_keys", "token", "tokens", "password", "passwords",
    "private", "credentials", "auth", "session_keys", "vault",
})

_SECRET_VALUE_RE = re.compile(
    r"(sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})"
)


def _strip_private(obj: Any) -> Any:
    """Recursively remove private keys and redact secret-shaped values."""
    if isinstance(obj, dict):
        return {
            key: _strip_private(value)
            for key, value in obj.items()
            if key.lower() not in _PRIVATE_KEYS
        }
    if isinstance(obj, list):
        return [_strip_private(item) for item in obj]
    if isinstance(obj, str):
        return _SECRET_VALUE_RE.sub("[redacted]", obj)
    return obj


def build_frozen_snapshot(
    workspace_id: str,
    title: str,
    kind: str,
    content: dict[str, Any],
) -> dict[str, Any]:
    """Build the immutable share payload for ``POST /v1/shares``.

    Returns a dict with ``workspace_id``, ``title``, ``kind``, ``payload``
    (privacy-stripped content) and ``sha256`` of the canonical payload JSON.
    The same content always yields the same digest — content addressing makes
    after-the-fact mutation detectable.
    """
    stripped = _strip_private(content)
    canonical = json.dumps(stripped, sort_keys=True, ensure_ascii=False)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return {
        "workspace_id": workspace_id,
        "title": title,
        "kind": kind,
        "payload": stripped,
        "sha256": digest,
    }
