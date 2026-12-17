"""Op-log frame signing & signer revocation for klanker sync (klanker#331/#332).

DID wave D3/D4: every ws/user op-log envelope can carry an Ed25519
``auth`` object (``agents-wire`` ``oplog-sig-ed25519/1``) minted by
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
import json
import logging
import os
import tempfile
import threading
from pathlib import Path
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
    from agents_wire.hlc import fresh_ord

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
# Fleet pubkey directory (klanker#339) & user-plane signer pinning (#340)
# ---------------------------------------------------------------------------

def device_secret_bytes() -> tuple[bytes, str]:
    """This host's device Ed25519 secret bytes + did:key, or ``(b"", "")``.

    Never mints: key creation is a pairing-time act. The 64-byte libsodium
    secret is accepted verbatim by every ``agents-wire`` signing profile
    (``normalize_ed25519_secret``). The bytes are host-only secret material
    and must never cross the wire, a trace, or a datom.
    """
    try:
        from agents_keys.store import key_path, load, sodium_secret_bytes
        from agents_relay.devicekeys import DEVICE_KEY_SLUG

        if not key_path(DEVICE_KEY_SLUG).is_file():
            return b"", ""
        key, did, _path = load(DEVICE_KEY_SLUG)
        did = str(did or "").strip()
        if not did.startswith("did:key:z"):
            return b"", ""
        return sodium_secret_bytes(key), did
    except Exception:  # noqa: BLE001 - relay/keys absent or unkeyed host
        return b"", ""


def _local_device_did() -> str:
    """This host's device did:key when a key file already exists, else ''."""
    try:
        from agents_keys.store import key_path, load
        from agents_relay.devicekeys import DEVICE_KEY_SLUG

        if not key_path(DEVICE_KEY_SLUG).is_file():
            return ""
        _key, did, _path = load(DEVICE_KEY_SLUG)
        did = str(did or "").strip()
        return did if did.startswith("did:key:z") else ""
    except Exception:  # noqa: BLE001 - relay/keys absent or unkeyed
        return ""


def _local_user_did(uid: str) -> str:
    """This host's user-plane did:key for ``uid`` when present, else ''."""
    try:
        from agents_keys.store import key_path, load
        from agents_relay.devicekeys import user_key_slug

        slug = user_key_slug(uid)
        if not key_path(slug).is_file():
            return ""
        _key, did, _path = load(slug)
        did = str(did or "").strip()
        return did if did.startswith("did:key:z") else ""
    except Exception:  # noqa: BLE001 - relay/keys absent or unkeyed
        return ""


def _bool_datom(value: Any, *, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    text = str(value or "").strip().lower()
    if text in ("true", "1", "yes"):
        return True
    if text in ("false", "0", "no"):
        return False
    return default


def store_fleet_key_directory(conn) -> dict[str, dict[str, Any]]:
    """``{did: {device_id, role, host_id, active}}`` from ``fleet_key:*`` datoms.

    Fail-closed: DB query errors raise loudly instead of returning an empty map.
    """
    try:
        rows = conn.execute(
            "SELECT e, a, v FROM v_current WHERE a IN ("
            "'fleet_key:did', 'fleet_key:device_id', 'fleet_key:role',"
            " 'fleet_key:host_id', 'fleet_key:active')").fetchall()
    except Exception as exc:  # noqa: BLE001 - fail closed loud
        log.error("store_fleet_key_directory query failed: %s", exc)
        raise
    per: dict[str, dict[str, str]] = {}
    for entity, attr, value in rows:
        per.setdefault(str(entity), {})[str(attr)] = str(value or "")
    out: dict[str, dict[str, Any]] = {}
    for entity, rec in per.items():
        did = rec.get("fleet_key:did", "").strip()
        if not did and entity.startswith("fleet_key:"):
            did = entity.removeprefix("fleet_key:").strip()
        if not did.startswith("did:key:z"):
            continue
        out[did] = {
            "device_id": rec.get("fleet_key:device_id", "").strip(),
            "role": rec.get("fleet_key:role", "").strip() or "host",
            "host_id": rec.get("fleet_key:host_id", "").strip(),
            "active": _bool_datom(rec.get("fleet_key:active"), default=True),
        }
    return out


def store_trusted_signers(conn) -> set[str]:
    """Active fleet pubkey DIDs from the replicated ``fleet_key:*`` directory.

    Empty set before the first directory arrives (cold bootstrap); once
    populated, spokes enforce ``untrusted_signer`` against this live set.
    """
    return {
        did for did, row in store_fleet_key_directory(conn).items()
        if row.get("active")
    }


def heal_hub_fleet_key(conn, *, hub_id: str, hub_did: str, node: str = "") -> bool:
    """Repair the legacy-upgrade gap for a hub's missing ``fleet_key`` row.

    Fail-closed by construction: malformed input, revoked keys, already
    present keys, and device/host-id substitution attempts all refuse.
    """
    hub_id = str(hub_id or "").strip()
    hub_did = str(hub_did or "").strip()
    if not hub_id or not hub_did.startswith("did:key:z"):
        return False
    if is_signer_revoked(conn, hub_did, ""):
        log.warning("fleet_key heal refused: hub %s signer %s is revoked",
                    hub_id, hub_did)
        return False

    from agents_store.ingest import ingest
    from agents_wire.hlc import fresh_ord

    from .msgsync import actor, local_node_id, next_seq
    from .store_domains import ensure_domains

    ensure_domains(conn)
    fleet_dir = store_fleet_key_directory(conn)
    if hub_did in fleet_dir:
        return False
    if any(
            hub_id in (str(row.get("device_id") or "").strip(),
                       str(row.get("host_id") or "").strip())
            for row in fleet_dir.values()):
        log.warning(
            "fleet_key heal refused: hub %s already pinned to different did (got %s)",
            hub_id, hub_did)
        return False

    node = node or local_node_id()
    origin = actor("proj", node, "fleet_key_heal")
    entity = f"fleet_key:{hub_did}"
    datoms = [
        (entity, "fleet_key:did", hub_did, True),
        (entity, "fleet_key:device_id", hub_id, True),
        (entity, "fleet_key:role", "host", True),
        (entity, "fleet_key:host_id", hub_id, True),
        (entity, "fleet_key:active", "true", True),
    ]
    res = ingest(conn, origin, next_seq(conn, origin), fresh_ord(conn, node), datoms)
    if res.refused:
        log.warning("fleet_key heal refused for hub %s (%s): %d datoms refused",
                    hub_id, hub_did, res.refused)
        return False
    log.info("fleet_key self-healed for hub %s (%s)", hub_id, hub_did)
    return True


def publish_fleet_keys(conn, *, ws_members: set[str] | None = None,
                       node: str = "") -> int:
    """Idempotently publish hub + paired-device pubkeys into ``fleet_key:*``.

    No-op on keyless hosts (so we never emit unsigned ``fleet_key:*`` datoms).
    Minimal disclosure: when ``ws_members`` is given, non-``host`` guest
    devices outside that workspace's member set are omitted.
    """
    hub_did = _local_device_did()
    if not hub_did:
        return 0
    from agents_store.ingest import ingest
    from agents_wire.hlc import fresh_ord

    from .msgsync import actor, local_node_id, next_seq
    from .store_domains import ensure_domains

    ensure_domains(conn)
    node = node or local_node_id()
    hub_host_id = ""
    try:
        from agents_workspace import Host

        hub_host_id = str(Host.from_env().host_id() or "")
    except Exception:  # noqa: BLE001
        pass

    desired: dict[str, dict[str, Any]] = {
        hub_did: {
            "device_id": node,
            "role": "host",
            "host_id": hub_host_id or node,
            "active": True,
        },
    }
    try:
        from agents_relay.devices import load_devices

        devices = load_devices() or {}
    except Exception:  # noqa: BLE001
        devices = {}
    for dev_id, meta in sorted(devices.items()):
        if not isinstance(meta, dict):
            continue
        did = str(meta.get("pubkey_did") or "").strip()
        if not did.startswith("did:key:z"):
            continue
        role = str(meta.get("role") or "host").strip() or "host"
        if ws_members is not None and role != "host" and str(dev_id) not in ws_members:
            continue
        desired[did] = {
            "device_id": str(dev_id),
            "role": role,
            "host_id": str(meta.get("host_id") or ""),
            "active": True,
        }

    current = store_fleet_key_directory(conn)
    # Deactivate previously-published keys no longer in the active fleet set.
    for did, prev in current.items():
        if did not in desired and prev.get("active"):
            desired[did] = {
                "device_id": prev.get("device_id", ""),
                "role": prev.get("role", "host"),
                "host_id": prev.get("host_id", ""),
                "active": False,
            }

    changed = [
        (did, entry) for did, entry in sorted(desired.items())
        if current.get(did) != entry
    ]
    if not changed:
        return 0

    hlc = fresh_ord(conn, node)
    datoms: list[tuple[str, str, str, bool]] = []
    for did, entry in changed:
        entity = f"fleet_key:{did}"
        datoms.extend([
            (entity, "fleet_key:did", did, True),
            (entity, "fleet_key:device_id", str(entry["device_id"]), True),
            (entity, "fleet_key:role", str(entry["role"]), True),
            (entity, "fleet_key:host_id", str(entry["host_id"]), True),
            (entity, "fleet_key:active", "true" if entry["active"] else "false", True),
        ])
    origin = actor("proj", node, "fleet_key")
    res = ingest(conn, origin, next_seq(conn, origin), hlc, datoms)
    if res.refused:
        log.warning("fleet_key directory datoms refused (%d)", len(res.refused))
        return 0
    return len(changed)


def store_user_key_did(conn, uid: str) -> str:
    """Replicated ``user_key:<uid>`` signing DID from ``v_current``, or ''."""
    entity = f"user_key:{uid}"
    try:
        rows = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'user_key:did'",
            (entity,)).fetchall()
    except Exception as exc:  # noqa: BLE001 - fail closed loud
        log.error("store_user_key_did query failed: %s", exc)
        raise
    for (val,) in rows:
        did = str(val or "").strip()
        if did.startswith("did:key:z"):
            return did
    return ""


def publish_user_key(conn, uid: str, *, node: str = "") -> bool:
    """Idempotently publish this host's user-plane DID into ``user_key:<uid>``."""
    did = _local_user_did(uid)
    if not did:
        return False
    from agents_store.ingest import ingest
    from agents_wire.hlc import fresh_ord

    from .msgsync import actor, local_node_id, next_seq
    from .store_domains import ensure_domains

    ensure_domains(conn)
    if store_user_key_did(conn, uid) == did:
        return False
    node = node or local_node_id()
    hlc = fresh_ord(conn, node)
    entity = f"user_key:{uid}"
    origin = actor("proj", node, f"user_key:{uid}")
    datoms = [
        (entity, "user_key:uid", str(uid), True),
        (entity, "user_key:did", did, True),
    ]
    res = ingest(conn, origin, next_seq(conn, origin), hlc, datoms)
    if res.refused:
        log.warning("user_key datoms refused for %s", uid)
        return False
    return True


def _read_json_did(path: Path) -> str:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return ""
    if not isinstance(data, dict):
        return ""
    did = str(data.get("did") or "").strip()
    return did if did.startswith("did:key:z") else ""


def record_user_signer_pin(user_dir: str | Path, uid: str, did: str) -> None:
    """Persist TOFU user-plane signer pin in ``<user_dir>/signer_pin.json``."""
    did = str(did or "").strip()
    if not did.startswith("did:key:z"):
        return
    base = Path(user_dir)
    base.mkdir(parents=True, exist_ok=True)
    target = base / "signer_pin.json"
    if _read_json_did(target) == did:
        return
    fd, tmp = tempfile.mkstemp(dir=str(base), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"uid": str(uid), "did": did},
                                ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, target)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def resolve_user_expected_did(conn, uid: str,
                              user_dir: str | Path | None = None) -> str:
    """Resolve the pinned signing DID for user plane ``uid`` (klanker#340).

    Precedence:
      1. Local user key file on disk (ground truth when this host holds it).
      2. Replicated ``user_key:<uid>`` datom in ``store.db``.
      3. ``<user_dir>/user.json`` ``did`` field (set by hello convergence).
      4. ``<user_dir>/signer_pin.json`` (TOFU pin from first verified frame).
    """
    local_did = _local_user_did(uid)
    if local_did:
        return local_did
    store_did = store_user_key_did(conn, uid)
    if store_did:
        return store_did
    if user_dir is not None:
        base = Path(user_dir)
        meta_did = _read_json_did(base / "user.json")
        if meta_did and not is_signer_revoked(conn, meta_did, ""):
            return meta_did
        pin_did = _read_json_did(base / "signer_pin.json")
        if pin_did and not is_signer_revoked(conn, pin_did, ""):
            return pin_did
    return ""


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


_UNSIGNED_FORBIDDEN_PREFIXES = ("signer_rev:", "fleet_key:", "user_key:")


def _touches_signer_rev(env: dict) -> bool:
    """True when the frame writes signer-revocation datoms."""
    for d in _frame_datoms(env):
        e = str(d.get("e") or "")
        a = str(d.get("a") or "")
        if e.startswith("signer_rev:") or a.startswith("signer_rev:"):
            return True
    return False


def _touches_unsigned_forbidden(env: dict) -> bool:
    """True when the frame writes trust-directory or revocation datoms."""
    for d in _frame_datoms(env):
        e = str(d.get("e") or "")
        a = str(d.get("a") or "")
        if e.startswith(_UNSIGNED_FORBIDDEN_PREFIXES) or a.startswith(_UNSIGNED_FORBIDDEN_PREFIXES):
            return True
    return False


_A2A_PREFIXES = ("a2a_msg:", "a2a_claim:")


def _touches_a2a(env: dict) -> bool:
    """True when the frame writes or scrubs signed inter-persona/claim datoms."""
    if str(env.get("note") or "").startswith(_A2A_PREFIXES):
        return True
    for ev in env.get("events") or []:
        if isinstance(ev, dict) and str(ev.get("note") or "").startswith(_A2A_PREFIXES):
            return True
    for d in _frame_datoms(env):
        e = str(d.get("e") or "")
        a = str(d.get("a") or "")
        if e.startswith(_A2A_PREFIXES) or a.startswith(_A2A_PREFIXES):
            return True
    return False


def _a2a_trust_set(conn, trusted_signers) -> set[str]:
    """Resolve embedded-A2A signer pins by precedence.

    Caller-supplied pins are authoritative when present; otherwise the
    replicated fleet_key directory is the fleet-wide pin set. The local
    device registry is only a bootstrap fallback before either lane exists.
    """
    if trusted_signers is not None:
        try:
            pinned = {str(x) for x in (trusted_signers() or set()) if str(x or "")}
        except Exception:  # noqa: BLE001 - broken trust source fails closed below
            pinned = set()
            log.warning("trusted signer callback failed while checking embedded A2A", exc_info=True)
        if pinned:
            return pinned
    try:
        fleet = {str(did) for did, rec in store_fleet_key_directory(conn).items()
                 if did and rec.get("active")}
    except Exception:  # noqa: BLE001 - directory absent on legacy/minimal stores
        fleet = set()
    if fleet:
        return fleet
    try:
        from agents_relay.devices import all_device_pubkeys

        return {str(did) for did in all_device_pubkeys() if str(did or "")}
    except Exception:  # noqa: BLE001 - registry absent in bare tests
        return set()


def _embedded_a2a_error(conn, env: dict, trusted_signers=None) -> str:
    """Cryptographically validate embedded A2A envelopes; '' means valid/absent.

    The lane is append-only and envelope-led: a replicated frame may not
    retract A2A facts, may not write bare projection facets without the
    signed envelope, and the envelope must match the entity it lands on.
    """
    if not _touches_a2a(env):
        return ""
    try:
        from agents_wire.a2a import verify_a2a_claim, verify_a2a_message
    except Exception as exc:  # noqa: BLE001 - missing wire contract fails closed
        return f"a2a wire verifier unavailable: {exc}"
    if str(env.get("note") or "").startswith(_A2A_PREFIXES):
        return "append-only A2A scrub is forbidden"
    for ev in env.get("events") or []:
        if isinstance(ev, dict) and str(ev.get("note") or "").startswith(_A2A_PREFIXES):
            return "append-only A2A scrub is forbidden"
    allowed = _a2a_trust_set(conn, trusted_signers)
    pins = allowed or None
    entities: dict[str, dict[str, object]] = {}
    for row in _frame_datoms(env):
        attr = str(row.get("a") or "")
        entity = str(row.get("e") or "")
        if not (entity.startswith(_A2A_PREFIXES) or attr.startswith(_A2A_PREFIXES)):
            continue
        if row.get("added") is not True:
            return f"{entity or '<unknown>'}: append-only A2A datom retraction is forbidden"
        rec = entities.setdefault(entity, {"attrs": set(), "envelope": None})
        rec["attrs"].add(attr)
        if attr in ("a2a_msg:envelope", "a2a_claim:envelope"):
            try:
                embedded = json.loads(str(row.get("v") or ""))
            except (TypeError, json.JSONDecodeError) as exc:
                return f"{attr}: invalid embedded envelope json: {exc}"
            try:
                issued = embedded.get("issued_at") if isinstance(embedded, dict) else None
                # Replication is historical: validate time controls at issue
                # time while still checking schema, digest/binding, trust, sig.
                if attr == "a2a_msg:envelope":
                    verified = verify_a2a_message(embedded, now=issued, trusted_signers=pins)
                    if entity != f"a2a_msg:{verified.get('message_id')}":
                        return f"{entity}: message envelope/entity id mismatch"
                else:
                    verified = verify_a2a_claim(embedded, now=issued, trusted_signers=pins)
                    if entity != f"a2a_claim:{verified.get('message_id')}":
                        return f"{entity}: claim envelope/entity id mismatch"
                rec["envelope"] = verified
            except Exception as exc:  # noqa: BLE001 - typed wire errors carry detail
                return f"{attr}: {exc}"
    for entity, rec in entities.items():
        embedded = rec.get("envelope")
        if embedded is None:
            return f"{entity}: missing signed embedded A2A envelope"
        attrs = rec.get("attrs") or set()
        if entity.startswith("a2a_msg:"):
            checks = {
                "a2a_msg:conversation_id": embedded.get("conversation_id"),
                "a2a_msg:root_task_id": embedded.get("root_task_id"),
                "a2a_msg:kind": embedded.get("kind"),
                "a2a_msg:to_persona": (embedded.get("to") or {}).get("persona"),
                "a2a_msg:from_persona": (embedded.get("from") or {}).get("persona"),
            }
            for row in _frame_datoms(env):
                attr = str(row.get("a") or "")
                if str(row.get("e") or "") == entity and attr in checks:
                    if str(row.get("v") or "") != str(checks[attr] or ""):
                        return f"{entity}: {attr} does not match signed envelope"
    return ""


def _touches_privileged(env: dict) -> bool:
    """True when the frame writes revocation/trust-dir datoms or is a scrub op."""
    if str(env.get("op") or "") == "scrub":
        return True
    for row in env.get("events") or []:
        if isinstance(row, dict) and str(row.get("op") or "") == "scrub":
            return True
    return _touches_unsigned_forbidden(env)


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
            if _touches_a2a(env):
                return _refuse_auth(conn, env, "unsigned_privileged",
                                    f"ws={ws_id} actor={actor} embedded-a2a")
            if _touches_unsigned_forbidden(env):
                # Signer revocation and trust-directory updates must never
                # travel unsigned — grace is for plain datoms only, otherwise
                # a legacy unkeyed member could revoke keys or poison fleet
                # trust without any signature.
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
                from agents_wire.hlc import normalize_node_id
                from agents_wire.origin import parse_actor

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

        embedded_error = _embedded_a2a_error(conn, env, trusted_signers)
        if embedded_error:
            return _refuse_auth(conn, env, "bad_a2a_envelope",
                                f"ws={ws_id} signer={signer} {embedded_error}")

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
            else:
                # Spoke-side privileged-op gate (klanker#339): check local
                # devices.json first; once the replicated fleet_key directory
                # has bootstrapped on this spoke, fail closed unless signer
                # is an active role=='host' key in the directory.
                if reg is not None and str(reg.get("role") or "") != "host":
                    return _refuse_auth(
                        conn, env, "signer_unauthorized",
                        f"signer={signer} role={reg.get('role')} privileged-op")
                try:
                    fleet_dir = store_fleet_key_directory(conn)
                except Exception:  # noqa: BLE001 - directory query error fails closed
                    return _refuse_auth(
                        conn, env, "signer_unauthorized",
                        f"signer={signer} fleet-dir-error privileged-op")
                if fleet_dir:
                    entry = fleet_dir.get(signer)
                    if entry is None or not entry.get("active") or entry.get("role") != "host":
                        role = None if entry is None else entry.get("role")
                        return _refuse_auth(
                            conn, env, "signer_unauthorized",
                            f"signer={signer} role={role} active={entry.get('active') if entry else None} privileged-op")
        return True

    return verify_envelope


def make_user_verifier(conn, uid: str, *,
                       expected_did: Callable[[], str] | None = None,
                       require_signed: bool | None = None,
                       on_verified_signer: Callable[[str], None] | None = None):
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
            if _touches_unsigned_forbidden(env):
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
        if not expected and signer and on_verified_signer is not None:
            try:
                on_verified_signer(signer)
            except Exception:  # noqa: BLE001 - TOFU pin persistence is best-effort
                log.warning("user signer TOFU pin write failed for %s", uid, exc_info=True)
        return True

    return verify_envelope
