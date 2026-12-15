"""Per-plane E2E op-log encryption key management (klanker#250).

The hub is ciphertext-only for an E2E-enabled plane: op frames are sealed
into the agents-wire ``v3`` shape before they leave this host, and only
routing metadata (``ord``/``plane_id``/``signer``/``scope``/``auth``)
stays clear. Plane symmetric keys live host-only at
``<host>/keys/e2e-<plane>-<id>.json`` — ``keys/`` is already inside the
documented never-sync boundary, and this module keeps it that way: key
material never enters datoms, frames, or logs.

Key distribution uses the agents-wire keywrap lane
(``build_keywrap_bundle``/``extract_plane_key`` — Ed25519 DIDs converted
to X25519 internally); a recipient never sees another device's wrap.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Iterable, Mapping

log = logging.getLogger(__name__)

_PLANES = ("workspace", "user")
_KEYFILE_VERSION = 1


def _safe_id(plane_id: str) -> str:
    text = str(plane_id or "").strip()
    if not text:
        raise ValueError("plane_id must be non-empty")
    return re.sub(r"[^A-Za-z0-9._-]", "_", text)[:96]


def _keys_dir() -> Path | None:
    try:
        from agents_keys.store import keys_dir

        return keys_dir()
    except Exception:  # noqa: BLE001 - agents-keys absent (bare tests)
        return None


def plane_key_path(plane: str, plane_id: str) -> Path | None:
    """``<host>/keys/e2e-<plane>-<id>.json`` — inside the never-sync boundary."""
    if plane not in _PLANES:
        raise ValueError(f"plane must be one of {_PLANES}")
    base = _keys_dir()
    if base is None:
        return None
    return base / f"e2e-{plane}-{_safe_id(plane_id)}.json"


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(str(text) + "=" * (-len(str(text)) % 4))


def _read_state(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(state, ensure_ascii=False, separators=(",", ":")) + "\n")
        try:
            os.chmod(tmp, 0o600)
        except OSError:  # Windows ACLs — best effort, file is host-only anyway
            pass
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _env_forces_e2e() -> bool:
    return os.environ.get("KLANKER_E2E_OPLOG", "").strip() in ("1", "true", "yes")


def load_plane_keys(plane: str, plane_id: str) -> dict[int, bytes]:
    """``{key_gen: key_bytes}`` for one plane; empty when unset or unreadable.

    A corrupt key file fails closed to empty — sealing is then impossible
    and inbound sealed frames refuse loudly instead of decrypting garbage.
    """
    path = plane_key_path(plane, plane_id)
    if path is None or not path.is_file():
        return {}
    state = _read_state(path)
    out: dict[int, bytes] = {}
    for gen, text in (state.get("keys") or {}).items():
        try:
            raw = _b64d(str(text))
        except Exception:  # noqa: BLE001 - skip undecodable entry loudly
            log.warning("e2e plane %s/%s: undecodable key entry gen %r",
                        plane, plane_id, gen)
            continue
        if len(raw) == 32:
            try:
                out[int(gen)] = raw
            except (TypeError, ValueError):
                pass
    return out


def plane_state(plane: str, plane_id: str) -> dict:
    """Raw state file contents (no key material decoding)."""
    path = plane_key_path(plane, plane_id)
    if path is None or not path.is_file():
        return {}
    return _read_state(path)


def plane_e2e_enabled(plane: str, plane_id: str) -> bool:
    """Whether outbound ops for this plane seal before hitting the wire.

    Active when the operator opted the plane in (state file ``enabled``)
    or when the fleet-wide env ``KLANKER_E2E_OPLOG=1`` is set AND this
    host already holds a plane key (never auto-mints inside a sync worker
    — key minting is an explicit administrative act).
    """
    state = plane_state(plane, plane_id)
    if state.get("enabled") and load_plane_keys(plane, plane_id):
        return True
    return bool(_env_forces_e2e() and load_plane_keys(plane, plane_id))


def plane_require_e2e(plane: str, plane_id: str) -> bool:
    """Whether plaintext inbound op frames refuse for this plane.

    Once a plane is E2E-enabled there is no downgrade path: a plaintext
    frame is either a legacy peer mistake or a hub stripping ciphertext,
    and both must fail closed loudly rather than ingest.
    """
    return plane_e2e_enabled(plane, plane_id)


def enable_plane_e2e(plane: str, plane_id: str, *, enabled: bool = True) -> int:
    """Opt a plane into E2E, minting generation 1 on first enable.

    Returns the current key generation. Key minting only ever happens
    here — an explicit administrative act — never inside a sync worker.
    """
    from agents_sync.e2e import generate_plane_key

    path = plane_key_path(plane, plane_id)
    if path is None:
        raise RuntimeError("agents-keys keys dir unavailable — cannot persist plane key")
    state = _read_state(path) if path.is_file() else {}
    keys = dict(state.get("keys") or {})
    gen = int(state.get("gen") or 0)
    if enabled and not keys:
        gen = 1
        keys[str(gen)] = _b64e(generate_plane_key())
    out = {
        "v": _KEYFILE_VERSION,
        "plane": plane,
        "plane_id": str(plane_id),
        "enabled": bool(enabled),
        "gen": gen,
        "keys": keys,
    }
    _write_state(path, out)
    if enabled:
        log.warning("E2E op-log encryption ENABLED for %s/%s (key gen %d) — "
                    "host-only key at %s", plane, plane_id, gen or 1, path)
    return gen or 1


def rotate_plane_key(plane: str, plane_id: str) -> int:
    """Mint the next key generation; old generations stay for decryption."""
    from agents_sync.e2e import generate_plane_key

    path = plane_key_path(plane, plane_id)
    if path is None:
        raise RuntimeError("agents-keys keys dir unavailable — cannot persist plane key")
    state = _read_state(path) if path.is_file() else {}
    keys = dict(state.get("keys") or {})
    gen = int(state.get("gen") or 0) + 1
    keys[str(gen)] = _b64e(generate_plane_key())
    out = {
        "v": _KEYFILE_VERSION,
        "plane": plane,
        "plane_id": str(plane_id),
        "enabled": bool(state.get("enabled", True)),
        "gen": gen,
        "keys": keys,
    }
    _write_state(path, out)
    log.warning("e2e plane %s/%s: rotated to key generation %d", plane, plane_id, gen)
    return gen


def current_key(plane: str, plane_id: str) -> tuple[int, bytes] | None:
    """The active (highest-generation) plane key, or None."""
    keys = load_plane_keys(plane, plane_id)
    if not keys:
        return None
    state = plane_state(plane, plane_id)
    gen = int(state.get("gen") or max(keys))
    if gen not in keys:
        gen = max(keys)
    return gen, keys[gen]


# ---------------------------------------------------------------------------
# Keywrap distribution
# ---------------------------------------------------------------------------

def build_recipient_bundles(plane: str, plane_id: str,
                            recipient_dids: Iterable[str]) -> list[dict]:
    """Wrap the active plane key for each recipient device DID."""
    from agents_sync.e2e import build_keywrap_bundle

    cur = current_key(plane, plane_id)
    if cur is None:
        raise RuntimeError(f"no e2e plane key for {plane}/{plane_id}")
    gen, key = cur
    return build_keywrap_bundle(key, list(recipient_dids),
                                plane_id=str(plane_id), key_gen=gen)


def accept_keywrap_bundles(bundles: Iterable[Mapping[str, Any]],
                           plane: str, plane_id: str) -> int:
    """Unwrap this device's plane key from a bundle list and persist it.

    Uses the host device Ed25519 key (Ed25519->X25519 inside agents-wire).
    Returns the accepted generation. Fail-closed: no matching/valid wrap
    raises ``CryptoError`` from agents-sync and nothing is written.
    """
    from agents_sync.e2e import extract_plane_key

    from .oplog_auth import device_secret_bytes

    secret, _did = device_secret_bytes()
    if not secret:
        raise RuntimeError("no device key on this host — cannot unwrap plane key")
    gen, key = extract_plane_key(list(bundles or []), secret,
                                 expected_plane_id=str(plane_id))
    path = plane_key_path(plane, plane_id)
    if path is None:
        raise RuntimeError("agents-keys keys dir unavailable — cannot persist plane key")
    state = _read_state(path) if path.is_file() else {}
    keys = dict(state.get("keys") or {})
    keys[str(gen)] = _b64e(key)
    out = {
        "v": _KEYFILE_VERSION,
        "plane": plane,
        "plane_id": str(plane_id),
        "enabled": bool(state.get("enabled", True)),
        "gen": max(int(state.get("gen") or 0), gen),
        "keys": keys,
    }
    _write_state(path, out)
    return gen


# ---------------------------------------------------------------------------
# Seal / unseal helpers (thin wiring over agents_sync.e2e)
# ---------------------------------------------------------------------------

def seal_frame(frame: Mapping[str, Any], plane: str, plane_id: str,
               signer_did: str) -> dict:
    """Seal one plaintext op frame with the active plane key.

    Raises loud when the plane has no key — an enabled plane must never
    degrade to silent plaintext emission.
    """
    from agents_sync.e2e import seal_op_frame

    cur = current_key(plane, plane_id)
    if cur is None:
        raise RuntimeError(
            f"e2e plane {plane}/{plane_id} enabled but no plane key present — "
            "refusing to emit plaintext")
    gen, key = cur
    return seal_op_frame(frame, key, plane_id=str(plane_id),
                         signer_did=signer_did, key_gen=gen)


def unseal_frame(frame: dict, plane: str, plane_id: str) -> dict:
    """Fail-closed decrypt of one sealed frame back to its plaintext body.

    The clear ``signer`` field is AEAD-bound, so it self-authenticates as
    the expected signer; the downstream signature verifier remains the
    cryptographic trust gate exactly as for plaintext frames.
    """
    from agents_sync.e2e import unseal_op_frame

    keys = load_plane_keys(plane, plane_id)
    if not keys:
        from agents_wire.errors import CryptoError

        raise CryptoError(
            f"missing_e2e_key: no plane key for {plane}/{plane_id}")
    return unseal_op_frame(
        frame, keys,
        expected_plane_id=str(plane_id),
        expected_signer_did=str(frame.get("signer") or ""))
