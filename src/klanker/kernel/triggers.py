"""abi/v1 trigger ingress bridge."""
from __future__ import annotations

import json
import uuid
from typing import Any

from .errors import VerbError


class TriggerIngress:
    """Bridge ``trigger.emit`` into agents-relay's canonical notification inbox.

    External webhooks remain unauthenticated producers and therefore need the
    webhook secret.  abi/v1 callers are already authenticated and workspace
    attenuated, so this bridge uses the same canonical ``emit_notification``
    ingress synchronously instead of re-verifying a webhook credential.  The
    write is durable before ``accepted`` is returned; downstream channel
    fan-out remains best-effort and consumers must tolerate duplicates, exactly
    as abi/v1's at-least-once contract requires.
    """

    def __init__(self, relay_config=None):
        self.relay_config = relay_config

    def _config(self):
        if self.relay_config is not None:
            return self.relay_config
        try:
            from agents_relay.config import RelayConfig
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "agents-relay trigger ingress is not importable",
                {"surface": "trigger.emit", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        return RelayConfig.from_env()

    def emit(self, trigger: str, payload: dict[str, Any], workspace_id: str, dedupe_key: str = "") -> dict[str, Any]:
        cfg = self._config()
        delivery_id = f"delivery-{uuid.uuid4().hex[:12]}"
        body = dict(payload)
        body.setdefault("id", delivery_id)
        body.setdefault("workspace", workspace_id)
        dedupe_key = str(dedupe_key or "")
        if dedupe_key:
            # Carry the producer's hint as correlation metadata, but do not
            # hand it to the notification store's suppressing dedupe path:
            # abi/v1 explicitly keeps delivery at-least-once regardless.
            body.setdefault("dedupe_key", dedupe_key)
        try:
            from agents_relay.notifications import emit_notification
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "agents-relay notification ingress is not importable",
                {"surface": "trigger.emit", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        summary = body.get("message") or body.get("text") or body.get("summary") or json.dumps(body, ensure_ascii=False)[:500]
        try:
            emit_notification(
                cfg,
                type="webhook",
                title=f"Trigger {trigger}: {summary}",
                body=json.dumps(body, ensure_ascii=False, default=str)[:2000],
                url=str(body.get("url") or body.get("html_url") or ""),
                workspace=workspace_id,
                source=f"abi-trigger:{trigger}",
                ref_id=delivery_id,
            )
        except Exception as exc:
            raise VerbError(
                "provider_unavailable",
                "trigger notification ingress failed before durable acceptance",
                {"trigger": trigger, "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        return {"accepted": True, "trigger": trigger, "delivery_id": delivery_id}
