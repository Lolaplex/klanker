"""Incoming webhook triggers: a signed HTTP call fires a prompt into a chat.

A webhook trigger is a small JSON file in ``<store_dir>/webhooks/``. The raw
secret is shown once when the trigger is created; the file keeps only its
sha256 hash. A request proves itself either with the raw secret as a bearer
token or with an HMAC signature ``sha256=<hex>`` over the raw body. Every
verification is constant-time and fails closed.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable

_MAX_PAYLOAD_KEYS = 20
_MAX_SUMMARY = 2000


@dataclass
class WebhookTrigger:
    id: str
    name: str
    workspace_id: str
    session_id: str
    secret_hash: str
    prompt_template: str
    enabled: bool = True
    created_at: float = 0.0
    last_fired_at: float | None = None
    fire_count: int = 0


def _dir(store_dir: Path | str) -> Path:
    return Path(store_dir) / "webhooks"


def _path(store_dir: Path | str, trigger_id: str) -> Path:
    return _dir(store_dir) / f"{trigger_id}.json"


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _write(store_dir: Path | str, trigger: WebhookTrigger) -> None:
    root = _dir(store_dir)
    root.mkdir(parents=True, exist_ok=True)
    path = _path(store_dir, trigger.id)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(asdict(trigger), indent=2), encoding="utf-8")
    tmp.replace(path)


def _read(path: Path) -> WebhookTrigger:
    data = json.loads(path.read_text(encoding="utf-8"))
    return WebhookTrigger(**{key: data[key] for key in WebhookTrigger.__dataclass_fields__ if key in data})


def create_trigger(
    store_dir: Path | str,
    *,
    name: str,
    workspace_id: str,
    session_id: str,
    prompt_template: str,
) -> tuple[WebhookTrigger, str]:
    """Create a trigger and return it with its raw secret — shown once, never stored."""
    if not name.strip():
        raise ValueError("a webhook trigger needs a name")
    if not session_id.strip():
        raise ValueError("a webhook trigger needs a session to fire into")
    secret = secrets.token_urlsafe(32)
    trigger = WebhookTrigger(
        id=secrets.token_hex(8),
        name=name.strip(),
        workspace_id=workspace_id,
        session_id=session_id,
        secret_hash=_hash(secret),
        prompt_template=prompt_template,
        enabled=True,
        created_at=time.time(),
    )
    _write(store_dir, trigger)
    return trigger, secret


def list_triggers(store_dir: Path | str) -> list[WebhookTrigger]:
    root = _dir(store_dir)
    if not root.is_dir():
        return []
    out = []
    for path in sorted(root.glob("*.json")):
        try:
            out.append(_read(path))
        except (OSError, ValueError, TypeError):
            continue
    return out


def get_trigger(store_dir: Path | str, trigger_id: str) -> WebhookTrigger:
    path = _path(store_dir, trigger_id)
    if not path.is_file():
        raise FileNotFoundError(f"no webhook trigger {trigger_id!r}")
    return _read(path)


def delete_trigger(store_dir: Path | str, trigger_id: str) -> bool:
    path = _path(store_dir, trigger_id)
    if not path.is_file():
        return False
    path.unlink()
    return True


def verify_webhook_request(
    trigger: WebhookTrigger,
    *,
    token: str | None = None,
    signature_header: str | None = None,
    raw_body: bytes = b"",
    raw_secret: str | None = None,
) -> bool:
    """Constant-time check of a bearer token or a ``sha256=<hex>`` HMAC signature.

    ``raw_secret`` is the server-side copy of the secret (kept outside the
    trigger JSON) needed to recompute the HMAC; it never authenticates by itself.
    """
    if token is not None and hmac.compare_digest(_hash(token), trigger.secret_hash):
        return True
    if signature_header is not None and raw_secret is not None and signature_header.startswith("sha256="):
        if not hmac.compare_digest(_hash(raw_secret), trigger.secret_hash):
            return False
        expected = hmac.new(raw_secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, signature_header[len("sha256="):])
    return False


def _payload_summary(payload: dict[str, Any]) -> str:
    keys = sorted(payload)[:_MAX_PAYLOAD_KEYS]
    summary = json.dumps({key: payload[key] for key in keys}, ensure_ascii=False, default=str)
    if len(summary) > _MAX_SUMMARY:
        summary = summary[:_MAX_SUMMARY] + "…"
    return summary


def dispatch_webhook(
    store_dir: Path | str,
    trigger_id: str,
    *,
    payload: dict,
    token: str | None = None,
    signature_header: str | None = None,
    raw_body: bytes = b"",
    raw_secret: str | None = None,
    deliver_fn: Callable[[str, str], Any] | None = None,
) -> dict[str, Any]:
    """Verify the secret fail-closed, deliver the formatted prompt, record the fire."""
    trigger = get_trigger(store_dir, trigger_id)
    if not trigger.enabled:
        raise PermissionError(f"webhook trigger {trigger_id!r} is disabled")
    if not verify_webhook_request(
        trigger, token=token, signature_header=signature_header, raw_body=raw_body, raw_secret=raw_secret
    ):
        raise PermissionError("webhook secret mismatch")
    summary = _payload_summary(payload)
    try:
        message = trigger.prompt_template.format(payload=summary, **{k: str(v) for k, v in payload.items()})
    except (KeyError, IndexError):
        message = f"{trigger.prompt_template}\n\nPayload: {summary}"
    if deliver_fn is not None:
        deliver_fn(trigger.session_id, message)
    trigger.last_fired_at = time.time()
    trigger.fire_count += 1
    _write(store_dir, trigger)
    return {
        "ok": True,
        "trigger_id": trigger.id,
        "session_id": trigger.session_id,
        "fire_count": trigger.fire_count,
    }


def planned_rows(store_dir: Path | str) -> list[dict[str, Any]]:
    """Enabled webhook triggers as rows compatible with the planned list."""
    return [
        {
            "kind": "webhook",
            "id": trigger.id,
            "title": trigger.name,
            "session_id": trigger.session_id,
            "last_fired_at": trigger.last_fired_at,
        }
        for trigger in list_triggers(store_dir)
        if trigger.enabled
    ]
