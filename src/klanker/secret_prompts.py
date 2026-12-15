"""Named-secret prompt helpers.

The helpers distinguish three lanes that must never collapse into one:

* explicit ``{{secret:NAME}}`` substitution for host-mediated execution;
* redaction of already-known values back to stable ``[secret:NAME]`` labels;
* detection of credential-shaped user input for a save-as-secret offer.

Only substitution returns resolved values, and callers must confine that result
to the mediated execution lane. UI, logs, traces, and wire payloads use the
redacted forms.
"""
from __future__ import annotations

import re
from collections.abc import Callable, Mapping

_SECRET_REF = re.compile(r"\{\{secret:([^{}]{1,160})\}\}")
_PREVIEW_LIMIT = 240


class SecretReferenceError(ValueError):
    """A named secret reference cannot be resolved for mediated execution."""


def _secret_name(name: str) -> str:
    clean = str(name or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", clean):
        raise SecretReferenceError("secret reference name is not valid")
    return clean


def substitute_secret_refs(text: str, resolve_fn: Callable[[str], str | None]) -> str:
    """Expand explicit ``{{secret:NAME}}`` placeholders through ``resolve_fn``.

    This function is for the host-mediated execution lane only. Missing or
    empty values fail loud without exposing any neighboring secret material.
    """
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    if not callable(resolve_fn):
        raise TypeError("resolve_fn must be callable")

    def replace(match: re.Match[str]) -> str:
        name = _secret_name(match.group(1))
        value = resolve_fn(name)
        if not isinstance(value, str) or not value:
            raise SecretReferenceError(f"secret {name!r} is not available")
        return value

    return _SECRET_REF.sub(replace, text)


def redact_known_secrets_by_name(text: str, secret_map: Mapping[str, str]) -> tuple[str, list[str]]:
    """Replace known secret values with stable ``[secret:NAME]`` labels.

    Values shorter than eight characters are intentionally not redacted: tiny
    strings over-match ordinary prose and code. Names are returned sorted so a
    caller can audit which identities were protected without learning values.
    """
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    if not isinstance(secret_map, Mapping):
        raise TypeError("secret_map must be a mapping")
    rows: list[tuple[str, str]] = []
    for raw_name, value in secret_map.items():
        name = str(raw_name or "").strip()
        if not name or not isinstance(value, str) or len(value) < 8:
            continue
        rows.append((name, value))
    rows.sort(key=lambda row: len(row[1]), reverse=True)
    matched: set[str] = set()
    redacted = text
    for name, value in rows:
        if value in text:
            matched.add(name)
        if value in redacted:
            redacted = redacted.replace(value, f"[secret:{name}]")
    return redacted, sorted(matched)


def detect_unsaved_secrets(text: str) -> dict[str, object]:
    """Detect credential-shaped spans and propose secret names.

    The canonical ``agents_workspace.redact`` engine owns pattern detection.
    The result never contains the original credential span; callers can show
    ``redacted_preview`` beside a "Save this as a named secret?" flow.
    """
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    from agents_workspace.redact import redact_secrets

    redaction = redact_secrets(text)
    count = int(redaction.count)
    preview = redaction.text
    if len(preview) > _PREVIEW_LIMIT:
        preview = preview[: _PREVIEW_LIMIT - 1].rstrip() + "…"
    return {
        "found": count > 0,
        "count": count,
        "suggested_names": [f"SECRET_{index}" for index in range(1, count + 1)],
        "redacted_preview": preview,
    }

