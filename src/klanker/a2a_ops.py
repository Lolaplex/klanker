"""Shared operator operations for the signed inter-persona A2A lane."""
from __future__ import annotations

import copy
import time
import uuid
from typing import Any

from agents_wire.a2a import A2A_KINDS, sign_a2a_message

from .a2a_dispatch import (
    _pause_row,
    get_a2a_claim,
    is_a2a_paused,
    pause_a2a_conversation,
    pause_a2a_workspace,
)
from .a2a_store import (
    _all_message_envelopes,
    _msg_envelope,
    append_a2a_message,
    project_a2a_threads,
)

A2A_MESSAGE_TTL_SEC = 300
_CLAIM_STATES = {"pending", "claimed", "running", "done", "failed", "dead_letter"}
_RESPONSE_KINDS = {"reply", "ack", "nack", "cancel", "dlq"}


class A2AOperationError(Exception):
    """One loud operator-facing A2A failure with an HTTP-ish status."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = int(status)
        self.message = message


def _valid_persona(value: Any, field: str) -> str:
    persona = str(value or "").strip()
    if not persona:
        raise A2AOperationError(400, f"{field} is required")
    try:
        from agents_relay.turn import valid_id

        if not valid_id(persona):
            raise ValueError("bad id")
    except (ImportError, ValueError):
        raise A2AOperationError(400, f"invalid {field}: {persona!r}") from None
    return persona


def _body_text(value: Any) -> str:
    text = str(value or "").strip()
    if not text:
        raise A2AOperationError(400, "body is required")
    return text


def _subject(text: str) -> str:
    first = " ".join(str(text).strip().splitlines()[0].split())
    return (first[:72] + "…") if len(first) > 73 else first or "a2a message"


def _device_identity() -> tuple[bytes, str]:
    from .oplog_auth import device_secret_bytes

    secret, did = device_secret_bytes()
    if not secret or not did:
        raise A2AOperationError(
            503,
            "a2a device key missing; pair or key this host before sending inter-persona messages",
        )
    return secret, did


def _host_id(ws) -> str:
    try:
        return str(ws.host.host_id() or "")
    except Exception:  # noqa: BLE001 - host identity failure is loud below
        raise A2AOperationError(503, "host identity unavailable") from None


def _endpoint(persona: str, ws_id: str, host_id: str = "", did: str | None = None) -> dict:
    return {
        "did": did,
        "host_id": host_id or None,
        "ws_id": ws_id,
        "persona": persona,
    }


def _sender_hop(persona: str, ws_id: str) -> str:
    return f"{persona}@{ws_id}"


def emit_a2a_changed(ws_id: str, **payload: Any) -> None:
    """Wake the dispatcher and subscribed UIs; absence of the bus is inert."""
    try:
        from agents_relay import events as relay_events

        relay_events.emit_event(
            "a2a.changed",
            {"source": "operator", **payload},
            workspace=ws_id,
        )
    except Exception:  # noqa: BLE001 - CLI/direct-store use has no relay bus
        pass


def create_a2a_message(
    store,
    ws,
    *,
    to_persona: str = "",
    body: str,
    from_persona: str = "",
    conversation_id: str = "",
    parent_message_id: str = "",
    kind: str = "",
    root_task_id: str = "",
    budget: dict | None = None,
    max_hops: int | None = None,
    payload_metadata: dict | None = None,
    now: float | None = None,
    emit: bool = True,
) -> dict:
    """Mint, sign, append, and broadcast one canonical A2A envelope."""
    text = _body_text(body)
    ws_id = str(getattr(ws, "id", "") or "")
    if not ws_id:
        raise A2AOperationError(400, "workspace id is required")
    parent_id = str(parent_message_id or "").strip()
    parent = None
    if parent_id:
        parent = _msg_envelope(store, parent_id)
        if parent is None:
            raise A2AOperationError(404, f"parent message not found: {parent_id}")

    effective_kind = str(kind or "").strip() or ("reply" if parent else "request")
    if effective_kind not in A2A_KINDS:
        raise A2AOperationError(400, f"invalid kind: {effective_kind!r}")

    if parent is not None:
        conversation = str(parent.get("conversation_id") or "")
        if conversation_id and str(conversation_id).strip() != conversation:
            raise A2AOperationError(400, "conversation_id does not match parent")
        root = str(parent.get("root_task_id") or "")
        default_from = str((parent.get("to") or {}).get("persona") or "")
        default_to = str((parent.get("from") or {}).get("persona") or "")
    else:
        conversation = str(conversation_id or "").strip() or f"conv-{uuid.uuid4().hex[:20]}"
        root = str(root_task_id or "").strip() or f"root-{uuid.uuid4().hex[:20]}"
        default_from = str(getattr(ws, "default_persona", "") or "default")
        default_to = ""

    sender_persona = _valid_persona(from_persona or default_from, "from_persona")
    target_persona = _valid_persona(to_persona or default_to, "to_persona")
    secret, did = _device_identity()
    host_id = _host_id(ws)
    sender = _endpoint(sender_persona, ws_id, host_id, did)
    target = _endpoint(target_persona, ws_id)
    sender_hop = _sender_hop(sender_persona, ws_id)

    if parent is not None:
        lineage = [str(h) for h in (parent.get("lineage") or []) if str(h or "")]
        lineage.append(sender_hop)
        hop_count = int(parent.get("hop_count") or 0) + 1
        max_hops_value = int(parent.get("max_hops") or 4)
        budget_value = copy.deepcopy(parent.get("budget") or {"max_messages": 8, "max_fanout": 3})
    else:
        lineage = [sender_hop]
        hop_count = 0
        max_hops_value = int(max_hops if max_hops is not None else 4)
        budget_value = copy.deepcopy(budget or {"max_messages": 8, "max_fanout": 3})

    entropy = uuid.uuid4().hex
    envelope = sign_a2a_message(
        secret,
        message_id=f"msg-{entropy}",
        conversation_id=conversation,
        root_task_id=root,
        parent_message_id=parent_id or None,
        kind=effective_kind,
        sender=sender,
        to=target,
        lineage=lineage,
        hop_count=hop_count,
        max_hops=max_hops_value,
        budget=budget_value,
        idempotency_key=f"idem-{entropy}",
        issued_at=time.time() if now is None else float(now),
        ttl_sec=A2A_MESSAGE_TTL_SEC,
        nonce=uuid.uuid4().hex + uuid.uuid4().hex[:8],
        payload={
            "subject": _subject(text),
            "text": text,
            **({"metadata": copy.deepcopy(payload_metadata)} if payload_metadata else {}),
        },
    )
    result = append_a2a_message(
        store,
        envelope,
        trusted_signers={did},
        now=time.time() if now is None else float(now),
        actor="a2a-operator",
    )
    if emit and result.get("created"):
        emit_a2a_changed(
            ws_id,
            message_id=str(result.get("message_id") or ""),
            conversation_id=conversation,
        )
    return {**result, "conversation_id": conversation, "envelope": envelope}


def _message_by_id(store, message_id: str) -> dict | None:
    return _msg_envelope(store, str(message_id or ""))


def retry_a2a_message(store, ws, message_id: str, *, emit: bool = True) -> dict:
    """Requeue failed/dead-letter work as a new lawful signed root message.

    Claim fences are monotonic facts and must never be rewritten backwards.
    The append-only-clean retry is therefore a fresh message in the same
    conversation carrying the same payload and addressing, explicitly linked
    by ``retry_of`` in the operator response rather than by mutation.
    """
    mid = str(message_id or "").strip()
    if not mid:
        raise A2AOperationError(400, "message_id is required")
    env = _message_by_id(store, mid)
    if env is None:
        raise A2AOperationError(404, f"a2a message not found: {mid}")
    claim = get_a2a_claim(store, mid)
    state = str((claim or {}).get("state") or "pending")
    if state not in ("failed", "dead_letter"):
        raise A2AOperationError(
            409,
            f"a2a message {mid} is {state}; only failed or dead_letter messages can be retried",
        )
    payload = copy.deepcopy(env.get("payload") or {})
    text = str(payload.get("text") or "")
    if not text.strip():
        raise A2AOperationError(409, f"a2a message {mid} has no retryable text payload")
    out = create_a2a_message(
        store,
        ws,
        to_persona=str((env.get("to") or {}).get("persona") or ""),
        body=text,
        from_persona=str((env.get("from") or {}).get("persona") or ""),
        conversation_id=str(env.get("conversation_id") or ""),
        # A retry is a fresh dispatch request, never a rewrite of monotonic
        # claim state and never a duplicated parent transition. Response-kind
        # originals are therefore requeued as lawful root requests carrying
        # their original work payload plus explicit retry provenance.
        kind="request",
        root_task_id=str(env.get("root_task_id") or ""),
        budget=copy.deepcopy(env.get("budget") or None),
        max_hops=int(env.get("max_hops") or 4),
        payload_metadata={"retry_of": mid},
        emit=False,
    )
    out["retry_of"] = mid
    if emit and out.get("created"):
        emit_a2a_changed(
            str(getattr(ws, "id", "") or ""),
            message_id=str(out.get("message_id") or ""),
            conversation_id=str(out.get("conversation_id") or ""),
            retry_of=mid,
        )
    return out


def conversation_pause_state(store, conversation_id: str = "") -> bool:
    """Effective pause state, fail-closed on malformed pause rows."""
    conv = str(conversation_id or "").strip() or "*"
    if conv == "*":
        row = _pause_row(store, "*")
        return bool(row and row.get("paused") is not False)
    return bool(is_a2a_paused(store, conv))


def set_a2a_pause(store, *, paused: bool, conversation_id: str = "") -> dict:
    conv = str(conversation_id or "").strip()
    if conv:
        out = pause_a2a_conversation(store, conv, paused)
    else:
        out = pause_a2a_workspace(store, paused)
    return out


def _claim_view(claim: dict | None) -> tuple[str, str, int]:
    if not claim:
        return "pending", "", 0
    state = str(claim.get("state") or "claimed")
    if state not in _CLAIM_STATES:
        state = "failed"
    try:
        attempts = int(claim.get("fence_token") or 0)
    except (TypeError, ValueError):
        attempts = 0
    return state, str(claim.get("error") or ""), attempts


def list_a2a_threads(store) -> list[dict]:
    """Project threads plus the operator state annotations the API exposes."""
    rows = project_a2a_threads(store)
    out: list[dict] = []
    for row in rows:
        item = dict(row)
        dead_count = 0
        messages = []
        for env in item.get("messages") or []:
            msg = dict(env)
            claim = get_a2a_claim(store, str(env.get("message_id") or ""))
            state, error, attempts = _claim_view(claim)
            if state == "dead_letter":
                dead_count += 1
            msg["claim_state"] = state
            msg["error"] = error
            msg["attempts"] = attempts
            messages.append(msg)
        latest = item.get("latest_claim") if isinstance(item.get("latest_claim"), dict) else None
        status, error, attempts = _claim_view(latest)
        conversation_id = str(item.get("conversation_id") or "")
        item["messages"] = messages
        item["status"] = status
        item["error"] = error
        item["attempts"] = attempts
        item["paused"] = conversation_pause_state(store, conversation_id)
        item["workspace_paused"] = is_a2a_paused(store, "*")
        item["dead_letter_count"] = dead_count
        out.append(item)
    return out


def list_a2a_failures(store) -> list[dict]:
    """Failed and dead-letter messages, oldest first, for the operator DLQ."""
    rows = []
    for env in _all_message_envelopes(store):
        mid = str(env.get("message_id") or "")
        if not mid:
            continue
        claim = get_a2a_claim(store, mid)
        state, error, attempts = _claim_view(claim)
        if state not in ("failed", "dead_letter"):
            continue
        rows.append({
            "message_id": mid,
            "conversation_id": str(env.get("conversation_id") or ""),
            "state": state,
            "error": error,
            "attempts": attempts,
            "from_persona": str((env.get("from") or {}).get("persona") or ""),
            "to_persona": str((env.get("to") or {}).get("persona") or ""),
            "subject": str((env.get("payload") or {}).get("subject") or ""),
            "issued_at": env.get("issued_at") or 0,
        })
    rows.sort(key=lambda row: (float(row.get("issued_at") or 0), str(row.get("message_id") or "")))
    return rows
