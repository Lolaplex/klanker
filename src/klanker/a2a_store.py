"""Compatibility re-exports for the canonical ``agents_store.a2a_store`` implementation."""

import sys as _sys
import time as _time
from types import ModuleType as _ModuleType

from agents_store import a2a_store as _impl
from agents_store.a2a_store import (
    A2AWireError,
    CLAIM_PREFIX,
    MSG_PREFIX,
    _CLAIM_STATES,
    _UPDATE_STATES,
    _all_message_envelopes,
    _atomic_ingest,
    _atomic_json_write,
    _canonical_json,
    _conn,
    _current,
    _decode_envelope,
    _host_key_did,
    _json_dict,
    _msg_envelope,
    _origin,
    _secret_bytes,
    actor,
    append_a2a_message,
    canonical_json_bytes,
    claim_winner,
    ensure_domains,
    fresh_ord,
    ingest,
    local_node_id,
    next_seq,
    project_a2a_threads,
    record_a2a_claim,
    validate_a2a_transition,
    verify_a2a_claim,
    verify_a2a_message,
)

make_actor = actor


# Execution-fence hardening: upstream claim convergence may rewrite an
# unstarted same-fence ``claimed`` row to the deterministic split winner,
# but once a claim is ``running`` execution has already been authorized.
# Letting a same-fence competitor overwrite that row would make the fence
# retroactive and can invoke two executors. Klanker therefore narrows the
# split-brain convergence escape hatch to pre-execution states while keeping
# the canonical update/expiry/idempotence rules verbatim.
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
    effective_now = _time.time() if now is None else float(now)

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
                    new_fence == prev_fence
                    and prev_state in ("", "claimed")
                    and state == "claimed"
                    and claim_winner(claim, prev) is claim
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


def __getattr__(name: str):
    return getattr(_impl, name)


class _A2AStoreModule(_ModuleType):
    """Mirror test monkeypatches into the implementation module."""

    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        target = "actor" if name == "make_actor" else name
        if not target.startswith("__") and hasattr(_impl, target):
            setattr(_impl, target, value)

    def __delattr__(self, name):
        super().__delattr__(name)
        target = "actor" if name == "make_actor" else name
        if not target.startswith("__") and hasattr(_impl, target):
            delattr(_impl, target)


_sys.modules[__name__].__class__ = _A2AStoreModule
