"""Op-log frame signing & signer revocation for klanker sync (klanker#331/#332).

DID wave D3/D4: every ws/user op-log envelope can carry an Ed25519
``auth`` object (``agents-oplog-spec`` ``oplog-sig-ed25519/1``) minted by
the originating device's host-only key. Verification runs at the RECEIVING
peer's ingest gate — never at the hub, which only fans bytes out — so a
compromised hub cannot rewrite, forge, or downgrade ops without every
peer refusing them loudly as auditable refusal rows.

Grace contract: legacy unkeyed peers may still send unsigned frames (loud
deprecation warning, counted in ``unsigned_grace_count()``); any device
with a registered pubkey can NEVER downgrade to unsigned, and setting
``KLANKER_REQUIRE_SIGNED_OPS=1`` refuses all unsigned frames.

D4 revocation: the owner writes one ``signer_rev:<did>`` entity per
compromised key. The datom replicates like any other; ops whose hlc is
after the cutoff refuse fleet-wide as ``signer_revoked`` while pre-cutoff
history stays valid — revocation never rewrites the past.
"""
from __future__ import annotations

import hashlib
import logging
import os
import threading
from typing import Any, Callable

log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Operator-visible mixed-fleet grace counter
# ---------------------------------------------------------------------------

_GRACE_LOCK = threading.Lock()
_UNSIGNED_GRACE_COUNT = 0
_GRACE_WARNED: set[tuple[str, str]] = set()


def unsigned_grace_count() -> int:
    """How many unsigned frames were accepted in the legacy grace window."""
    with _GRACE_LOCK:
        return _UNSIGNED_GRACE_COUNT


def reset_unsigned_grace_count() -> None:
    """Test hook: zero the counter and the once-per-peer warning memory."""
    global _UNSIGNED_GRACE_COUNT
    with _GRACE_LOCK:
        _UNSIGNED_GRACE_COUNT = 0
        _GRACE_WARNED.clear()


def _bump_grace(scope_key: tuple[str, str]) -> None:
    global _UNSIGNED_GRACE_COUNT
    with _GRACE_LOCK:
        _UNSIGNED_GRACE_COUNT += 1
        first = scope_key not in _GRACE_WARNED
        _GRACE_WARNED.add(scope_key)
    if first:
        log.warning(
            "DEPRECATION: accepting unsigned op frame from legacy unkeyed "
            "peer %s on %s — pair the device with a key (DID-D3); unsigned "
            "acceptance goes away when the grace window closes",
            scope_key[0] or "<unknown>", scope_key[1])


def require_signed_ops() -> bool:
    """Operator opt-in strict mode: unsigned frames refuse everywhere."""
    return os.environ.get("KLANKER_REQUIRE_SIGNED_OPS", "").strip() in ("1", "true", "yes")


def _strict(require_signed: bool | None) -> bool:
    if require_signed is not None:
        return bool(require_signed)
    return require_signed_ops()


# ---------------------------------------------------------------------------
# D4 signer revocation datoms
# ---------------------------------------------------------------------------

def revoke_signer(conn, target_did: str, *, after_ord: str = "",
                  revoked_by: str = "", reason: str = "revoked",
                  node: str = "") -> str:
    """Write one ``signer_rev:<did>`` revocation entity into the store.

    Replicates to every peer like any other datom; verification gates on
    it at ingest time. Returns the effective ``after_ord`` cutoff.
    """
    from agents_oplog_spec.hlc import fresh_ord

    from .msgsync import actor, local_node_id, next_seq
    from .store_domains import ensure_domains

    target_did = str(target_did or "").strip()
    if not target_did.startswith("did:key:z"):
        raise ValueError(f"signer revocation target must be a did:key, got {target_did!r}")
    node = node or local_node_id()
    if not after_ord:
        after_ord = fresh_ord(conn, node)
    ensure_domains(conn)
    entity = f"signer_rev:{target_did}"
    origin = actor("proj", node, f"signer_rev:{hashlib.sha256(target_did.encode()).hexdigest()[:12]}")
    datoms = [
        (entity, "signer_rev:did", target_did, True),
        (entity, "signer_rev:after_ord", str(after_ord), True),
        (entity, "signer_rev:revoked_by", str(revoked_by or node), True),
        (entity, "signer_rev:reason", str(reason or "revoked"), True),
    ]
    from agents_store.ingest import ingest

    res = ingest(conn, origin, next_seq(conn, origin), after_ord, datoms)
    if res.refused:
        log.warning("signer revocation datoms refused for %s", target_did)
    return str(after_ord)


def store_revoked_signers(conn) -> dict[str, str]:
    """``{did: after_ord}`` for every signer revocation in the store.

    Fail-closed: a query error is loud, never an empty map — silently
    dropping revocations would resurrect compromised keys.
    """
    try:
        rows = conn.execute(
            "SELECT e, a, v FROM datom WHERE added = 1 AND a IN"
            " ('signer_rev:did', 'signer_rev:after_ord')").fetchall()
    except Exception as exc:  # noqa: BLE001 - fail closed loud
        log.error("store_revoked_signers query failed: %s", exc)
        raise
    per: dict[str, dict[str, set[str]]] = {}
    for entity, attr, value in rows:
        rec = per.setdefault(str(entity), {
            "signer_rev:did": set(), "signer_rev:after_ord": set()})
        rec[str(attr)].add(str(value or ""))
    out: dict[str, str] = {}
    for rec in per.values():
        dids = rec["signer_rev:did"]
        if not dids:
            continue
        # Revocation is monotonic: append-only assertions, never LWW.
        # The strictest cutoff wins; '' means all-time and a missing
        # after_ord assertion is all-time too. Later looser assertions
        # and retractions can never resurrect a revoked signing window.
        cutoffs = rec["signer_rev:after_ord"]
        entity_cutoff = min(cutoffs) if cutoffs else ""
        for did in dids:
            if not did:
                continue
            out[did] = min(out[did], entity_cutoff) if did in out else entity_cutoff
    return out


def is_signer_revoked(conn, signer_did: str, op_hlc: str) -> bool:
    """True when ``signer_did`` may no longer sign an op stamped ``op_hlc``.

    Registry rotation revocations (``revoked_keys``) refuse unconditionally.
    Store revocation is ord-scoped: pre-cutoff ops (``op_hlc <= cutoff``,
    non-empty hlc) stay valid — history is never rewritten.
    """
    signer_did = str(signer_did or "").strip()
    if not signer_did:
        return False
    try:
        from agents_relay.devices import all_revoked_keys

        if signer_did in all_revoked_keys():
            return True
    except Exception:  # noqa: BLE001 - registry unreadable: store gate still applies
        log.debug("revoked-key registry read failed", exc_info=True)
    cutoff = store_revoked_signers(conn).get(signer_did)
    if cutoff is None:
        return False
    if not op_hlc:
        return True  # undatable op from a revoked signer can never pass
    return str(op_hlc) > cutoff


# ---------------------------------------------------------------------------
# Signer factories
# ---------------------------------------------------------------------------

def make_ws_signer():
    """``sign_envelope(env, scope)`` minting this device's ws-plane auth.

    Returns None only when the relay/agents-keys signing substrate is
    unavailable (minimal unit tests) or no device key exists; a genuine
    signing failure logs loud and raises rather than degrading to unsigned.
    """
    try:
        from agents_keys.store import key_path
        from agents_relay.devicekeys import DEVICE_KEY_SLUG, sign_oplog_envelope
    except Exception:  # noqa: BLE001 - relay or agents-keys absent
        log.debug("ws signer unavailable: agents_relay.devicekeys import failed", exc_info=True)
        return None

    def sign_envelope(env: dict, scope: str):
        # Auto-signs whenever a device key EXISTS — never mints inside
        # a sync worker (key minting is a pairing-time act; a keyless
        # unit-test or pre-pairing host stays unsigned rather than
        # polluting the real host key dir).
        try:
            if not key_path(DEVICE_KEY_SLUG).is_file():
                return None
        except Exception:
            log.error("device key path check failed for scope %s", scope, exc_info=True)
            raise
        try:
            return sign_oplog_envelope(env, scope)
        except Exception:
            # A keyed host must never degrade to silent unsigned output:
            # pack_ops would otherwise emit a frame the anti-downgrade
            # gate itself forbids. Brick loudly until the key is repaired
            # or the device is re-paired.
            log.error("op-log envelope signing failed for scope %s", scope, exc_info=True)
            raise

    return sign_envelope


def make_user_signer(uid: str):
    """``sign_envelope(env, scope)`` minting user-plane auth for ``uid``."""
    try:
        from agents_keys.store import key_path
        from agents_relay.devicekeys import sign_oplog_envelope, user_key_slug
    except Exception:  # noqa: BLE001
        log.debug("user signer unavailable: agents_relay.devicekeys import failed", exc_info=True)
        return None

    def sign_envelope(env: dict, scope: str):
        # Same contract as the ws signer: sign when the user key
        # exists, never mint from inside a sync worker.
        try:
            if not key_path(user_key_slug(uid)).is_file():
                return None
        except Exception:
            log.error("user key path check failed for uid %s", uid, exc_info=True)
            raise
        try:
            return sign_oplog_envelope(env, scope, uid=uid)
        except Exception:
            log.error("user op-log envelope signing failed for uid %s", uid, exc_info=True)
            raise

    return sign_envelope


# ---------------------------------------------------------------------------
# Verifier factories
# ---------------------------------------------------------------------------

def _frame_datoms(env: dict) -> list[dict]:
    """Every datom row a frame carries, v1 flat and v2 events shapes."""
    out: list[dict] = []
    for row in env.get("datoms") or []:
        if isinstance(row, dict):
            out.append(row)
    for ev in env.get("events") or []:
        if isinstance(ev, dict):
            for row in ev.get("datoms") or []:
                if isinstance(row, dict):
                    out.append(row)
    return out


def _touches_signer_rev(env: dict) -> bool:
    """True when the frame writes signer-revocation datoms."""
    for d in _frame_datoms(env):
        e = str(d.get("e") or "")
        a = str(d.get("a") or "")
        if e.startswith("signer_rev:") or a.startswith("signer_rev:"):
            return True
    return False


def _touches_privileged(env: dict) -> bool:
    """True when the frame writes revocation datoms or is a scrub op."""
    if str(env.get("op") or "") == "scrub":
        return True
    for row in env.get("events") or []:
        if isinstance(row, dict) and str(row.get("op") or "") == "scrub":
            return True
    for d in _frame_datoms(env):
        e = str(d.get("e") or "")
        a = str(d.get("a") or "")
        if e.startswith("signer_rev:") or a.startswith("signer_rev:"):
            return True
    return False


def _refuse_auth(conn, env: dict, reason: str, detail: str) -> bool:
    from agents_store.ingest import record_auth_refusal

    actor = str(env.get("actor") or "")
    seq = env.get("seq")
    try:
        seq = int(seq) if seq is not None else 0
    except (TypeError, ValueError):
        seq = 0
    record_auth_refusal(conn, actor, seq, reason, detail)
    log.warning("op-log frame refused (%s): %s", reason, detail)
    return False


def make_ws_verifier(conn, ws_id: str, *, peer_device_id: str = "",
                     peer_node: str = "", is_hub: bool = False,
                     trusted_signers: Callable[[], set] | None = None,
                     require_signed: bool | None = None):
    """``verify_envelope(env, scope) -> bool`` for ``ws:<id>`` frames.

    Step A verifies the Ed25519 signature cryptographically (pure from the
    did:key in the frame — no registry needed). Step B gates a signed
    frame on revocation, hub sender/actor consistency, spoke trust, and
    privileged-op authority. Every refusal writes one auditable refusal
    row and never touches the dedupe index, so a healed redelivery of the
    same op still applies.
    """
    from agents_relay.devicekeys import verify_oplog_envelope
    from agents_relay.devices import all_device_pubkeys, device_pubkey, load_devices

    def verify_envelope(env: dict, scope: str) -> bool:
        eff_scope = scope or f"ws:{ws_id}"
        signer = ""
        try:
            ok, signer, reason = verify_oplog_envelope(env, eff_scope)
        except Exception:  # noqa: BLE001 - verifier crash must fail closed
            log.warning("verify_oplog_envelope raised", exc_info=True)
            return _refuse_auth(conn, env, "bad_auth", f"ws={ws_id} verifier-error")
        actor = str(env.get("actor") or "")

        if not ok:
            if reason in ("bad_auth", "bad_signature"):
                return _refuse_auth(conn, env, reason,
                                    f"ws={ws_id} signer={signer}")
            # unsigned
            if _touches_signer_rev(env):
                # Signer revocation must never travel unsigned — grace is
                # for plain datoms only, otherwise a legacy unkeyed member
                # could revoke keys fleet-wide without any signature.
                # Scrub frames are narrower in grace: #325 gates ws_member
                # unsigned scrubs at the hub and #316 gates keyed
                # attr-hmac scrubs. Spoke-side refusal of unsigned entity
                # scrubs from a compromised hub requires
                # KLANKER_REQUIRE_SIGNED_OPS=1 (strict mode / D8 cutover)
                # because keyless loopback test fleets legitimately send
                # unsigned scrubs during grace.
                return _refuse_auth(conn, env, "unsigned_privileged",
                                    f"ws={ws_id} actor={actor}")
            if _strict(require_signed):
                return _refuse_auth(conn, env, "unsigned_frame", f"ws={ws_id} actor={actor}")
            if peer_device_id:
                try:
                    reg = device_pubkey(peer_device_id)
                except Exception:  # noqa: BLE001 - unreadable registry fails closed below
                    reg = ""
                if reg:
                    # ANTI-DOWNGRADE: a key-registered device can never
                    # fall back to unsigned — a hub stripping auth must
                    # not downgrade the fleet.
                    return _refuse_auth(conn, env, "unsigned_downgrade",
                                        f"ws={ws_id} peer={peer_device_id}")
            _bump_grace((peer_device_id, f"ws:{ws_id}"))
            return True

        # ---- Step B: cryptographically valid signature, now policy ----
        if is_signer_revoked(conn, signer, str(env.get("hlc") or "")):
            return _refuse_auth(conn, env, "signer_revoked", f"signer={signer}")

        if is_hub and peer_device_id:
            reg_pub = ""
            reg_host = ""
            try:
                reg_pub = device_pubkey(peer_device_id)
                meta = all_device_pubkeys().get(reg_pub) or {}
                reg_host = str(meta.get("host_id") or "")
            except Exception:  # noqa: BLE001 - registry unreadable: no spoof gate possible
                log.debug("device registry read failed in ws verifier", exc_info=True)
            if reg_pub:
                if signer != reg_pub:
                    return _refuse_auth(
                        conn, env, "signer_mismatch",
                        f"ws={ws_id} peer={peer_device_id} signer={signer} registered={reg_pub}")
                # Actor spoofing gate: the actor's node must be one of the
                # peer's own identities — never a sibling device's.
                from agents_oplog_spec.hlc import normalize_node_id
                from agents_oplog_spec.origin import parse_actor

                try:
                    actor_node = parse_actor(actor).node
                except Exception:  # noqa: BLE001 - malformed actor is not a valid node
                    actor_node = ""
                allowed = {peer_device_id}
                if peer_node:
                    allowed.add(peer_node)
                    allowed.add(normalize_node_id(peer_node))
                if reg_host:
                    allowed.add(reg_host)
                    allowed.add(normalize_node_id(reg_host))
                if actor_node not in allowed:
                    return _refuse_auth(
                        conn, env, "actor_spoof",
                        f"actor={actor} peer={peer_device_id}")

        if not is_hub and trusted_signers is not None:
            try:
                allowed = set(trusted_signers() or set())
            except Exception:  # noqa: BLE001 - trust source broken fails closed
                return _refuse_auth(conn, env, "untrusted_signer",
                                    f"signer={signer} trust-source-error")
            if allowed and signer not in allowed:
                return _refuse_auth(conn, env, "untrusted_signer", f"signer={signer}")

        if _touches_privileged(env):
            registry_error = False
            try:
                reg = all_device_pubkeys().get(signer)
            except Exception:  # noqa: BLE001
                reg = None
                registry_error = True
                log.warning("device pubkey registry read failed in privileged-op gate", exc_info=True)
            if is_hub:
                # Hubs fail closed: privileged ops physically redact rows
                # or revoke keys fleet-wide, so both the signing key and
                # the authenticated transport sender must be known owner
                # hosts. In particular, a legacy unkeyed ws_member must
                # never self-sign with a throwaway key and gain authority
                # merely because its device row carries no pubkey_did.
                if registry_error or reg is None or str(reg.get("role") or "") != "host":
                    role = None if reg is None else reg.get("role")
                    return _refuse_auth(
                        conn, env, "signer_unauthorized",
                        f"signer={signer} role={role} privileged-op")
                if peer_device_id:
                    try:
                        meta = load_devices().get(peer_device_id)
                    except Exception:  # noqa: BLE001 - fail closed loud
                        meta = None
                        log.warning("device registry read failed in privileged-op gate", exc_info=True)
                    if meta is None or str(meta.get("role") or "") != "host":
                        role = None if meta is None else meta.get("role")
                        return _refuse_auth(
                            conn, env, "signer_unauthorized",
                            f"peer={peer_device_id} role={role} privileged-op")
            elif reg is not None and str(reg.get("role") or "") != "host":
                # Spokes cannot fail closed on an absent registry row yet:
                # devices.json is hub-local until fleet pubkey trust
                # distribution lands in #339. Registered non-host keys are
                # still refused here; unregistered signers wait on #339's
                # spoke trust distribution.
                return _refuse_auth(
                    conn, env, "signer_unauthorized",
                    f"signer={signer} role={reg.get('role')} privileged-op")
        return True

    return verify_envelope


def make_user_verifier(conn, uid: str, *,
                       expected_did: Callable[[], str] | None = None,
                       require_signed: bool | None = None):
    """``verify_envelope(env, scope) -> bool`` for ``user:<uid>`` frames.

    User-plane frames are signed by the user's own DID — never merely a
    workspace member — so the verifier pins the signer to the expected
    user key when one is known, and a known-key plane can never downgrade
    to unsigned.
    """
    from agents_relay.devicekeys import verify_oplog_envelope

    def verify_envelope(env: dict, scope: str) -> bool:
        eff_scope = scope or f"user:{uid}"
        signer = ""
        try:
            ok, signer, reason = verify_oplog_envelope(env, eff_scope)
        except Exception:  # noqa: BLE001
            log.warning("verify_oplog_envelope raised", exc_info=True)
            return _refuse_auth(conn, env, "bad_auth", f"user={uid} verifier-error")
        actor = str(env.get("actor") or "")

        expected = ""
        if expected_did is not None:
            try:
                expected = str(expected_did() or "").strip()
            except Exception:  # noqa: BLE001 - trust source broken fails closed
                return _refuse_auth(conn, env, "bad_auth", f"user={uid} expected-did-error")

        if not ok:
            if reason in ("bad_auth", "bad_signature"):
                return _refuse_auth(conn, env, reason, f"user={uid} signer={signer}")
            if _touches_signer_rev(env):
                return _refuse_auth(conn, env, "unsigned_privileged",
                                    f"user={uid} actor={actor}")
            if _strict(require_signed):
                return _refuse_auth(conn, env, "unsigned_frame", f"user={uid} actor={actor}")
            if expected:
                return _refuse_auth(conn, env, "unsigned_downgrade", f"user={uid}")
            _bump_grace((f"user:{uid}", f"user:{uid}"))
            return True

        if is_signer_revoked(conn, signer, str(env.get("hlc") or "")):
            return _refuse_auth(conn, env, "signer_revoked", f"signer={signer}")
        if expected and signer != expected:
            return _refuse_auth(conn, env, "signer_mismatch",
                                f"user={uid} signer={signer} expected={expected}")
        return True

    return verify_envelope
