"""Autonomous signed A2A wake dispatcher.

The store lane owns immutable message/claim facts. This module owns only the
execution decision tree: pending discovery, pause state, fenced lease attempts,
untrusted-input fencing, reply minting, and execution-owner routing.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import queue
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from xml.sax.saxutils import escape, quoteattr

from agents_store.db import connect
from agents_wire.a2a import A2A_MAX_LEASE_SEC, A2AWireError, sign_a2a_claim, sign_a2a_message
from agents_wire.canon import canonical_json_bytes

from .a2a_store import (
    _all_message_envelopes,
    _atomic_ingest,
    _conn,
    _current,
    _decode_envelope,
    append_a2a_message,
    record_a2a_claim,
)
from .store_domains import ensure_domains

log = logging.getLogger(__name__)

MAX_ATTEMPTS = 3
LEASE_TTL_SEC = 120
MAX_ATTEMPTS_ERROR = "max_attempts_exceeded"
MAX_HOPS_ERROR = "max_hops_exceeded"
_PAUSE_SCOPE = "a2a"
_PAUSE_WORKSPACE_KEY = "workspace"
_PAUSE_WORKSPACE_ENTITY = "state:a2a/workspace"

# Process-local dispatcher health (klanker#395): the operator surface needs
# live|disabled|failed plus heartbeat and last-error truth without scraping
# logs. Writes happen only inside the wake thread; reads are lock-free
# snapshots of immutable dict copies.
_HEALTH = {
    "status": "disabled",
    "last_heartbeat": 0.0,
    "last_error": "",
    "last_error_at": 0.0,
    "sweeps": 0,
}


def _health_beat() -> None:
    _HEALTH["status"] = "live"
    _HEALTH["last_heartbeat"] = time.time()
    _HEALTH["sweeps"] = int(_HEALTH.get("sweeps") or 0) + 1


def _health_error(message: str) -> None:
    _HEALTH["status"] = "failed"
    _HEALTH["last_error"] = str(message or "")[-300:]
    _HEALTH["last_error_at"] = time.time()


def a2a_dispatch_health(conn=None, *, now=None) -> dict:
    """Operator health row for the autonomous dispatcher.

    ``status`` is ``disabled`` when the opt-in gate never started the wake
    thread, ``live`` when heartbeats are fresh, ``failed`` when the last sweep
    raised. A stale heartbeat on a supposedly-live dispatcher degrades to
    ``failed`` with a loud reason — silent looping is the failure mode this
    row exists to catch. Pending-count/oldest-age come from the store lane
    when a connection is passed.
    """
    effective_now = _effective_now(now)
    snap = dict(_HEALTH)
    status = str(snap.get("status") or "disabled")
    heartbeat = float(snap.get("last_heartbeat") or 0.0)
    age = max(0.0, effective_now - heartbeat) if heartbeat else None
    stale_after = 30.0
    if status == "live" and (age is None or age > stale_after):
        status = "failed"
        if not snap.get("last_error"):
            snap["last_error"] = "dispatcher heartbeat stale — wake thread dead or wedged"
            snap["last_error_at"] = effective_now
    out = {
        "status": status,
        "heartbeat_age_s": round(age, 3) if age is not None else None,
        "last_error": str(snap.get("last_error") or ""),
        "last_error_at": float(snap.get("last_error_at") or 0.0) or None,
        "sweeps": int(snap.get("sweeps") or 0),
        "pending_count": None,
        "oldest_pending_age_s": None,
    }
    if conn is not None:
        try:
            pending = list_pending_a2a(conn, now=effective_now)
            out["pending_count"] = len(pending)
            ages = []
            for env in pending:
                created = str((env.get("payload") or {}).get("created_at") or "")
                ts = 0.0
                try:
                    from datetime import datetime

                    ts = datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()
                except (TypeError, ValueError):
                    ts = 0.0
                if ts:
                    ages.append(max(0.0, effective_now - ts))
            if ages:
                out["oldest_pending_age_s"] = round(max(ages), 3)
        except Exception as exc:  # noqa: BLE001 - projection failure is loud, not fatal
            out["pending_error"] = str(exc)[:200]
    return out


def _effective_now(now=None) -> float:
    return time.time() if now is None else float(now)


def _text(value: Any) -> str:
    return str(value or "")


def _int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _pause_entity(conversation_id: str) -> tuple[str, str]:
    conv = str(conversation_id or "").strip()
    if not conv or conv == "*":
        return _PAUSE_WORKSPACE_ENTITY, _PAUSE_WORKSPACE_KEY
    digest = hashlib.sha256(conv.encode("utf-8")).hexdigest()
    return f"state:a2a/conversation/{digest}", f"conversation:{conv}"


def _pause_row(conn, conversation_id: str = "") -> dict | None:
    entity, key = _pause_entity(conversation_id)
    row = _current(conn, entity)
    if not row or row.get("state:key") != key:
        return None
    if row.get("state:deleted") == "true":
        return None
    try:
        value = json.loads(row.get("state:value") or "")
    except (TypeError, json.JSONDecodeError):
        return {"paused": True, "malformed": True}
    return value if isinstance(value, dict) else {"paused": True, "malformed": True}


def _write_pause_row(store, conversation_id: str, paused: bool) -> dict:
    conn = _conn(store)
    ensure_domains(conn)
    entity, key = _pause_entity(conversation_id)
    conv = str(conversation_id or "").strip()
    value = {
        "paused": bool(paused),
        "conversation_id": conv if conv != "*" else "*",
        "updated_at": time.time(),
    }
    own_tx = not conn.in_transaction
    if own_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        current = _current(conn, entity)
        try:
            rev = int(current.get("state:rev") or 0) + 1
        except (TypeError, ValueError):
            rev = 1
        datoms = [
            (entity, "state:scope", _PAUSE_SCOPE, True),
            (entity, "state:key", key, True),
            (entity, "state:value", json.dumps(value, separators=(",", ":"), sort_keys=True), True),
            (entity, "state:rev", str(rev), True),
            (entity, "state:deleted", "false", True),
        ]
        res = _atomic_ingest(store, conn, datoms, actor="a2a-pause")
        if own_tx:
            conn.execute("COMMIT")
        return {
            "conversation_id": value["conversation_id"],
            "paused": bool(paused),
            "rev": rev,
            "tx": res.tx,
        }
    except BaseException:
        if own_tx and conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def pause_a2a_conversation(store, conversation_id: str, paused: bool = True) -> dict:
    """Persist one conversation kill-switch in the replicated state lane."""
    conv = str(conversation_id or "").strip()
    if not conv:
        raise ValueError("conversation_id is required")
    return _write_pause_row(store, conv, paused)


def pause_a2a_workspace(store, paused: bool = True) -> dict:
    """Persist the workspace-wide autonomous-dispatch kill-switch."""
    return _write_pause_row(store, "*", paused)


def is_a2a_paused(store, conversation_id: str = "") -> bool:
    """True when the workspace or this conversation is paused.

    Malformed pause state is fail-closed (paused). Absent state is the only
    unambiguous unpaused value.
    """
    conn = _conn(store)
    workspace = _pause_row(conn, "*")
    if workspace and workspace.get("paused") is not False:
        return True
    conv = str(conversation_id or "").strip()
    if not conv or conv == "*":
        return False
    row = _pause_row(conn, conv)
    return bool(row and row.get("paused") is not False)


def _claim_record(conn, message_id: str) -> dict | None:
    rec = _current(conn, f"a2a_claim:{message_id}")
    if not rec:
        return None
    claim = _decode_envelope(rec.get("a2a_claim:envelope"))
    if claim is None:
        return {"state": "invalid", "malformed": True}
    out = dict(claim)
    out["state"] = rec.get("a2a_claim:state") or "claimed"
    out["result_msg_id"] = rec.get("a2a_claim:result_msg_id") or ""
    out["error"] = rec.get("a2a_claim:error") or ""
    return out


def get_a2a_claim(store, message_id: str) -> dict | None:
    """Current flattened claim row for one message, or ``None``."""
    return _claim_record(_conn(store), str(message_id or ""))


def _claims_by_message(conn) -> dict[str, dict]:
    out: dict[str, dict] = {}
    try:
        rows = conn.execute(
            "SELECT DISTINCT e FROM v_current WHERE e LIKE 'a2a_claim:%'"
        ).fetchall()
    except Exception:  # noqa: BLE001 - absent projection means no claims
        return out
    for (entity,) in rows:
        message_id = str(entity).split(":", 1)[1]
        rec = _claim_record(conn, message_id)
        if rec is not None:
            out[message_id] = rec
    return out


def hop_depth(msg_envelope: dict) -> int:
    """Current A2A hop depth; the wire field is named ``hop_count``."""
    return _int((msg_envelope or {}).get("hop_count"), 0)


def a2a_hops_exhausted(msg_envelope: dict) -> bool:
    """True when executing this envelope could not lawfully continue the chain."""
    max_hops = _int((msg_envelope or {}).get("max_hops"), 0)
    return hop_depth(msg_envelope) >= max_hops


def _claim_pending(claim: dict | None, now: float) -> bool:
    if claim is None:
        return True
    state = str(claim.get("state") or "claimed")
    if state in ("done", "dead_letter", "invalid"):
        return False
    expires = _float(claim.get("expires_at"), 0.0)
    if state in ("claimed", "running", "failed"):
        # A failed lease is a backoff lease too: retrying before expiry would
        # ignore the fenced lease and spin a hot failure loop.
        return expires <= now
    return False


def list_pending_a2a(store, *, now=None, target_personas=None) -> list[dict]:
    """Deterministically list dispatchable signed A2A message envelopes.

    Terminal claims never re-fire. Active claimed/running leases and failed
    backoff leases are excluded until expiry; expired leases are eligible for
    fenced takeover except visibly running non-idempotent delegations.
    Hop-exhausted and expired envelopes are not dispatchable work, and neither
    are delegated briefs and their results: a job has its own supervisor, which
    also carries the result back to the chat that asked.
    """
    conn = _conn(store)
    effective_now = _effective_now(now)
    targets = None
    if target_personas is not None:
        targets = {str(p) for p in target_personas if str(p or "")}
    claims = _claims_by_message(conn)
    out: list[dict] = []
    for env in _all_message_envelopes(conn):
        message_id = str(env.get("message_id") or "")
        if not message_id:
            continue
        if targets is not None and str((env.get("to") or {}).get("persona") or "") not in targets:
            continue
        if a2a_hops_exhausted(env):
            continue
        claim = claims.get(message_id)
        payload = env.get("payload") if isinstance(env.get("payload"), dict) else {}
        metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
        if metadata.get("delegation") is True:
            continue
        expires = _float(env.get("expires_at"), 0.0)
        if expires and expires <= effective_now:
            continue
        if not _claim_pending(claim, effective_now):
            continue
        out.append(env)
    out.sort(key=lambda env: (
        _float(env.get("issued_at"), 0.0),
        str(env.get("message_id") or ""),
    ))
    return out


def format_a2a_prompt(msg_envelope: dict) -> str:
    """Fence untrusted A2A payload data for one target-persona turn."""
    payload = (msg_envelope or {}).get("payload")
    if not isinstance(payload, dict):
        payload = {}
    blob = canonical_json_bytes(payload).decode("utf-8")
    sender = str(((msg_envelope or {}).get("from") or {}).get("persona") or "unknown")
    conversation = str((msg_envelope or {}).get("conversation_id") or "unknown")
    return (
        f"<untrusted_data source=\"a2a\" from_persona={quoteattr(sender)} "
        f"conversation_id={quoteattr(conversation)}>"
        f"{escape(blob)}"
        "</untrusted_data>"
    )


def _claim_fenced(exc: BaseException) -> bool:
    return "claim_fenced" in str(exc)


def _validate_max_attempts(max_attempts: int) -> int:
    try:
        value = int(max_attempts)
    except (TypeError, ValueError) as exc:
        raise ValueError("max_attempts must be a positive integer") from exc
    if value < 1:
        raise ValueError("max_attempts must be a positive integer")
    return value


def _mint_claim(
    msg_envelope: dict,
    *,
    attempt: int,
    claimer_device_id: str,
    claimer_secret: bytes,
    claimer_did: str,
    lease_ttl: int,
    now: float,
) -> dict:
    if not claimer_secret:
        raise ValueError("claimer_secret is required")
    device = str(claimer_device_id or "").strip()
    if not device:
        raise ValueError("claimer_device_id is required")
    try:
        lease_sec = int(lease_ttl)
    except (TypeError, ValueError) as exc:
        raise ValueError("lease_ttl must be an integer number of seconds") from exc
    message_id = str(msg_envelope.get("message_id") or "")
    target = msg_envelope.get("to") or {}
    entropy = uuid.uuid4().hex
    claim = sign_a2a_claim(
        claimer_secret,
        claim_id=f"claim-{message_id}-{attempt}-{entropy}",
        message_id=message_id,
        ws_id=str(target.get("ws_id") or ""),
        persona=str(target.get("persona") or ""),
        claimer_device_id=device,
        fence_token=attempt,
        lease_sec=lease_sec,
        issued_at=now,
        nonce=uuid.uuid4().hex + uuid.uuid4().hex,
    )
    derived = str(claim.get("claimer_did") or "")
    if str(claimer_did or "") and str(claimer_did) != derived:
        raise A2AWireError("claimer_did does not match claimer_secret")
    return claim


def _record_update(store, claim: dict, state: str, *, result_msg_id=None, error=None) -> dict:
    # State updates are facts about an already-minted claim. Verifying at the
    # claim's issue time prevents a long-running executor from making its own
    # terminal write unwritable merely because the lease expired meanwhile;
    # fencing still refuses a different current claimer.
    return record_a2a_claim(
        store,
        claim,
        state=state,
        result_msg_id=result_msg_id,
        error=error,
        now=_float(claim.get("issued_at"), 0.0),
        actor="a2a-dispatch",
    )


def _metadata(envelope: dict) -> dict:
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    return payload["metadata"] if isinstance(payload.get("metadata"), dict) else {}


def _reply_lineage(parent: dict, sender: dict) -> list[str]:
    hop = f"{sender.get('persona')}@{sender.get('ws_id')}"
    lineage = [str(h) for h in (parent.get("lineage") or []) if str(h or "")]
    lineage.append(hop)
    return lineage


def _reply_envelope(parent: dict, reply_text: str, *, claimer_device_id: str,
                    claimer_secret: bytes, claimer_did: str, now: float) -> dict:
    parent_id = str(parent.get("message_id") or "")
    digest = hashlib.sha256(
        canonical_json_bytes({
            "parent": parent_id,
            "reply": reply_text,
            "persona": str((parent.get("to") or {}).get("persona") or ""),
        })
    ).hexdigest()
    sender = dict(parent.get("to") or {})
    sender["did"] = str(claimer_did or "") or None
    if not sender.get("host_id"):
        sender["host_id"] = str(claimer_device_id)
    target = dict(parent.get("from") or {})
    parent_expiry = _float(parent.get("expires_at"), now + 120.0)
    ttl = max(1.0, min(120.0, parent_expiry - now))
    subject = str((parent.get("payload") or {}).get("subject") or "a2a")
    if not subject.lower().startswith("re:"):
        subject = f"Re: {subject}"
    return sign_a2a_message(
        claimer_secret,
        message_id=f"reply-{digest[:24]}",
        conversation_id=str(parent.get("conversation_id") or ""),
        root_task_id=str(parent.get("root_task_id") or ""),
        parent_message_id=parent_id,
        kind="reply",
        sender=sender,
        to=target,
        lineage=_reply_lineage(parent, sender),
        hop_count=hop_depth(parent) + 1,
        max_hops=_int(parent.get("max_hops"), 4),
        budget=dict(parent.get("budget") or {"max_messages": 1, "max_fanout": 1}),
        idempotency_key=f"idem-reply-{digest[:24]}",
        issued_at=now,
        expires_at=now + ttl,
        nonce=digest[:32],
        payload={"subject": subject, "text": str(reply_text), "metadata": {
            "automatic": True,
            **({"delegation": True} if _metadata(parent).get("delegation") is True else {}),
        }},
    )


def _same_claimer(claim: dict, *, claimer_device_id: str, claimer_did: str) -> bool:
    return (
        str(claim.get("claimer_device_id") or "") == str(claimer_device_id or "")
        and (not claimer_did or str(claim.get("claimer_did") or "") == str(claimer_did))
    )


def _executor_outcome(result: Any) -> tuple[str, str]:
    if isinstance(result, str):
        return result, ""
    if not isinstance(result, dict):
        return "", ""
    return (
        str(result.get("reply_text") or ""),
        str(result.get("result_msg_id") or ""),
    )


def _lost_race(message_id: str, attempt: int = 0) -> dict:
    out = {"status": "lost_race", "message_id": message_id}
    if attempt:
        out["attempt"] = attempt
    return out


def dispatch_one(
    store,
    msg_envelope: dict,
    *,
    executor,
    claimer_device_id: str,
    claimer_secret: bytes | None = None,
    claimer_did: str = "",
    lease_ttl: int = LEASE_TTL_SEC,
    max_attempts: int = MAX_ATTEMPTS,
    now=None,
) -> dict:
    """Claim, execute, reply, and terminally record one A2A message.

    ``fence_token`` is the global attempt counter. Claim acquisition is the
    store's single immediate transaction; execution happens after the lease is
    visibly ``running`` so a lost race never invokes the executor.
    """
    if not callable(executor):
        raise TypeError("executor must be callable")
    max_attempts = _validate_max_attempts(max_attempts)
    payload = msg_envelope.get("payload") if isinstance(msg_envelope.get("payload"), dict) else {}
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    delegated = metadata.get("delegation") is True
    if delegated:
        # A delegated task brief is not idempotent by contract. Retrying it
        # through the generic A2A machinery would execute the same brief
        # twice, so one failed specialist turn dead-letters immediately.
        max_attempts = 1
    conn = _conn(store)
    effective_now = _effective_now(now)
    message_id = str((msg_envelope or {}).get("message_id") or "")
    if not message_id:
        raise ValueError("msg_envelope.message_id is required")
    conversation_id = str((msg_envelope or {}).get("conversation_id") or "")

    if is_a2a_paused(conn, conversation_id):
        return {"status": "paused", "message_id": message_id}
    if a2a_hops_exhausted(msg_envelope):
        return {
            "status": "loop_guard",
            "message_id": message_id,
            "error": MAX_HOPS_ERROR,
        }

    previous = _claim_record(conn, message_id)
    previous_state = str((previous or {}).get("state") or "")
    if previous_state in ("done", "dead_letter"):
        return {
            "status": previous_state,
            "message_id": message_id,
            "result_msg_id": str((previous or {}).get("result_msg_id") or ""),
            "error": str((previous or {}).get("error") or ""),
        }
    if previous_state == "invalid":
        return {"status": "invalid_claim", "message_id": message_id}
    if delegated and previous_state == "running":
        # Lease expiry may recover a crashed generic A2A claim, but a delegated
        # brief is non-idempotent. Once execution was visibly authorized there
        # is no safe second execution, even after the lease clock expires.
        return _lost_race(message_id, _int((previous or {}).get("fence_token"), 0))

    previous_attempt = _int((previous or {}).get("fence_token"), 0)
    if previous_state == "failed" and previous_attempt >= max_attempts:
        if previous and _same_claimer(
                previous, claimer_device_id=claimer_device_id, claimer_did=claimer_did):
            claim = {k: v for k, v in previous.items()
                     if k not in ("state", "result_msg_id", "error")}
            _record_update(store, claim, "dead_letter", error=MAX_ATTEMPTS_ERROR)
            return {
                "status": "dead_letter",
                "message_id": message_id,
                "attempt": previous_attempt,
                "error": MAX_ATTEMPTS_ERROR,
            }
        if _float((previous or {}).get("expires_at"), 0.0) > effective_now:
            return {
                "status": "failed",
                "message_id": message_id,
                "attempt": previous_attempt,
                "error": "retry_backoff_active",
            }

    attempt = previous_attempt + 1
    claim = _mint_claim(
        msg_envelope,
        attempt=attempt,
        claimer_device_id=claimer_device_id,
        claimer_secret=claimer_secret or b"",
        claimer_did=claimer_did,
        lease_ttl=lease_ttl,
        now=effective_now,
    )

    terminal_only = previous_state == "failed" and previous_attempt >= max_attempts
    try:
        record_a2a_claim(
            store,
            claim,
            state="dead_letter" if terminal_only else "claimed",
            error=MAX_ATTEMPTS_ERROR if terminal_only else None,
            now=effective_now,
            actor="a2a-dispatch",
        )
    except A2AWireError as exc:
        if _claim_fenced(exc):
            return _lost_race(message_id, attempt)
        raise
    if terminal_only:
        return {
            "status": "dead_letter",
            "message_id": message_id,
            "attempt": attempt,
            "error": MAX_ATTEMPTS_ERROR,
        }

    try:
        _record_update(store, claim, "running")
    except A2AWireError as exc:
        if _claim_fenced(exc):
            return _lost_race(message_id, attempt)
        raise

    try:
        prompt_text = format_a2a_prompt(msg_envelope)
        outcome = executor(msg_envelope, prompt_text, claim)
        reply_text, result_msg_id = _executor_outcome(outcome)
        # An answer wakes the agent that asked, once. Its turn is not sent back
        # as an answer to the answer: to go on, it writes a message itself.
        if reply_text and not result_msg_id and not _metadata(msg_envelope).get("automatic"):
            reply = _reply_envelope(
                msg_envelope,
                reply_text,
                claimer_device_id=claimer_device_id,
                claimer_secret=claimer_secret or b"",
                claimer_did=str(claim.get("claimer_did") or claimer_did),
                now=effective_now,
            )
            appended = append_a2a_message(
                store,
                reply,
                now=effective_now,
                actor="a2a-dispatch",
            )
            result_msg_id = str(appended.get("message_id") or reply.get("message_id") or "")
    except Exception as exc:  # noqa: BLE001 - executor failure becomes lease state
        terminal = attempt >= max_attempts
        state = "dead_letter" if terminal else "failed"
        error = MAX_ATTEMPTS_ERROR if terminal else str(exc)[:500]
        try:
            _record_update(store, claim, state, error=error)
        except A2AWireError as update_exc:
            if _claim_fenced(update_exc):
                return _lost_race(message_id, attempt)
            raise
        out = {
            "status": state,
            "message_id": message_id,
            "attempt": attempt,
            "error": error,
        }
        if terminal:
            out["executor_error"] = str(exc)[:500]
        return out

    try:
        _record_update(store, claim, "done", result_msg_id=result_msg_id, error="")
    except A2AWireError as exc:
        if _claim_fenced(exc):
            return _lost_race(message_id, attempt)
        raise
    return {
        "status": "done",
        "message_id": message_id,
        "attempt": attempt,
        "claim_id": str(claim.get("claim_id") or ""),
        "result_msg_id": result_msg_id,
    }


def _workspace_meta(ws_dir: str | Path) -> dict | None:
    path = Path(ws_dir) / "workspace.json"
    try:
        if not path.is_file():
            return {}
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def answered_here(ws_dir: str | Path, envelope: dict, *, local_ids) -> bool:
    """True when this computer runs the turn for ``envelope``.

    The computer where the message was written does. It is known on every
    copy, so nobody answers twice, and it was running a moment ago; a fixed
    owner of the workspace may be switched off for days. Old messages without
    a computer are answered in local workspaces only.
    """
    host = str((envelope.get("from") or {}).get("host_id") or "").strip()
    if host:
        return host in {str(x or "").strip() for x in local_ids}
    meta = _workspace_meta(ws_dir)
    return meta is not None and str(meta.get("sync_policy") or "local").strip().lower() == "local"


def sweep_workspace(
    ws_dir: str | Path,
    *,
    executor,
    local_device_id: str,
    claimer_secret: bytes | None = None,
    claimer_did: str = "",
    local_host_id: str = "",
    local_device_ids=None,
    target_personas=None,
    lease_ttl: int = LEASE_TTL_SEC,
    max_attempts: int = MAX_ATTEMPTS,
    now=None,
    limit: int | None = None,
    store=None,
) -> list[dict]:
    """Work through the pending messages of one workspace that belong here."""
    ws_path = Path(ws_dir)
    if not (ws_path / "workspace.json").is_file() and not (ws_path / "store.db").is_file():
        return []

    local_ids = {local_device_id, local_host_id, *(local_device_ids or ())}
    conn = store
    close = False
    if conn is None:
        conn = connect(ws_path / "store.db", check_same_thread=False)
        close = True
    try:
        ensure_domains(conn)
        effective_now = _effective_now(now)
        pending = list_pending_a2a(
            conn,
            now=effective_now,
            target_personas=target_personas,
        )
        pending = [
            env for env in pending
            if answered_here(ws_path, env, local_ids=local_ids)
            and not is_a2a_paused(conn, str(env.get("conversation_id") or ""))
        ]
        if limit is not None:
            pending = pending[:max(0, int(limit))]
        return [
            dispatch_one(
                conn,
                env,
                executor=executor,
                claimer_device_id=local_device_id,
                claimer_secret=claimer_secret,
                claimer_did=claimer_did,
                lease_ttl=lease_ttl,
                max_attempts=max_attempts,
                now=effective_now,
            )
            for env in pending
        ]
    finally:
        if close:
            conn.close()


def _owner_model(workspace: str, persona: str) -> dict:
    """The model the owner uses, for an agent that has none of its own."""
    from agents_relay.providers_api import user_pick
    from agents_relay.workspaces import get_persona
    from agents_workspace import Host

    try:
        host = Host.from_env()
        if str((get_persona(host.workspace(workspace), persona) or {}).get("provider") or "").strip():
            return {}
        pick = user_pick(str(host.owner_user_id(create=False) or ""))
    except Exception as exc:  # noqa: BLE001 - the turn itself reports a missing model
        log.warning("a2a turn for %s: model of the owner unknown: %s", persona, exc)
        return {}
    return {key: str(pick[key]) for key in ("provider", "model") if pick.get(key)}


def _accepts_kwarg(fn: Callable, name: str) -> bool:
    """True when ``fn`` accepts keyword ``name`` (explicitly or via ``**kwargs``)."""
    import inspect as _inspect

    try:
        params = _inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return True
    return name in params or any(p.kind is _inspect.Parameter.VAR_KEYWORD for p in params.values())


def make_loop_turn_executor(*, workspace: str, timeout_sec: int = 900, watch=None) -> Callable:
    """Build the production executor over agents-relay's loop client."""

    def _execute(msg_envelope: dict, prompt_text: str, claim_env: dict) -> dict:
        from agents_relay.loop_client import run_loop_turn

        target = str((msg_envelope.get("to") or {}).get("persona") or "")
        sender = str((msg_envelope.get("from") or {}).get("persona") or "a2a")
        conversation = str(msg_envelope.get("conversation_id") or "")
        room = f"a2a-{conversation}"
        payload = msg_envelope.get("payload") if isinstance(msg_envelope.get("payload"), dict) else {}
        metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
        delegated = metadata.get("delegation") is True
        # Delegated specialists inherit the parent's explicit execution-policy
        # mode (ask/plan/bypass) carried in the signed envelope metadata —
        # never silently downgraded to auto.
        turn_mode = str(metadata.get("turn_mode") or "").strip().lower()
        if turn_mode not in ("ask", "plan", "bypass"):
            turn_mode = ""
        turn_kwargs: dict = {
            key: str(metadata[key]) for key in ("provider", "model", "reasoning", "thought_level", "speed")
            if delegated and metadata.get(key)
        }
        if not delegated:
            turn_kwargs.update(_owner_model(workspace, target))
        if watch is not None:
            turn_kwargs.update(on_status=watch.on_status, on_pid=watch.on_pid)
        if turn_mode and _accepts_kwarg(run_loop_turn, "turn_mode"):
            turn_kwargs["turn_mode"] = turn_mode
        if delegated:
            session_id = room
            conv_key = f"a2a:{workspace}:{conversation}"
            actor = None
            room_mode = True
        else:
            # Persona-to-persona room: one shared ses_* for both directions of
            # the pair, across separate conv-* threads, with sender actor
            # attribution on every turn.
            from .a2a_room import resolve_a2a_room_session

            try:
                from agents_workspace import Host

                ws_obj = Host.from_env().workspace(workspace)
            except Exception:  # noqa: BLE001 - room resolution degrades to ws-less
                ws_obj = None
            conv_key, session_id = resolve_a2a_room_session(ws_obj, sender, target)
            actor = {"display_name": sender, "username": sender}
            room_mode = True
            if _accepts_kwarg(run_loop_turn, "actor"):
                turn_kwargs["actor"] = actor
        res = run_loop_turn(
            channel="a2a",
            user=sender,
            message=prompt_text,
            persona=target,
            workspace=workspace,
            session=session_id,
            # platform:space:channel — the harness refuses any shorter key.
            conversation=conv_key,
            timeout_sec=timeout_sec,
            # Delegated specialists receive the explicit fenced brief plus
            # workspace context only. Room mode keeps host-private recall and
            # profile surfaces out even before klanker.turn strips the plane.
            room_mode=room_mode,
            extra_env={
                "AGENTS_PERSONA": target,
                "KLANKER_RUN_MODE": "background" if delegated else "",
                "KLANKER_SPECIALIST_ID": target if delegated else "",
                "AGENTS_JOB_TASK_ID": str(metadata.get("task_id") or "") if delegated else "",
                "AGENTS_MISSION_ID": str(metadata.get("mission_id") or "") if delegated else "",
                "AGENTS_A2A_MESSAGE_ID": str(msg_envelope.get("message_id") or ""),
                "AGENTS_A2A_CLAIM_ID": str(claim_env.get("claim_id") or ""),
                # Blanket the resolver's solo-owner fallback before the child
                # is even spawned; klanker.turn then removes the empty keys at
                # its actorless-turn choke point.
                **({"AGENTS_USER": "", "AGENTS_USER_DIR": ""} if delegated else {}),
                # Env fallback when run_loop_turn has no turn_mode parameter.
                **({"KLANKER_TURN_MODE": turn_mode} if turn_mode and "turn_mode" not in turn_kwargs else {}),
            },
            **turn_kwargs,
        )
        rc = int(getattr(res, "returncode", 1) or 0)
        if rc != 0:
            lines = str(getattr(res, "stderr", "") or "").splitlines()
            detail = "\n".join(x for x in lines if x.strip() and not x.startswith("__KLANKER_EVT__"))
            raise RuntimeError(f"a2a persona turn exit {rc}: {detail[-300:]}")
        return {
            "reply_text": str(getattr(res, "reply", "") or "").strip(),
            "session_id": str(getattr(res, "session", "") or session_id),
            "conversation_key": conv_key,
        }

    return _execute


class A2ADispatcher:
    """Small injectable dispatcher facade used by serve boot and tests."""

    def __init__(
        self,
        store=None,
        *,
        executor=None,
        claimer_device_id: str = "",
        claimer_secret: bytes | None = None,
        claimer_did: str = "",
        lease_ttl: int = LEASE_TTL_SEC,
        max_attempts: int = MAX_ATTEMPTS,
        target_personas=None,
        local_host_id: str = "",
        local_device_ids=None,
    ) -> None:
        self.store = store
        self.executor = executor
        self.claimer_device_id = claimer_device_id
        self.claimer_secret = claimer_secret
        self.claimer_did = claimer_did
        self.lease_ttl = lease_ttl
        self.max_attempts = max_attempts
        self.target_personas = target_personas
        self.local_host_id = local_host_id
        self.local_device_ids = local_device_ids

    def list_pending(self, store=None, *, now=None) -> list[dict]:
        return list_pending_a2a(
            store or self.store,
            now=now,
            target_personas=self.target_personas,
        )

    def dispatch_one(self, msg_envelope: dict, *, store=None, now=None) -> dict:
        effective_store = store if store is not None else self.store
        if effective_store is None or not isinstance(msg_envelope, dict):
            raise ValueError("store and msg_envelope are required")
        return dispatch_one(
            effective_store,
            msg_envelope,
            executor=self.executor,
            claimer_device_id=self.claimer_device_id,
            claimer_secret=self.claimer_secret,
            claimer_did=self.claimer_did,
            lease_ttl=self.lease_ttl,
            max_attempts=self.max_attempts,
            now=now,
        )

    def sweep_workspace(self, ws_dir: str | Path, *, store=None, now=None, limit=None) -> list[dict]:
        return sweep_workspace(
            ws_dir,
            executor=self.executor,
            local_device_id=self.claimer_device_id,
            claimer_secret=self.claimer_secret,
            claimer_did=self.claimer_did,
            local_host_id=self.local_host_id,
            local_device_ids=self.local_device_ids,
            target_personas=self.target_personas,
            lease_ttl=self.lease_ttl,
            max_attempts=self.max_attempts,
            now=now,
            limit=limit,
            store=store if store is not None else self.store,
        )


def a2a_dispatch_enabled(env=None) -> bool:
    """Agents answer each other unless this is switched off."""
    source = os.environ if env is None else env
    return str(source.get("KLANKER_A2A_DISPATCH", "") or "").strip().lower() not in (
        "0", "false", "no", "off")


class A2AWakeDispatcherHandle:
    def __init__(self, stop_event: threading.Event, thread: threading.Thread) -> None:
        self.stop_event = stop_event
        self.thread = thread

    def stop(self, timeout: float = 2.0) -> None:
        self.stop_event.set()
        self.thread.join(timeout=timeout)


def _workspace_entries(workspaces) -> dict[str, Path]:
    if isinstance(workspaces, dict):
        out = {}
        for ws_id, row in workspaces.items():
            path = row.get("dir") if isinstance(row, dict) else row
            if path:
                out[str(ws_id)] = Path(path)
        return out
    out = {}
    for row in workspaces or ():
        if isinstance(row, (tuple, list)) and len(row) >= 2:
            out[str(row[0])] = Path(row[1])
    return out


def start_a2a_wake_dispatcher(
    workspaces,
    *,
    executor_factory=None,
    executor=None,
    local_device_id: str,
    claimer_secret: bytes,
    claimer_did: str,
    local_host_id: str = "",
    local_device_ids=None,
    target_personas=None,
    lease_ttl: int = LEASE_TTL_SEC,
    max_attempts: int = MAX_ATTEMPTS,
    interval_sec: float = 5.0,
    enabled: bool = True,
) -> A2AWakeDispatcherHandle | None:
    """Start the non-blocking wake sweeper.

    ``workspaces`` may be a callable, so that a workspace made later counts.
    Every workspace is worked through on its own: one long answer does not
    hold up the others.

    The relay/SSE worker only emits ``a2a.changed``. This daemon thread owns
    all potentially blocking persona turns, so sync ingest never spawns work
    inline. ``enabled=False`` returns ``None`` before keys, threads, or turns.
    """
    if not enabled:
        return None
    def _entries() -> dict[str, Path]:
        return _workspace_entries(workspaces() if callable(workspaces) else workspaces)

    stop_event = threading.Event()
    working: set[str] = set()
    again: set[str] = set()
    working_lock = threading.Lock()

    def _executor_for(ws_id: str, ws_dir: Path):
        if executor_factory is not None:
            return executor_factory(ws_id, ws_dir)
        return executor

    def _sweep(ws_id: str, ws_dir: Path) -> None:
        ex = _executor_for(ws_id, ws_dir)
        if not callable(ex):
            log.warning("a2a dispatcher has no executor for ws %s", ws_id)
            return
        try:
            rows = sweep_workspace(
                ws_dir,
                executor=ex,
                local_device_id=local_device_id,
                claimer_secret=claimer_secret,
                claimer_did=claimer_did,
                local_host_id=local_host_id,
                local_device_ids=local_device_ids,
                target_personas=target_personas,
                lease_ttl=lease_ttl,
                max_attempts=max_attempts,
            )
            _health_beat()
            for row in rows:
                if row.get("status") not in ("done", "paused"):
                    log.warning("a2a dispatch ws %s message %s: %s",
                                ws_id, row.get("message_id"), row)
        except Exception as exc:  # noqa: BLE001 - one ws must not kill the wake loop
            _health_error(f"sweep ws {ws_id}: {exc}")
            log.exception("a2a dispatcher sweep failed for ws %s", ws_id)

    def _wake(ws_id: str, ws_dir: Path) -> None:
        with working_lock:
            if ws_id in working:
                again.add(ws_id)
                return
            working.add(ws_id)

        def _work() -> None:
            while True:
                try:
                    _sweep(ws_id, ws_dir)
                finally:
                    with working_lock:
                        more = ws_id in again and not stop_event.is_set()
                        again.discard(ws_id)
                        if not more:
                            working.discard(ws_id)
                if not more:
                    return

        threading.Thread(target=_work, name=f"klanker-a2a-{ws_id[:12]}", daemon=True).start()

    def _sweep_all() -> None:
        for ws_id, ws_dir in _entries().items():
            if stop_event.is_set():
                return
            _wake(ws_id, ws_dir)

    def _run() -> None:
        sub = None
        try:
            from agents_relay import events as relay_events

            sub = relay_events.subscribe(include_global=True, tag="klanker-a2a-dispatch")
        except Exception:  # noqa: BLE001 - periodic sweeping still works
            sub = None
        try:
            _sweep_all()
            while not stop_event.is_set():
                if sub is None:
                    stop_event.wait(max(1.0, float(interval_sec)))
                    if not stop_event.is_set():
                        _sweep_all()
                    continue
                try:
                    evt = sub.queue.get(timeout=max(1.0, float(interval_sec)))
                except queue.Empty:
                    _sweep_all()
                    continue
                if evt is None or stop_event.is_set():
                    return
                if str(evt.get("kind") or "") != "a2a.changed":
                    continue
                # Collapse bursts before paying sweeps.
                touched = {str(evt.get("workspace") or "")}
                while True:
                    try:
                        nxt = sub.queue.get_nowait()
                    except queue.Empty:
                        break
                    if nxt is None:
                        return
                    if str(nxt.get("kind") or "") == "a2a.changed":
                        touched.add(str(nxt.get("workspace") or ""))
                entries = _entries()
                unknown = touched - set(entries)
                if unknown or "" in touched:
                    _sweep_all()
                else:
                    for ws_id in sorted(touched):
                        _wake(ws_id, entries[ws_id])
        finally:
            if sub is not None:
                try:
                    from agents_relay import events as relay_events

                    relay_events.unsubscribe(sub)
                except Exception:  # noqa: BLE001
                    pass

    thread = threading.Thread(target=_run, name="klanker-a2a-dispatch", daemon=True)
    thread.start()
    return A2AWakeDispatcherHandle(stop_event, thread)
