"""Append-only signed A2A message/claim datom lane.

The signed envelope is the immutable fact; the flat attrs are only a
queryable projection. Every write is one ingest transaction so the datoms
enter the ordinary op log and replicate without a separate file lane.
"""
from __future__ import annotations

import json
import time
from typing import Any

from agents_store.ingest import ingest
from agents_wire.a2a import (A2AWireError, claim_winner,
                             validate_a2a_transition, verify_a2a_claim,
                             verify_a2a_message)
from agents_wire.canon import canonical_json_bytes
from agents_wire.hlc import fresh_ord

from .msgsync import actor as make_actor
from .msgsync import local_node_id, next_seq
from .store_domains import ensure_domains

MSG_PREFIX = "a2a_msg:"
CLAIM_PREFIX = "a2a_claim:"
_CLAIM_STATES = {"claimed", "running", "done", "failed", "dead_letter"}
_UPDATE_STATES = {"running", "done", "failed", "dead_letter"}


def _conn(store):
    if hasattr(store, "execute"):
        return store
    inner = getattr(store, "conn", None)
    if inner is not None and hasattr(inner, "execute"):
        return inner
    raise TypeError("store must be a sqlite connection or expose .conn")


def _canonical_json(obj: Any) -> str:
    return canonical_json_bytes(obj).decode("utf-8")


def _decode_envelope(text: Any) -> dict | None:
    if isinstance(text, dict):
        return dict(text)
    try:
        out = json.loads(str(text or ""))
    except (TypeError, json.JSONDecodeError):
        return None
    return out if isinstance(out, dict) else None


def _current(conn, entity: str) -> dict[str, str]:
    try:
        rows = conn.execute(
            "SELECT a, v FROM v_current WHERE e = ?", (entity,)).fetchall()
    except Exception:  # noqa: BLE001 - missing schema/projection means absent
        return {}
    return {str(a): str(v or "") for a, v in rows}


def _msg_envelope(conn, message_id: str) -> dict | None:
    return _decode_envelope(_current(conn, f"{MSG_PREFIX}{message_id}").get("a2a_msg:envelope"))


def _all_message_envelopes(conn) -> list[dict]:
    try:
        rows = conn.execute(
            "SELECT v FROM v_current WHERE a = 'a2a_msg:envelope'").fetchall()
    except Exception:  # noqa: BLE001
        return []
    out = []
    for (value,) in rows:
        env = _decode_envelope(value)
        if env is not None:
            out.append(env)
    return out


def _origin(store, conn, actor: str) -> tuple[str, str, int]:
    node = str(getattr(store, "local_node_id", "") or getattr(store, "node_id", "") or local_node_id())
    origin = make_actor("relay", node, f"a2a:{actor or 'a2a'}")
    return origin, fresh_ord(conn, node), next_seq(conn, origin)


def _atomic_ingest(store, conn, datoms: list[tuple[str, str, str, bool]], *, actor: str):
    ensure_domains(conn)
    origin, hlc, seq = _origin(store, conn, actor)
    res = ingest(conn, origin, seq, hlc, datoms)
    if res.refused:
        raise A2AWireError(f"a2a datoms refused by store ingest: {res.refused}")
    return res


def append_a2a_message(store, envelope, *, trusted_signers=None, now=None,
                       actor="a2a") -> dict:
    """Verify and append one immutable signed A2A message envelope.

    Identical redelivery is idempotent. Different bytes for the same message
    id, idempotency-key reuse already resolves to the original message, and
    every parented write passes the pure wire transition guard.
    """
    conn = _conn(store)
    env = verify_a2a_message(envelope, now=now, trusted_signers=trusted_signers)
    message_id = str(env["message_id"])
    entity = f"{MSG_PREFIX}{message_id}"
    ensure_domains(conn)

    own_tx = not conn.in_transaction
    if own_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        existing = _decode_envelope(_current(conn, entity).get("a2a_msg:envelope"))
        if existing is not None:
            if _canonical_json(existing) == _canonical_json(env):
                result = {"created": False, "message_id": message_id,
                          "entity": entity, "idempotent": True}
                if own_tx:
                    conn.execute("COMMIT")
                return result
            raise A2AWireError(f"write_once_conflict: a2a message {message_id} already exists")

        conv = str(env["conversation_id"])
        idem = str(env["idempotency_key"])
        sender_persona = str((env.get("from") or {}).get("persona") or "")
        conv_envs = [m for m in _all_message_envelopes(conn)
                     if str(m.get("conversation_id") or "") == conv]
        for old in conv_envs:
            if (str(old.get("idempotency_key") or "") == idem
                    and str((old.get("from") or {}).get("persona") or "") == sender_persona):
                result = {"created": False,
                          "message_id": str(old.get("message_id") or ""),
                          "entity": f"{MSG_PREFIX}{old.get('message_id')}",
                          "idempotent": True}
                if own_tx:
                    conn.execute("COMMIT")
                return result

        parent_id = env.get("parent_message_id")
        if parent_id:
            parent = _msg_envelope(conn, str(parent_id))
            if parent is None:
                raise A2AWireError(f"missing_parent: {parent_id}")
            fanout = sum(1 for m in conv_envs
                         if str(m.get("parent_message_id") or "") == str(parent_id))
            validate_a2a_transition(
                parent, env,
                conversation_msg_count=len(conv_envs),
                parent_fanout_count=fanout)

        value = _canonical_json(env)
        datoms = [
            (entity, "a2a_msg:envelope", value, True),
            (entity, "a2a_msg:conversation_id", conv, True),
            (entity, "a2a_msg:root_task_id", str(env["root_task_id"]), True),
            (entity, "a2a_msg:to_persona", str((env.get("to") or {}).get("persona") or ""), True),
            (entity, "a2a_msg:from_persona", sender_persona, True),
            (entity, "a2a_msg:kind", str(env["kind"]), True),
        ]
        res = _atomic_ingest(store, conn, datoms, actor=actor)
        if own_tx:
            conn.execute("COMMIT")
        return {"created": True, "message_id": message_id, "entity": entity,
                "tx": res.tx, "applied": res.applied, "idempotent": False}
    except BaseException:
        if own_tx and conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def record_a2a_claim(store, claim_envelope, *, state="claimed",
                     result_msg_id=None, error=None, trusted_signers=None, now=None,
                     actor="a2a") -> dict:
    """Verify and record one signed A2A lease claim/state transition."""
    conn = _conn(store)
    claim = verify_a2a_claim(claim_envelope, now=now, trusted_signers=trusted_signers)
    state = str(state or "claimed")
    if state not in _CLAIM_STATES:
        raise A2AWireError(f"bad_claim_state: {state}")
    message_id = str(claim["message_id"])
    entity = f"{CLAIM_PREFIX}{message_id}"
    ensure_domains(conn)
    effective_now = time.time() if now is None else float(now)

    own_tx = not conn.in_transaction
    if own_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        current = _current(conn, entity)
        prev = _decode_envelope(current.get("a2a_claim:envelope"))
        prev_state = str(current.get("a2a_claim:state") or "")
        created = True
        if prev is not None:
            if (_canonical_json(prev) == _canonical_json(claim) and prev_state == state
                    and str(current.get("a2a_claim:result_msg_id") or "") == str(result_msg_id or "")
                    and str(current.get("a2a_claim:error") or "") == str(error or "")):
                if own_tx:
                    conn.execute("COMMIT")
                return {"created": False, "message_id": message_id,
                        "entity": entity, "state": state, "idempotent": True}
            same_claimer = (str(prev.get("claimer_device_id")) == str(claim.get("claimer_device_id"))
                            and str(prev.get("claimer_did")) == str(claim.get("claimer_did")))
            new_fence = int(claim.get("fence_token") or 0)
            prev_fence = int(prev.get("fence_token") or 0)
            try:
                same_fence_split_winner = (
                    new_fence == prev_fence and claim_winner(claim, prev) is claim
                )
            except A2AWireError:
                same_fence_split_winner = False
            own_update = (same_claimer and state in _UPDATE_STATES
                          and new_fence >= prev_fence)
            expired_higher_fence = (float(prev.get("expires_at") or 0) <= effective_now
                                    and new_fence > prev_fence)
            if not (own_update or expired_higher_fence or same_fence_split_winner):
                raise A2AWireError("claim_fenced")
            created = not same_claimer

        value = _canonical_json(claim)
        datoms = [
            (entity, "a2a_claim:envelope", value, True),
            (entity, "a2a_claim:state", state, True),
            (entity, "a2a_claim:result_msg_id", str(result_msg_id or ""), True),
            (entity, "a2a_claim:error", str(error or ""), True),
        ]
        res = _atomic_ingest(store, conn, datoms, actor=actor)
        if own_tx:
            conn.execute("COMMIT")
        return {"created": created, "message_id": message_id, "entity": entity,
                "state": state, "error": str(error or ""),
                "tx": res.tx, "applied": res.applied,
                "idempotent": False}
    except BaseException:
        if own_tx and conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def project_a2a_threads(store, *, legacy_inbox_rows=None) -> list[dict]:
    """Fold signed A2A datoms into derived conversation threads.

    Pure read model: no mutation, and legacy inbox rows are merged as
    read-only compatibility entries with ``legacy: True``.
    """
    conn = _conn(store)
    messages = _all_message_envelopes(conn)
    convs: dict[str, list[dict]] = {}
    for env in messages:
        convs.setdefault(str(env.get("conversation_id") or ""), []).append(env)

    claims_by_message: dict[str, dict] = {}
    try:
        rows = conn.execute(
            "SELECT e, a, v FROM v_current WHERE a IN"
            " ('a2a_claim:envelope', 'a2a_claim:state', 'a2a_claim:result_msg_id', 'a2a_claim:error')"
        ).fetchall()
    except Exception:  # noqa: BLE001
        rows = []
    grouped: dict[str, dict[str, str]] = {}
    for entity, attr, value in rows:
        grouped.setdefault(str(entity), {})[str(attr)] = str(value or "")
    for rec in grouped.values():
        claim = _decode_envelope(rec.get("a2a_claim:envelope"))
        if claim is None:
            continue
        mid = str(claim.get("message_id") or "")
        rec2 = dict(claim)
        rec2["state"] = rec.get("a2a_claim:state") or "claimed"
        rec2["result_msg_id"] = rec.get("a2a_claim:result_msg_id") or ""
        rec2["error"] = rec.get("a2a_claim:error") or ""
        old = claims_by_message.get(mid)
        if old is None or claim_winner(rec2, old) is rec2:
            claims_by_message[mid] = rec2

    out: list[dict] = []
    for conversation_id, rows in convs.items():
        rows.sort(key=lambda e: (float(e.get("issued_at") or 0), str(e.get("message_id") or "")))
        latest = rows[-1]
        root = next((m for m in rows if not m.get("parent_message_id")), rows[0])
        claims = [claims_by_message[str(m.get("message_id"))]
                  for m in rows if str(m.get("message_id")) in claims_by_message]
        latest_claim = None
        for claim in claims:
            if latest_claim is None or claim_winner(claim, latest_claim) is claim:
                latest_claim = claim
        status = (latest_claim or {}).get("state") or str(latest.get("kind") or "open")
        out.append({
            "conversation_id": conversation_id,
            "root_task_id": str(root.get("root_task_id") or latest.get("root_task_id") or ""),
            "messages": rows,
            "latest_claim": latest_claim,
            "status": status,
            "hop_count": int(latest.get("hop_count") or 0),
            "max_hops": int(latest.get("max_hops") or 0),
            "from_persona": str((root.get("from") or {}).get("persona") or ""),
            "to_persona": str((root.get("to") or {}).get("persona") or ""),
            "subject": str((root.get("payload") or {}).get("subject") or ""),
            "updated_at": max(float(m.get("issued_at") or 0) for m in rows),
            "legacy": False,
        })
    out.sort(key=lambda row: (float(row.get("updated_at") or 0), str(row.get("conversation_id") or "")))
    for row in legacy_inbox_rows or []:
        if isinstance(row, dict):
            legacy = dict(row)
            legacy["legacy"] = True
            out.append(legacy)
    return out
