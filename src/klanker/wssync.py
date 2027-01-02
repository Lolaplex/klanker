"""Workspace sync workers — bind store.db tails to relay channel op frames.

Runs inside `klanker serve` (single instance, thread not daemon). One
`WsSync` per workspace per channel peer:

- spoke side: `WsSync` attached to a `ChannelClient` — drains local ops
  upstream (origin_only), ingests incoming op batches, acks cursors.
- hub side: `SyncRuntime.attach_hub` — lazily creates a `WsSync` per
  (ws, device) so the hub can ingest spoke ops, ack them, and fan out
  every workspace's tail to each connected device.

Delivery is ack-gated: a peer's cursor advances only on `ack`, so the
60s tick re-delivers whatever was lost. Local push fires on `notify()`
(turn writes) plus the tick for out-of-process writes.
"""
from __future__ import annotations

import hashlib
import inspect
import concurrent.futures
import json
import logging
import os
import sqlite3
import tempfile
import threading
import time
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path

from agents_store.db import connect
from agents_store.ingest import (
    ResyncRequired, floor_tx, ingest, ops_since, cursor as store_cursor)
from agents_store.store import Store
from agents_sync.opdist import (
    BoundedSeen, PeerBook, deliver, pack_events, receive, receive_events)

from .msgsync import local_origin_prefixes
from .wsprivacy import announced_policy

try:
    from agents_wire.control import build_control_auth, verify_control_auth
except ImportError:  # agents-wire without the control profile
    build_control_auth = None
    verify_control_auth = None

log = logging.getLogger(__name__)

TICK_SEC = max(1.0, float(
    os.environ.get("KLANKER_SYNC_TICK_SEC", "60") or 60))
WAKE_DEBOUNCE_SEC = 0.05

STALL_SEC = max(5.0, float(os.environ.get("KLANKER_SYNC_STALL_SEC", "45") or 45))


def _client_stream_connected(client) -> bool | None:
    if client is None or bool(getattr(client, "revoked", False)):
        return False
    if hasattr(client, "stream_connected"):
        return bool(getattr(client, "stream_connected", False))
    connected = getattr(client, "connected", None)
    if callable(connected):
        return bool(connected())
    if isinstance(connected, bool):
        return connected
    return None


def _classify_sync_reason(state: str, error: str, role: str,
                          peer_connected: bool | None) -> tuple[str, bool]:
    """Classify one sync state into a stable reason code + retry hint."""
    state = str(state or "")
    error = str(error or "")
    role = str(role or "")
    if error:
        err = error.lower()
        if any(k in err for k in ("collision", "409", "conflict")):
            return ("workspace_collision", False)
        if any(k in err for k in ("401", "403", "auth", "unauth", "revoked",
                                  "signature", "forbidden", "denied", "key")):
            return ("auth_failed", False)
        if any(k in err for k in ("timeout", "timed out", "reset", "refused",
                                  "unreachable", "disconnect", "eof",
                                  "broken pipe", "network")):
            return ("transient_network", True)
        if state == "stalled" or "stalled" in err:
            return ("ack_stalled", True)
        return ("sync_error", True)
    if state == "stalled":
        return ("ack_stalled", True)
    if state == "waiting":
        return ("peers_offline", False) if role == "hub" else ("peers_offline", True)
    if state == "offline":
        return ("peers_offline", False) if role == "hub" else ("hub_unreachable", True)
    if state in ("bootstrapping", "syncing"):
        return ("syncing", False)
    if state == "local":
        return ("local_only", False)
    return ("ok", False)


def _cold_snapshot_threshold() -> int:
    try:
        return max(0, int(os.environ.get("KLANKER_COLD_SNAPSHOT_THRESHOLD", "50")))
    except (TypeError, ValueError):
        return 50
EVENT_BATCH_MAX_ROWS = 100
EVENT_BATCH_MAX_BYTES = 256 * 1024
FORWARD_LOG_NAME = "forward.jsonl"
FORWARD_LOG_KEY = "__forward__"

# Trace-event drain state is per workspace directory but can be touched by
# several peer workers; one process-wide lock keeps seq/offset commits sane.
_EVENT_STATE_LOCK = threading.Lock()

# An invite and an owner's announce both read, change and write the member
# list of a workspace on the hub; one at a time, or one of them is lost.
_MEMBERS_LOCK = threading.RLock()


def _event_state_dir(ws_dir: Path) -> Path:
    return Path(ws_dir) / "sync_events"


def _safe_peer(peer_id: str) -> str:
    text = str(peer_id or "peer").strip() or "peer"
    return "".join(c if c.isalnum() or c in "._-" else "_" for c in text)[:80] or "peer"


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _emit_local_event(kind: str, payload: dict | None = None, *,
                      workspace: str = "") -> None:
    """Fan a sync-originated change onto the local relay SSE bus so
    connected UIs react without Ctrl+R (klanker#184). Sync echoes carry
    ``source: "sync"`` in the payload — SyncRuntime._event_run filters
    them out of its own tick wake or every ingest would re-drain."""
    try:
        from agents_relay import events as _events

        _events.emit_event(kind, payload or {}, workspace=workspace)
    except Exception:  # noqa: BLE001 - no relay bus wired
        pass


def run_control_payload(kind: str, *, workspace: str, session_id: str,
                        run_id: str, host_id: str) -> dict:
    """Canonical ephemeral live-run control frame payload."""
    return {
        "v": 2,
        "op": "run.control",
        "ws": str(workspace or ""),
        "event": str(kind or ""),
        "workspace": str(workspace or ""),
        "session_id": str(session_id or ""),
        "run_id": str(run_id or ""),
        "host_id": str(host_id or ""),
        "ts": time.time(),
    }


def _is_run_control_payload(payload: dict) -> bool:
    return int((payload or {}).get("v") or 0) == 2 and \
        str((payload or {}).get("op") or "") == "run.control" and \
        str((payload or {}).get("event") or "") in ("run.started", "run.done")


def _emit_run_control(payload: dict) -> None:
    """Project one replicated live-run control signal onto this relay bus."""
    kind = str((payload or {}).get("event") or "")
    ws_id = str((payload or {}).get("workspace") or (payload or {}).get("ws") or "")
    if kind not in ("run.started", "run.done") or not ws_id:
        return
    run_id = str((payload or {}).get("run_id") or "")
    body = {
        "workspace": ws_id,
        "ws_id": ws_id,
        "session_id": str((payload or {}).get("session_id") or ""),
        "session": str((payload or {}).get("session_id") or ""),
        "run_id": run_id,
        "run": run_id,
        "id": run_id,
        "host_id": str((payload or {}).get("host_id") or ""),
        "source": "sync",
    }
    _emit_local_event(kind, body, workspace=ws_id)


def _fleet_scrub_keys() -> dict:
    """Fleet scrub key generations held in this host's vault (klanker#316).

    Keyed ``attr-hmac:v<gen>:`` scrub tombstones can only replay/purge or
    gate late arrivals when the generation's HMAC key is present. The keys
    live exclusively in the host vault (never in datoms); they arrive via
    owner-mediated host pairing. An unavailable vault or relay package
    yields an empty mapping — ingest then fails closed loudly on keyed
    scrubs (missing_scrub_key) instead of silently resurrecting content.
    """
    try:
        from agents_relay.scrubkeys import load_fleet_scrub_keys

        return dict(load_fleet_scrub_keys())
    except Exception:  # noqa: BLE001 - vault/relay unavailable == no keys
        return {}


def _fp_parts(value) -> tuple[frozenset, str, str, str]:
    """Normalize an announce/share fingerprint.

    Current shape is ``(frozenset(hosts), label, sync_policy, meta_fp)``.
    Legacy tuples without the metadata digest read with ``meta_fp == ""`` so
    they re-fire once and re-mark in the new shape — metadata-only desired
    state can never be invisible merely because the member-set/label/policy
    stayed constant (klanker#276).
    """
    if isinstance(value, tuple) and len(value) >= 4:
        return (frozenset(value[0] or ()), str(value[1] or ""),
                str(value[2] or ""), str(value[3] or ""))
    if isinstance(value, tuple) and len(value) == 3:
        return (frozenset(value[0] or ()), str(value[1] or ""),
                str(value[2] or ""), "")
    if isinstance(value, tuple) and len(value) == 2:
        return frozenset(value[0] or ()), str(value[1] or ""), "", ""
    return frozenset(value or ()), "", "", ""


def _share_state_path() -> Path | None:
    try:
        from agents_workspace import Host

        return Path(Host.from_env().clients) / "share_state.json"
    except Exception:  # noqa: BLE001 - no host dir (bare tests)
        return None


def _norm_policy(ws) -> str:
    return str(getattr(ws, "sync_policy", "local")
               or "local").strip().lower()


def _effective_policy(ws) -> str:
    """Policy advertised to the owner's own devices.

    Multi-person transport sharing is ended before sync starts.  A legacy
    durable ``shared`` value is therefore sanitized to the own-fleet sync
    policy; member-count privacy remains local through ``ws.is_shared()``
    and never changes the wire policy.
    """
    policy = _norm_policy(ws)
    if policy in ("synced", "shared"):
        return "synced"
    return "local"


def _payload_policy(payload: dict) -> str:
    """Desired own-fleet policy carried by a ws:announce.

    Legacy ``shared`` frames are read as ``synced``: the share-end migration
    has already filtered the member set to owner devices, and the removed
    multi-person policy must not be re-propagated.  Invalid or missing values
    keep the historical provision default.
    """
    raw = str((payload or {}).get("sync_policy") or "").strip().lower()
    if raw and raw not in ("synced", "shared"):
        log.warning("ws announce carried invalid sync_policy %r; using synced", raw)
    return "synced"


def _device_role(device_id: str) -> str:
    """Paired-device role from this host's device registry; '' when the
    device is unpaired/unknown (legacy tests, pre-role rows read as
    ``host`` via the registry default)."""
    try:
        from agents_relay.devices import load_devices

        meta = load_devices().get(device_id) or {}
        return str(meta.get("role") or "")
    except Exception:  # noqa: BLE001 - registry unreadable = unknown
        return ""


def _owner_fleet_snapshot(host, *, projection=None) -> tuple[bool, set[str], dict]:
    """Strict owner projection presence plus positive channel credentials.

    The workspace op ACL compiler already consumes this projection.  Control
    frames need the same distinction here: machine credential/host-id aliases
    explain history, but only active eligible channel rows can carry sync
    authority.
    """
    try:
        from .ownership import owner_uid, project_user_fleet

        uid = owner_uid(host, create=False)
        if not uid:
            return False, set(), {}
        if projection is None:
            try:
                projection = project_user_fleet(host, uid, strict=True)
            except Exception:  # noqa: BLE001 - present-but-unreadable proof closes
                return True, set(), {"projection_error": True}
    except Exception:  # noqa: BLE001 - no owner plane is legacy mode
        return False, set(), {}
    present = any(projection.get(key) for key in (
        "machines", "channel_credentials", "historical_credentials", "bindings"))
    from .remote_dispatch import fleet_positive_channel_ids

    channels = fleet_positive_channel_ids(projection)
    return present, channels, projection


def _projection_route_context(host, projection: dict):
    """Remote-dispatch context for reusing one already-read owner projection."""
    try:
        from .ownership import owner_uid

        uid = owner_uid(host, create=False)
    except Exception:  # noqa: BLE001 - no uid means no foreign-plane context
        uid = ""
    return (host, uid, projection, {}) if uid else None


def _owner_fleet_negative_ids(host, *, fleet_snapshot=None) -> set[str]:
    """Spellings with typed negative owner-fleet evidence.

    Unknown legacy member rows stay untouched for mixed-version migration;
    classified aliases/revoked/ambiguous/credentialless rows must never be
    reintroduced into ``sync_hosts`` by an announce replay.
    """
    present, _channels, projection = fleet_snapshot or _owner_fleet_snapshot(host)
    if not present:
        return set()
    from .remote_dispatch import fleet_transport_negative_ids

    return fleet_transport_negative_ids(projection)


def _owner_member_channel(host, owner: str, ws_id: str = "", *, fleet_snapshot=None, _admitted=None) -> str:
    """Positive workspace-admitted channel for a persisted owner spelling.

    Owner spellings are execution evidence, not members in their own right.
    In fleet mode an unresolvable/unadmitted spelling adds nothing rather than
    being copied back into ``sync_hosts`` as raw authority.
    """
    owner = str(owner or "").strip()
    if not owner:
        return ""
    fleet_present, _channels, projection = fleet_snapshot or _owner_fleet_snapshot(host)
    context = _projection_route_context(host, projection) if fleet_present else None
    try:
        from .remote_dispatch import fleet_channel_for_identity

        channel = fleet_channel_for_identity(owner, ws_id=ws_id, _context=context)
    except Exception:  # noqa: BLE001
        channel = ""
    if not fleet_present:
        return channel or owner
    if not channel:
        return ""
    admitted = None
    if isinstance(context, tuple) and len(context) >= 4 and isinstance(context[3], dict):
        admitted = context[3].get(str(ws_id or ""))
    if admitted is None:
        if _admitted is not None:
            admitted = frozenset(_admitted)
        else:
            try:
                from .ownership import compile_workspace_devices

                ws = host.workspace(ws_id) if ws_id and host.workspace_exists(ws_id) else None
                admitted = compile_workspace_devices(host, ws, strict=False) if ws is not None else frozenset()
            except Exception:  # noqa: BLE001
                return ""
    return channel if channel in admitted else ""


def _execution_owner_device(host, owner: str, device_id: str, ws_id: str = "", *, fleet_snapshot=None, _admitted=None) -> bool:
    """True when a channel device is the current owner-machine identity.

    Legacy stores keep exact owner equality.  In fleet mode neither raw alias
    equality nor DID similarity is enough; both spellings must resolve to the
    same canonical owner machine, with the current-channel comparison as the
    normal credential path.
    """
    owner = str(owner or "").strip()
    device_id = str(device_id or "").strip()
    if not owner or not device_id:
        return False
    fleet_present, _channels, projection = fleet_snapshot or _owner_fleet_snapshot(host)
    if not fleet_present:
        return device_id == owner
    try:
        from .remote_dispatch import _fleet_route_info

        context = _projection_route_context(host, projection)
        if isinstance(context, tuple) and len(context) >= 4 \
                and isinstance(context[3], dict) and _admitted is not None:
            context[3][str(ws_id or "")] = frozenset(_admitted)
        # The sender side must itself be a strict current channel spelling.
        # Historical aliases and mixed-version unknown passthroughs may still
        # route for compatibility, but neither is authenticated owner proof.
        device_info = _fleet_route_info(device_id, ws_id=ws_id, _context=context)
        if not device_info.get("strict") \
                or str(device_info.get("channel") or "") != device_id \
                or not str(device_info.get("target") or ""):
            return False
        owner_info = _fleet_route_info(owner, ws_id=ws_id, _context=context)
        owner_channel = str(owner_info.get("channel") or "") \
            if owner_info.get("strict") and owner_info.get("target") else ""
        if owner_channel and device_id == owner_channel:
            return True
        owner_machine = str(owner_info.get("machine") or "") \
            if owner_info.get("strict") and owner_info.get("target") else ""
        device_machine = str(device_info.get("machine") or "")
        return bool(owner_machine and device_machine and owner_machine == device_machine)
    except Exception:  # noqa: BLE001
        return False


def _owner_announce_authorized(host, device_id: str, sender_role: str,
                               owner: str, existing_members: set[str],
                               ws_id: str = "", *, fleet_snapshot=None,
                               _admitted=None) -> bool:
    """Workspace-owner announce authorization without alias authority.

    Mixed-version stores without owner-fleet evidence keep the pre-v2 closed
    behavior exactly.  Once typed fleet evidence exists, raw equality with a
    persisted owner spelling is meaningless: the sender must be a host-role,
    workspace-admitted positive owner channel.  The exact current channel for
    the owner spelling is authoritative; another already-member co-owner host
    channel may announce only through the existing overlap rule.
    """
    fleet_present, _channels, projection = fleet_snapshot or _owner_fleet_snapshot(host)
    if not fleet_present:
        return device_id == owner or _coowner_overlap(
            host, device_id, sender_role, owner, existing_members, ws_id=ws_id,
            fleet_snapshot=(fleet_present, _channels, projection))
    if sender_role != "host":
        return False
    try:
        from .ownership import compile_workspace_devices
        from .remote_dispatch import fleet_channel_for_identity

        if _admitted is not None:
            admitted = frozenset(_admitted)
        else:
            ws = host.workspace(ws_id) if ws_id and host.workspace_exists(ws_id) else None
            admitted = compile_workspace_devices(host, ws, strict=False) if ws is not None else frozenset()
    except Exception:  # noqa: BLE001 - compile uncertainty is denial
        return False
    if device_id not in admitted:
        return False
    try:
        context = _projection_route_context(host, projection)
        if isinstance(context, tuple) and len(context) >= 4 and isinstance(context[3], dict):
            context[3][str(ws_id or "")] = frozenset(admitted)
        owner_channel = fleet_channel_for_identity(
            owner, ws_id=ws_id, _context=context)
    except Exception:  # noqa: BLE001
        owner_channel = ""
    if owner_channel and device_id == owner_channel:
        return True
    return _coowner_overlap(
        host, device_id, sender_role, owner, existing_members, ws_id=ws_id,
        fleet_snapshot=(fleet_present, _channels, projection), _admitted=admitted)


def _ws_control_strict() -> bool:
    """KLANKER_REQUIRE_SIGNED_WS_CONTROL truthy: unsigned ws control
    frames are refused, not just unsigned-but-present signatures."""
    return os.environ.get(
        "KLANKER_REQUIRE_SIGNED_WS_CONTROL", "").strip().lower() in (
        "1", "true", "yes")


def _local_control_signer():
    """This host's device key as ``(did, sign_fn)`` for control frames,
    or None on keyless hosts. Key custody never leaves agents-keys."""
    try:
        from agents_keys.store import load

        key, did, _path = load("device")
    except Exception:  # noqa: BLE001 - keyless host signs nothing
        return None
    did = str(did or "").strip()
    if not did.startswith("did:key:z"):
        return None

    def sign_fn(data: bytes) -> bytes:
        return bytes(key.sign(bytes(data)).signature)

    return did, sign_fn


def _sign_ws_control_payload(payload: dict) -> dict:
    """Attach a ``ws-control-ed25519/1`` auth object to one ws:announce /
    ws:revoke payload when this host holds a device signing key. Keyless
    hosts publish unsigned exactly as before — verification policy lives
    on the receiving side, never in the publisher."""
    if build_control_auth is None or not isinstance(payload, dict):
        return payload
    if isinstance(payload.get("auth"), dict):
        return payload
    signer = _local_control_signer()
    if signer is None:
        return payload
    did, sign_fn = signer
    try:
        payload["auth"] = build_control_auth(
            payload, signer_did=did, sign_fn=sign_fn)
    except Exception:  # noqa: BLE001 - a signing failure never blocks sync
        log.debug("ws control signing skipped", exc_info=True)
    return payload


def _signers_path() -> Path:
    from agents_workspace import Host

    return Path(Host.from_env().clients) / "ws_control_signers.json"


def _has_signed_before(sender: str, key: str = "") -> bool:
    """Whether ``sender`` ever sent a control frame signed with its registered
    key. With ``key`` this is remembered. Such a device always signs, so an
    unsigned frame in its name comes from somebody else."""
    path = _signers_path()
    try:
        known = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        known = {}
    except (OSError, ValueError):
        log.warning("ws control signers unreadable, treating %s as signing", sender)
        return True
    if key and known.get(sender) != key:
        path.parent.mkdir(parents=True, exist_ok=True)
        _write_json_atomic(path, {**known, sender: key})
        return True
    return sender in known


def _ws_control_auth_ok(sender: str, ws_id: str, kind: str,
                        payload: dict) -> bool:
    """Fail-closed verification gate for inbound ws control frames.

    A hostile or compromised hub can forge routing metadata, so any frame
    carrying an ``auth`` object — and EVERY frame once
    KLANKER_REQUIRE_SIGNED_WS_CONTROL is set — must verify against the
    sender device's registered pubkey DID. Missing, mismatched or invalid
    signatures are rejected and the workspace member set stays unchanged.
    """
    has_auth = isinstance(payload, Mapping) and \
        isinstance(payload.get("auth"), dict)
    if not has_auth and not _ws_control_strict():
        if not _has_signed_before(sender):
            return True
        log.warning("ws %s: %s from %s rejected — this device signs, the frame is unsigned", ws_id, kind, sender)
        return False
    if verify_control_auth is None:
        log.warning(
            "ws %s: %s from %s rejected — agents-wire control profile "
            "unavailable on this host", ws_id, kind, sender)
        return False
    expected = ""
    try:
        from .oplog_auth import device_pubkey

        expected = str(device_pubkey(str(sender or "")) or "").strip()
    except Exception:  # noqa: BLE001 - registry unreadable closes the gate
        expected = ""
    registered = expected.startswith("did:key:z")
    if not registered:
        if not _ws_control_strict():
            signer = str((payload.get("auth") or {}).get("signer") or "").strip()
            if signer.startswith("did:key:z"):
                expected = signer
            else:
                return False
        else:
            log.warning(
                "ws %s: %s from %s rejected — no registered pubkey for the "
                "claimed sender device", ws_id, kind, sender)
            return False

    def verify_fn(sig: bytes, preimage: bytes) -> bool:
        import base64 as _b64

        try:
            from agents_keys.store import verify_did

            sig_b64 = _b64.urlsafe_b64encode(
                bytes(sig)).decode("ascii").rstrip("=")
            verify_did(expected, bytes(preimage), sig_b64)
            return True
        except Exception:  # noqa: BLE001 - a bad proof is False, never a crash
            return False

    ok, reason = verify_control_auth(
        payload, expected_signer_did=expected, verify_fn=verify_fn)
    if not ok:
        log.warning(
            "ws %s: %s from %s rejected — control signature check failed: "
            "%s", ws_id, kind, sender, reason)
    elif registered:
        _has_signed_before(sender, expected)
    return bool(ok)


def _sender_scrub_authorizer(device_id: str, ws_id: str = ""):
    """Live scrub-authority check for one authenticated sender device.

    v1 interim gate for klanker#325: a replicated op='scrub' physically
    deletes rows on every peer it lands on, and pre-fix ingest validated
    only the target — never the origin's authority — so any admitted ws
    member that could craft frames could redact arbitrary entities
    fleet-wide.  Scrub frames are only legitimate when minted by the
    owner's own fleet: the SENDER device (the one identity on the wire a
    peer cannot forge — the relay authenticates it) must read role
    ``host`` in this hub's device registry.  Fail closed: unknown,
    unpaired or unreadable roles refuse.  Resolved at ingest time, not
    worker birth, so a re-pair/role change takes effect immediately and
    a stale worker can never inherit authority the device no longer has.
    """
    device = str(device_id or "")

    def _authorize(actor: str, note) -> bool:
        if not device or _device_role(device) != "host":
            return False
        try:
            from agents_workspace import Host

            host = Host.from_env()
            present, channels, _projection = _owner_fleet_snapshot(host)
        except Exception:  # noqa: BLE001 - fleet evidence uncertainty closes
            return False
        if present:
            if device not in channels:
                return False
            if ws_id:
                try:
                    from .ownership import compile_workspace_devices

                    ws = host.workspace(ws_id) if host.workspace_exists(ws_id) else None
                    if ws is None or device not in compile_workspace_devices(host, ws, strict=False):
                        return False
                except Exception:  # noqa: BLE001 - workspace admission uncertainty closes
                    return False
            return True
        # Pre-control-plane compatibility: the authenticated host-role device
        # is exactly the old closed scrub authority.
        return True

    return _authorize


def _always_on_host(host) -> str:
    """The id of this host when it never sleeps (the server image says so).

    Such a host takes the schedules of a workspace its owner makes on another
    computer. Without one they stay with the computer the workspace came from.
    """
    if os.environ.get("KLANKER_ALWAYS_ON", "").strip() != "1":
        return ""
    return str(host.host_id() or "")


def _coowner_overlap(host, device_id: str, sender_role: str,
                     owner: str, existing_members: set[str],
                     ws_id: str = "", *, fleet_snapshot=None,
                     _admitted=None) -> bool:
    """True when a non-owner sender may still announce for an existing
    ws because BOTH ends are the same operator's own paired ``host``
    fleet AND the sender is ALREADY a member of ``ws.sync_hosts``.
    Non-member host devices (even paired) can never self-add to an
    unshared workspace via forged ws:announce (klanker w20b).

    With sync-v2 fleet evidence, raw equality with ``execution.owner`` is not
    enough: the owner spelling may be a machine id or a historic alias.  The
    sender must be an eligible workspace-admitted owner channel and the owner
    spelling must resolve inside that same owner plane.  Aliases themselves
    still carry no authority.
    """
    if sender_role != "host":
        return False
    if device_id not in existing_members:
        return False
    fleet_present, _channels, projection = fleet_snapshot or _owner_fleet_snapshot(host)
    if fleet_present:
        try:
            from .ownership import compile_workspace_devices

            ws = host.workspace(ws_id) if ws_id and host.workspace_exists(ws_id) else None
            admitted = _admitted if _admitted is not None else (
                compile_workspace_devices(host, ws, strict=False) if ws is not None else frozenset())
        except Exception:  # noqa: BLE001 - compile uncertainty is denial
            return False
        if device_id not in admitted:
            return False
        # An always-on hub takes over scheduling, not the originating
        # laptop's right to update workspace metadata. Guest membership
        # alone is insufficient: require a positive owner-plane channel.
        if device_id in _channels and owner == str(host.host_id()):
            return True
        return _execution_owner_device(
            host, owner, device_id, ws_id=ws_id,
            fleet_snapshot=(fleet_present, _channels, projection),
            _admitted=admitted)
    try:
        if owner and owner == str(host.host_id() or ""):
            return True
    except Exception:  # noqa: BLE001
        pass
    return _device_role(owner) == "host"


def _origin_host_id(ws) -> str:
    return str(getattr(ws, "origin_host_id", "") or "")


def _payload_with_origin(payload: dict, ws) -> dict:
    origin = _origin_host_id(ws)
    if origin:
        payload["origin_host_id"] = origin
    return payload


# Portable workspace.json metadata carried by ws:announce (klanker#276).
# Deliberately top-level in the wire frame beside label/sync_policy: old
# peers ignore unknown keys, while new peers treat the presence of ANY of
# these keys as a full desired-state metadata object.  Repo checkout paths
# and host-local execution hardening/container knobs are not wire data.
WS_METADATA_FIELDS = (
    "default_host", "repos", "execution", "default_persona", "isolation")
_WS_EXEC_METADATA_KEYS = ("owner", "failover", "lease_sec")
_WS_REPO_KEYS = frozenset({"slug", "url", "checkout_mode"})


def _canonical_execution(raw: Mapping | None) -> dict:
    """Owner-authoritative execution triple with workspace-runtime defaults."""
    raw = raw if isinstance(raw, Mapping) else {}
    failover = str(raw.get("failover") or "none")
    if failover not in ("standby", "none"):
        failover = "none"
    try:
        lease_sec = int(raw.get("lease_sec") or 45)
    except (TypeError, ValueError):
        lease_sec = 45
    if not 15 <= lease_sec <= 3600:
        lease_sec = 45
    return {
        "owner": str(raw.get("owner") or ""),
        "failover": failover,
        "lease_sec": lease_sec,
    }


def _canonical_repos(raw) -> list[dict]:
    """Portable repo rows — copy ONLY slug/url/checkout_mode.

    ``workspace.json`` validation already refuses a ``path`` key.  The wire
    constructor is stricter than a plain dict copy so a host-local checkout
    key can never leak even when a test double or hand-built workspace object
    bypassed that validation.
    """
    rows = []
    for item in raw or ():
        if not isinstance(item, Mapping):
            continue
        slug = str(item.get("slug") or "").strip()
        if not slug:
            continue
        mode = str(item.get("checkout_mode") or "shared")
        if mode not in ("shared", "worktree"):
            mode = "shared"
        rows.append({
            "slug": slug,
            "url": str(item.get("url") or ""),
            "checkout_mode": mode,
        })
    return rows


def _workspace_metadata(ws) -> dict:
    """Canonical portable metadata for one workspace (or empty defaults)."""
    if ws is None:
        execution = _canonical_execution({})
        return {
            "default_host": "",
            "repos": [],
            "execution": execution,
            "default_persona": "default",
            "isolation": "",
        }
    isolation = str(getattr(ws, "isolation", "") or "").strip().lower()
    if isolation not in ("", "local", "container"):
        isolation = ""
    return {
        "default_host": str(getattr(ws, "default_host", "") or "").strip(),
        "repos": _canonical_repos(getattr(ws, "repos", ()) or ()),
        "execution": _canonical_execution(
            getattr(ws, "execution", None) or {}),
        "default_persona": str(
            getattr(ws, "default_persona", "") or "default").strip() or "default",
        "isolation": isolation,
    }


def _metadata_fp(metadata: Mapping) -> str:
    """One canonical fingerprint for the whole tiny metadata blob."""
    canonical = json.dumps(
        metadata, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _metadata_payload_fields(metadata: Mapping) -> dict:
    """Mutable-safe ws:announce keys for one canonical metadata blob."""
    return {
        "default_host": metadata["default_host"],
        "repos": [dict(r) for r in metadata["repos"]],
        "execution": dict(metadata["execution"]),
        "default_persona": metadata["default_persona"],
        "isolation": metadata["isolation"],
    }


def _validate_wire_persona(value) -> str:
    from agents_workspace.workspace import _valid_id

    return _valid_id(str(value or "").strip() or "default")


def _payload_metadata(payload: Mapping) -> dict | None:
    """Validated full metadata object carried by one ws:announce.

    Legacy frames carry none of the fields and return ``None``; partial or
    malformed metadata is rejected loudly instead of being half-applied.
    Unknown execution/repo keys are wire violations because those keys are
    host-local trust state, never portable metadata.
    """
    if not any(k in payload for k in WS_METADATA_FIELDS):
        return None
    missing = [k for k in WS_METADATA_FIELDS if k not in payload]
    if missing:
        raise ValueError(
            "ws announce metadata is partial; missing " + ", ".join(missing))

    from agents_workspace.workspace import (
        _validate_default_host, _validate_execution, _validate_repos)

    default_host = payload.get("default_host")
    if not isinstance(default_host, str):
        raise ValueError("ws metadata default_host must be a string")
    default_host = _validate_default_host(default_host)

    raw_repos = payload.get("repos")
    if isinstance(raw_repos, (str, bytes)) or not isinstance(raw_repos, (list, tuple)):
        raise ValueError("ws metadata repos must be a list")
    repos = []
    for row in raw_repos:
        if not isinstance(row, Mapping):
            raise ValueError("ws metadata repos entries must be objects")
        unknown = set(str(k) for k in row) - _WS_REPO_KEYS
        if unknown:
            raise ValueError(
                "ws metadata repo entries carry host-local/unknown keys: "
                + ", ".join(sorted(unknown)))
        slug = str(row.get("slug") or "").strip()
        if not slug:
            raise ValueError("ws metadata repo slug must be non-empty")
        url = row.get("url")
        if not isinstance(url, str):
            raise ValueError("ws metadata repo url must be a string")
        mode = str(row.get("checkout_mode") or "")
        if mode not in ("shared", "worktree"):
            raise ValueError("ws metadata checkout_mode must be shared|worktree")
        repos.append({"slug": slug, "url": url, "checkout_mode": mode})
    # The workspace schema remains the authority for slug shape and duplicate
    # slugs. Validate BEFORE provisioning so a malformed wire object can never
    # mint a half-adopted workspace directory.
    repos = [dict(r) for r in _validate_repos(repos)]

    raw_execution = payload.get("execution")
    if not isinstance(raw_execution, Mapping):
        raise ValueError("ws metadata execution must be an object")
    unknown_exec = set(str(k) for k in raw_execution) - set(_WS_EXEC_METADATA_KEYS)
    if unknown_exec:
        raise ValueError(
            "ws metadata execution carries host-local/unknown keys: "
            + ", ".join(sorted(unknown_exec)))
    missing_exec = [k for k in _WS_EXEC_METADATA_KEYS if k not in raw_execution]
    if missing_exec:
        raise ValueError(
            "ws metadata execution is partial; missing " + ", ".join(missing_exec))
    owner = raw_execution.get("owner")
    if not isinstance(owner, str):
        raise ValueError("ws metadata execution.owner must be a string")
    failover = raw_execution.get("failover")
    if failover not in ("standby", "none"):
        raise ValueError("ws metadata execution.failover must be standby|none")
    lease = raw_execution.get("lease_sec")
    if isinstance(lease, bool) or not isinstance(lease, int) \
            or not 15 <= lease <= 3600:
        raise ValueError("ws metadata execution.lease_sec must be an int in [15, 3600]")
    owner = owner.strip()
    # Schema validation is especially important for owner: peer-id shape is
    # authority-sensitive, and this check happens before workspace provisioning.
    _validate_execution({
        "owner": owner, "failover": failover, "lease_sec": lease})

    persona = payload.get("default_persona")
    if not isinstance(persona, str):
        raise ValueError("ws metadata default_persona must be a string")
    persona = _validate_wire_persona(persona)
    isolation = payload.get("isolation")
    if not isinstance(isolation, str):
        raise ValueError("ws metadata isolation must be a string")
    isolation = isolation.strip().lower()
    if isolation not in ("", "local", "container"):
        raise ValueError("ws metadata isolation must be local|container")

    return {
        "default_host": default_host,
        "repos": repos,
        "execution": {
            "owner": owner,
            "failover": failover,
            "lease_sec": lease,
        },
        "default_persona": persona,
        "isolation": isolation,
    }


def _host_update_supports_default_persona(host) -> bool:
    """Whether this agents-workspace build validates default_persona itself."""
    try:
        update = host.update_workspace
    except AttributeError:
        return False
    try:
        params = inspect.signature(update).parameters
    except (TypeError, ValueError):
        return False
    return "default_persona" in params


def _write_default_persona(host, ws_id: str, persona: str):
    """Patch the portable workspace.json default persona key.

    Current agents-workspace builds own the validated atomic write through
    ``Host.update_workspace``.  The direct JSON patch below is only the
    compatibility leg for older builds whose updater lacked the keyword.
    """
    ws = host.workspace(ws_id)
    persona = _validate_wire_persona(persona)
    if str(getattr(ws, "default_persona", "") or "default") == persona:
        return ws
    if _host_update_supports_default_persona(host):
        return host.update_workspace(ws_id, default_persona=persona)
    path = Path(getattr(ws, "workspace_file", Path(ws.dir) / "workspace.json"))
    try:
        meta = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"workspace metadata unreadable for {ws_id}") from exc
    if not isinstance(meta, dict):
        raise ValueError(f"workspace metadata malformed for {ws_id}")
    meta["default_persona"] = persona
    from agents_workspace.workspace import _atomic_json_write

    _atomic_json_write(path, meta)
    return host.workspace(ws_id)


def _update_wire_metadata(host, ws_id: str, metadata: Mapping, *,
                          owner: str = "", base_kwargs: dict | None = None):
    """Apply one validated wire-metadata object, preserving host-local keys.

    Host.update_workspace merges execution objects.  The wire triple
    (owner/failover/lease_sec) is therefore overwritten while additional
    execution hardening/container knobs remain host-local survivors.
    """
    kwargs = dict(base_kwargs or {})
    execution = dict(metadata["execution"])
    if owner or not execution.get("owner"):
        execution["owner"] = str(owner or execution.get("owner") or "")
    kwargs.update({
        "default_host": metadata["default_host"],
        "repos": [dict(r) for r in metadata["repos"]],
        "execution": execution,
        "isolation": metadata["isolation"],
    })
    host.update_workspace(ws_id, **kwargs)
    return _write_default_persona(host, ws_id, metadata["default_persona"])


def _create_workspace(host, ws_id: str, label: str, origin: str,
                      *, persona: str = "", isolation: str = ""):
    try:
        kwargs = {"label": label}
        if origin:
            kwargs["origin_host_id"] = origin
        if persona:
            kwargs["persona"] = persona
        if isolation:
            kwargs["isolation"] = isolation
        return host.create(ws_id, **kwargs)
    except TypeError:
        return host.create(ws_id, label=label)


def _stamp_origin(host, ws_id: str, ws, origin: str):
    """Best-effort provenance backfill; an existing stamp is immutable.

    Self-stamp repair: a remotely synced workspace that was wrongly
    stamped with this host's own id on materialization (origin on the
    wire is a different host) is healed to the wire origin — via the
    host updater when it accepts the write, otherwise by an atomic
    workspace.json patch.
    """
    if not origin:
        return ws
    stamped = _origin_host_id(ws)
    if not stamped:
        try:
            return host.update_workspace(ws_id, origin_host_id=origin)
        except (TypeError, ValueError):
            return ws
    try:
        host_id = str(host.host_id() or "")
    except Exception:  # noqa: BLE001 - unresolvable host id never heals
        host_id = ""
    policy = str(getattr(ws, "sync_policy", "local") or "local")
    if not host_id or stamped != host_id or origin == host_id \
            or policy == "local":
        return ws
    try:
        return host.update_workspace(ws_id, origin_host_id=origin)
    except TypeError:
        return ws
    except ValueError:
        pass  # immutable updater — heal the metadata file atomically
    path = getattr(ws, "meta_path", None) or getattr(ws, "workspace_file", None)
    if not path:
        root = getattr(ws, "path", None) or getattr(ws, "dir", None)
        if not root:
            return ws
        path = Path(root) / "workspace.json"
    path = Path(path)
    meta = _read_json(path)
    if not meta or str(meta.get("origin_host_id") or "") != stamped:
        return ws  # file disagrees with the cached object — refuse to guess
    meta["origin_host_id"] = origin
    try:
        try:
            from agents_workspace.workspace import _atomic_json_write

            _atomic_json_write(path, meta)
        except ImportError:
            _write_json_atomic(path, meta)
    except Exception:  # noqa: BLE001 - heal is best-effort, never fatal
        return ws
    try:
        return host.workspace(ws_id)
    except Exception:  # noqa: BLE001 - heal landed on disk either way
        return ws


def _has_files(root: Path) -> bool:
    """Any regular file under root; read failures fail closed as data."""
    try:
        return any(p.is_file() for p in Path(root).rglob("*"))
    except (OSError, ValueError):
        return True


def _memory_has_custom_files(root: Path) -> bool:
    """User memory files — generated projection/index output is not input."""
    try:
        root = Path(root)
        for p in root.rglob("*"):
            if not p.is_file():
                continue
            try:
                first = p.relative_to(root).parts[0]
            except (ValueError, IndexError):
                first = ""
            if first in ("projection", ".index"):
                continue
            return True
    except (OSError, ValueError):
        return True
    return False


def _stock_default_persona(path: Path, persona: str) -> bool:
    """True only for the untouched manifest Host.create mints.

    Since the MAIN-1 userplane wave the stock manifest also carries the
    canonical ``role: specialist`` marker — a seeded stock role is not
    user data, any other role value is.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if not isinstance(data, dict) or str(data.get("id") or persona) != persona:
        return False
    keys = set(data)
    if keys <= {"id", "created_at"}:
        return True
    return keys <= {"id", "created_at", "role"} \
        and str(data.get("role") or "").strip() == "specialist"


def _personas_have_custom_files(ws) -> bool:
    root = Path(getattr(ws, "personas", Path(ws.dir) / "personas"))
    default_rel = Path(str(getattr(ws, "default_persona", "default")
                           or "default")) / "persona.json"
    try:
        for p in root.rglob("*"):
            if not p.is_file():
                continue
            try:
                rel = p.relative_to(root)
            except ValueError:
                rel = p
            if rel == default_rel and _stock_default_persona(
                    p, str(getattr(ws, "default_persona", "default")
                           or "default")):
                continue
            return True
    except (OSError, ValueError):
        return True
    return False


def _store_has_datoms(path: Path) -> bool:
    """True when store.db holds user/store assertions.

    A missing or schema-only database is stock; an unreadable existing db is
    conservatively treated as data rather than silently adoptable.
    """
    path = Path(path)
    if not path.exists():
        return False
    conn = None
    try:
        conn = sqlite3.connect(str(path))
        return conn.execute("SELECT 1 FROM datom LIMIT 1").fetchone() \
            is not None
    except sqlite3.Error:
        return True
    finally:
        if conn is not None:
            conn.close()


def _workspace_has_independent_data(ws) -> bool:
    """Conservative local-data oracle for spoke adoption collisions.

    Stock workspaces contain only workspace.json plus the default persona
    manifest. Traces/sessions, custom memory/personas, or any store datom
    mean the id may represent independent local work and must never be
    silently merged because a hub announce happens to reuse it.
    """
    ws_dir = Path(ws.dir)
    if _has_files(Path(getattr(ws, "traces", ws_dir / "traces"))):
        return True
    if _has_files(ws_dir / "sessions"):
        return True
    if _memory_has_custom_files(
            Path(getattr(ws, "memory", ws_dir / "memory"))):
        return True
    if _personas_have_custom_files(ws):
        return True
    return _store_has_datoms(
        Path(getattr(ws, "store_db", ws_dir / "store.db")))


def _own_hub_device_ids() -> set[str]:
    """Device ids that belong to THIS host: every paired-hub device_id in
    hubs.json plus the local host id. A workspace 'owned' by one of these
    is local data, not a foreign prior share owner."""
    ids = set()
    try:
        from agents_workspace import Host

        host = Host.from_env()
        ids.add(str(host.host_id() or ""))
        hubs_p = Path(host.clients) / "hubs.json"
        rows = (json.loads(hubs_p.read_text(encoding="utf-8"))
                if hubs_p.exists() else {}) or {}
        for row in (rows.get("hubs") or {}).values():
            ids.add(str((row or {}).get("device_id") or ""))
    except Exception:  # noqa: BLE001
        pass
    ids.discard("")
    return ids


def _local_default_owner(host, owner: str) -> bool:
    """Empty/local/self ownership markers are not foreign prior owners."""
    owner = str(owner or "")
    if owner in ("", "local"):
        return True
    try:
        if owner and owner == str(host.host_id() or ""):
            return True
    except Exception:  # noqa: BLE001
        pass
    return bool(owner and owner in _own_hub_device_ids())


def _batch_touches(envelopes, prefixes: tuple[str, ...]) -> bool:
    """True when any datom attribute in the batch starts with one of the
    prefixes — defensive against malformed frames (on_op never raises)."""
    for env in envelopes:
        if not isinstance(env, dict):
            continue
        datoms = env.get("datoms")
        if not isinstance(datoms, list):
            continue
        for d in datoms:
            if not isinstance(d, dict):
                continue
            a = d.get("a")
            if isinstance(a, str) and a.startswith(prefixes):
                return True
    return False


def _batch_entities(envelopes, attr: str) -> set[str]:
    """Entities a batch writes ``attr`` on."""
    return {str(d.get("e") or "")
            for env in envelopes if isinstance(env, dict)
            for d in (env.get("datoms") or [])
            if isinstance(d, dict) and d.get("a") == attr}


def _batch_scrubs(envelopes, entity_prefixes: tuple[str, ...]) -> bool:
    """True when a replicated hard-scrub envelope targets these entities.

    Scrub ops carry no datoms by design (the tombstone is PII-free), so the
    ordinary attr scan cannot see them. Materializers still need the signal
    to drop generated overlays in the same round.
    """
    for env in envelopes:
        if not isinstance(env, dict):
            continue
        if str(env.get("op") or "") != "scrub":
            continue
        note = env.get("note")
        if isinstance(note, str) and note.startswith(entity_prefixes):
            return True
    return False


class WsSync:
    """One workspace's sync state on one peer link."""

    def __init__(
        self,
        ws_id: str,
        ws_dir: str | Path,
        node_id: str,
        peer_id: str,
        send,
        *,
        origin_only: bool = False,
        local_node: str | None = None,
        book: PeerBook | None = None,
        peer_node: str = "",
        forward_events: bool = False,
        scrub_authorizer=None,
        sign_envelope=None,
        verify_envelope=None,
        is_hub: bool = False,
        trusted_signers=None,
    ) -> None:
        self.ws_id = ws_id
        self.peer = peer_id
        self.node_id = node_id
        # Host identity stamped into locally minted ingest actors
        # (proj@/import@/bind@<node>:...); defaults to the link node id.
        self.local_node = local_node or node_id
        # The peer's own host id — its locally minted proj@/import@/bind@
        # origins are suppressed on the return leg (klanker#146).
        self.peer_node = peer_node
        ws_dir = Path(ws_dir)
        ws_dir.mkdir(parents=True, exist_ok=True)
        self.ws_dir = ws_dir
        # The conn is touched from the SSE reader thread (on_op) and the
        # sync tick thread (drain) — share it safely: relaxed thread-check
        # + one lock around every DB touch. Older agents-store lacks the
        # kwarg: fall back loudly (single-threaded use stays correct).
        try:
            self.conn = connect(
                ws_dir / "store.db", check_same_thread=False)
        except TypeError:
            log.warning("agents-store too old for check_same_thread; "
                        "sync threads may crash on shared conn")
            self.conn = connect(ws_dir / "store.db")
        self._db = threading.Lock()
        # Every domain a remote op may carry must exist before ingest —
        # ingest refuses unknown attrs and refused envelopes never return.
        # ensure_domains covers every synced domain incl. artifact rows; loud failure,
        # no silent skip — an unregistered migrate domain would strand
        # persona:*, cfg:* and mem:* ops as refusals on this host.
        from .store_domains import ensure_domains
        from .ws_lifecycle import ensure_ws_lifecycle_domains

        ensure_domains(self.conn)
        ensure_ws_lifecycle_domains(self.conn)
        self.store = Store(self.conn, node_id)
        # One PeerBook per workspace, shared across every worker/link —
        # peer cursors must be single-writer or sibling saves clobber
        # each other's acked state (klanker#146).
        self.book = book or PeerBook(Path(ws_dir) / "sync_peers.json")
        self.seen = BoundedSeen()
        self.event_seen = BoundedSeen()
        self._forward_events = forward_events
        # Scrub authority hook (klanker#325): None = unrestricted (spoke
        # links ingest the hub's already-gated fan-out; local operator
        # scrubbing never crosses this path). Hub member workers get a
        # callable (actor, note) -> bool resolving the SENDER device's
        # registry role live — a scrub physically deletes rows on every
        # peer, so a crafted frame from a guest member must never apply.
        self._scrub_authorizer = scrub_authorizer
        self._event_dir = _event_state_dir(ws_dir)
        self._event_peer = _safe_peer(peer_id)
        # session -> when this device learned that another one took it over.
        # On disk, because the batch that said so never arrives again.
        self._takeovers: dict[str, str] = _read_json(self._takeover_path())
        self._send = send          # fn(kind, payload) -> channel frame
        self._origin_only = origin_only
        self._is_hub = bool(is_hub)
        self._last_push = 0.0
        # DID-D3 frame signing (klanker#331): the default signer auto-signs
        # outgoing ops whenever this host holds a device key (never mints
        # one — keyless unit-test/pre-pairing hosts stay unsigned). Pass
        # sign_envelope=False to opt out explicitly.
        if sign_envelope is False:
            self._sign_envelope = None
        elif sign_envelope is not None:
            self._sign_envelope = sign_envelope
        else:
            from .oplog_auth import make_ws_signer

            self._sign_envelope = make_ws_signer()
        # DID-D3/D4 verification gate: signed frames are checked
        # cryptographically at THIS peer's ingest — never trusted because
        # the hub fanned them out — then gated on revocation, sender/actor
        # consistency, trust, and privileged-op authority. Legacy unkeyed
        # peers pass through the loud grace window; a key-registered peer
        # can never downgrade to unsigned. Pass verify_envelope=False to
        # opt out explicitly.
        if verify_envelope is False:
            self._verify_envelope = None
        elif verify_envelope is not None:
            self._verify_envelope = verify_envelope
        else:
            from .oplog_auth import make_ws_verifier, store_trusted_signers

            if trusted_signers is False:
                eff_trusted = None
            elif trusted_signers is not None:
                eff_trusted = trusted_signers
            elif not is_hub:
                # klanker#339: Spokes automatically pin signers against the
                # hub-published fleet_key:* directory once replicated.
                eff_trusted = lambda conn=self.conn: store_trusted_signers(conn)
            else:
                eff_trusted = None
            self._verify_envelope = make_ws_verifier(
                self.conn, ws_id, peer_device_id=peer_id,
                peer_node=peer_node, is_hub=is_hub,
                trusted_signers=eff_trusted)

    def close(self) -> None:
        with self._db:
            try:
                self.conn.close()
            except Exception:  # noqa: BLE001
                pass

    # -- push side ------------------------------------------------------

    def _deliver_once(self) -> int:
        local = tuple(local_origin_prefixes(self.local_node))
        node_id = str(getattr(self, "node_id", "") or "")
        node_prefixes = tuple(local_origin_prefixes(node_id)) if (node_id and node_id != self.local_node) else ()
        local_with_node = tuple(dict.fromkeys((*local, *node_prefixes, *((node_id,) if node_id else ()))))
        exclude = local_origin_prefixes(self.peer_node) \
            if self.peer_node and self.peer_node != self.local_node \
            else ()

        def _ops(since, origin_only=None, local_origins=None, **_ignored):
            eff_origin_only = self._origin_only if origin_only is None else bool(origin_only)
            eff_local = tuple(local_origins) if local_origins is not None else local_with_node
            try:
                return ops_since(
                    self.conn, since, origin_only=eff_origin_only,
                    local_origins=eff_local)
            except TypeError:
                return ops_since(
                    self.conn, since, origin_only=eff_origin_only)
        sign_kw = {}
        if self._sign_envelope is not None:
            try:
                if "sign_envelope" in inspect.signature(deliver).parameters:
                    sign_kw = {"sign_envelope": self._sign_envelope,
                               "scope": f"ws:{self.ws_id}"}
            except (TypeError, ValueError):  # pragma: no cover - exotic callables
                pass
        # klanker#344: compaction-floor escape hatch — when the drain hits
        # a nonzero floor, a keyed host sends a signed snapshot frame
        # instead of wedging. Default-on when this host holds a device key.
        try:
            params = inspect.signature(deliver).parameters
            if "snapshot_builder" in params and self._snapshot_sender_available():
                sign_kw["snapshot_builder"] = self._snapshot_builder
            if "cold_snapshot_threshold" in params and "snapshot_builder" in sign_kw:
                sign_kw["cold_snapshot_threshold"] = _cold_snapshot_threshold()
        except (TypeError, ValueError):  # pragma: no cover
            pass
        # klanker#250: optional E2E op-log sealing lane.
        try:
            if "seal_op" in inspect.signature(deliver).parameters:
                seal = self._seal_op_fn()
                if seal is not None:
                    sign_kw["seal_op"] = seal
        except (TypeError, ValueError):  # pragma: no cover
            pass

        def _send_batch(batch):
            if str(batch.get("kind") or "") == "ws:snapshot":
                # Snapshot frames must keep their exact wire shape — never
                # merge the ws key into them (strict frame validation).
                self._send("op", {"ws": self.ws_id, "kind": "ws:snapshot",
                                  "snapshot": batch})
            else:
                self._send("op", dict(batch, ws=self.ws_id))

        return deliver(
            _ops,
            self.book, self.peer, self.node_id,
            _send_batch,
            origin_only=self._origin_only,
            local_origins=local_with_node,
            exclude_origin=self.peer,
            exclude_origin_prefixes=exclude,
            ws=self.ws_id,
            **sign_kw,
        )

    # -- snapshot + floor recovery (klanker#344) -------------------------

    def export_snapshot_frame(self, *, origin_host_id: str = "") -> dict:
        """Sign + export this workspace store's live-state snapshot frame.

        Signed with the host device key — the same trust root the fleet
        directory replicates. Raises loud on keyless hosts: an unsigned
        snapshot must never exist because install is fail-closed anyway.
        """
        from agents_sync.snapshot_sync import build_snapshot_frame

        from .oplog_auth import device_secret_bytes

        secret, _did = device_secret_bytes()
        if not secret:
            raise RuntimeError(
                "no device key on this host — cannot sign a snapshot frame")
        with self._db:
            return build_snapshot_frame(
                self.store, secret, plane="workspace", plane_id=self.ws_id,
                origin_host_id=origin_host_id or self.local_node)

    def _snapshot_sender_available(self) -> bool:
        """A signed snapshot can only be minted when this host is keyed."""
        try:
            from .oplog_auth import device_secret_bytes

            secret, _did = device_secret_bytes()
            return bool(secret)
        except Exception:  # noqa: BLE001 - key substrate absent == no sender
            return False

    def _snapshot_builder(self, **_kwargs) -> dict:
        """deliver() floor escape hatch — the db lock is already held."""
        from agents_sync.snapshot_sync import build_snapshot_frame

        from .oplog_auth import device_secret_bytes

        secret, _did = device_secret_bytes()
        if not secret:
            raise RuntimeError(
                "no device key on this host — cannot sign a snapshot frame")
        return build_snapshot_frame(
            self.store, secret, plane="workspace", plane_id=self.ws_id,
            origin_host_id=self.local_node)

    def _snapshot_trusted_signers(self) -> set[str]:
        """Fleet device DIDs trusted to sign workspace snapshots."""
        out: set[str] = set()
        try:
            from .oplog_auth import store_trusted_signers

            out |= set(store_trusted_signers(self.conn) or set())
        except Exception:  # noqa: BLE001 - directory query failure is no trust
            log.warning("ws %s: fleet key directory read failed for "
                        "snapshot trust", self.ws_id, exc_info=True)
        try:
            from agents_relay.devices import all_device_pubkeys

            out |= {str(d) for d in (all_device_pubkeys() or {})
                    if str(d).startswith("did:key:z")}
        except Exception:  # noqa: BLE001
            pass
        try:
            from agents_workspace import Host
            from .ownership import _read_hub_link_rows

            row = _read_hub_link_rows(Host.from_env()).get(str(self.peer or ""))
            if isinstance(row, dict):
                hub_did = str(row.get("hub_did") or "").strip()
                if hub_did.startswith("did:key:z"):
                    out.add(hub_did)
        except Exception:  # noqa: BLE001
            pass
        try:
            from .oplog_auth import device_secret_bytes

            _s, did = device_secret_bytes()
            if did:
                out.add(did)
        except Exception:  # noqa: BLE001
            pass
        return out

    def apply_incoming_snapshot(self, frame: dict, *,
                                trusted_signers=None) -> dict:
        """Fail-closed install of one incoming ws:snapshot frame.

        On ANY verification failure ``apply_snapshot_frame`` raises before
        touching the store or the cursors — this method never swallows
        that exception. On success the materialization hooks re-project
        local surfaces and a ``sync.snapshot_installed`` event fires.
        """
        from agents_sync.snapshot_sync import apply_snapshot_frame

        signers = trusted_signers
        if signers is None:
            signers = self._snapshot_trusted_signers()
        with self._db:
            result = apply_snapshot_frame(
                self.store, frame,
                trusted_signers=signers,
                expected_plane="workspace",
                expected_plane_id=self.ws_id,
                peer_book=self.book, peer_id=self.peer)
        log.warning("ws %s: installed signed snapshot from %s at head %s",
                    self.ws_id, self.peer,
                    frame.get("envelope", {}).get("head_ord"))
        try:
            self._post_snapshot_materialize()
        except Exception:  # noqa: BLE001 - projections re-render on next tick
            log.warning("ws %s: post-snapshot materialization failed",
                        self.ws_id, exc_info=True)
        head_ord = int(frame["envelope"]["head_ord"])
        _emit_local_event(
            "sync.snapshot_installed",
            {"scope": "workspace", "ws": self.ws_id, "peer": self.peer,
             "head_ord": head_ord},
            workspace=self.ws_id)
        # The sender's producer cursor advances only on our ack — tell it
        # the installed baseline so incremental drain resumes after head.
        try:
            self._send("ack", {"ws": self.ws_id, "cursor": head_ord})
        except Exception:  # noqa: BLE001 - ack loss redelivers the snapshot
            pass
        return result

    def _post_snapshot_materialize(self) -> None:
        """Re-project local surfaces after a wholesale state replacement."""
        try:
            from .ufilesync import render_workspace_ufiles

            with self._db:
                render_workspace_ufiles(self.conn, self.ws_dir)
        except Exception:  # noqa: BLE001 - ufile projection is best-effort
            log.debug("ws %s: ufile render after snapshot failed",
                      self.ws_id, exc_info=True)
        for kind in ("session.changed", "persona.changed", "inbox.changed",
                     "ufile.changed", "notif.changed", "store.changed"):
            _emit_local_event(kind, {"source": "sync", "snapshot": True},
                              workspace=self.ws_id)

    # -- E2E op-log encryption (klanker#250) ------------------------------

    def _seal_op_fn(self):
        """seal_op callable for deliver() when this plane is E2E-enabled."""
        try:
            from .e2e_plane import plane_e2e_enabled, seal_frame

            if not plane_e2e_enabled("workspace", self.ws_id):
                return None
        except Exception:  # noqa: BLE001 - state unreadable == not enabled
            return None

        def seal(frame):
            from .oplog_auth import device_secret_bytes

            _secret, did = device_secret_bytes()
            if not did:
                raise RuntimeError(
                    "e2e workspace plane requires a device key for sealing")
            return seal_frame(frame, "workspace", self.ws_id, did)

        return seal

    def _unseal_op_fn(self):
        """unseal_op callable for receive() — None when keys are absent."""

        def unseal(frame):
            from .e2e_plane import unseal_frame

            return unseal_frame(frame, "workspace", self.ws_id)

        return unseal

    def drain(self) -> int:
        """Deliver unacked local tail to the peer. Returns batch cursor.

        The peer's own locally-minted actors (``proj@<peer>:``/
        ``bind@<peer>:``/``import@<peer>:``) go to
        ``exclude_origin_prefixes`` — never ``local_origins``: listing
        them as local would echo the peer's projections straight back
        (and on a hub drain, where ``origin_only`` is off, ``local``
        was a no-op that let foreign origins through anyway).
        """
        with self._db:
            try:
                return self._deliver_once()
            except ResyncRequired as exc:
                # Honest v1 bounded-full-history contract (klanker#326):
                # a NONZERO compaction floor can never be bridged by
                # resetting the peer cursor to 0 — the missing segment is
                # simply gone from the log and the reset re-raises forever.
                # Halt loudly instead of looping a structurally broken
                # resync; closing the gap requires the future snapshot
                # protocol. floor == 0 means a corrupt/inconsistent cursor
                # with the full history still present — the cursor-reset
                # fallback is sound there.
                floor = getattr(exc, "floor", None)
                if floor is None:
                    floor = floor_tx(self.conn)
                cursor = getattr(exc, "cursor", None)
                if cursor is None:
                    cursor = self.book.acked(self.peer)
                if int(floor or 0) > 0:
                    log.error(
                        "ws %s: sync HALTED for peer %s — cursor %d is "
                        "behind nonzero compaction floor %d "
                        "(snapshot_required, v1 bounded-full-history "
                        "contract)", self.ws_id, self.peer,
                        int(cursor or 0), int(floor))
                    _emit_local_event(
                        "sync.floor_blocked",
                        {"scope": "workspace", "ws": self.ws_id,
                         "peer": self.peer, "cursor": int(cursor or 0),
                         "floor": int(floor), "reason": "snapshot_required"},
                        workspace=self.ws_id)
                    return -1
                log.warning("ws %s: %s cursor inconsistent (floor 0) — "
                            "resyncing", self.ws_id, self.peer)
                self.book.resync(self.peer)
                try:
                    self._send("resync", {"ws": self.ws_id})
                except Exception:  # noqa: BLE001
                    pass
                try:
                    return self._deliver_once()
                except ResyncRequired:
                    log.warning("ws %s: %s still behind floor after "
                                "resync", self.ws_id, self.peer)
                    return -1

    def on_ack(self, payload: dict) -> None:
        if str((payload or {}).get("kind") or "") == "event":
            self._commit_event_ack(int(payload.get("cursor") or 0))
            return
        self.book.ack(self.peer, int(payload.get("cursor") or 0))
        try:
            rt = _runtime()
            if rt is not None:
                rt.notify(self.ws_id)
                rt._observe_worker(self)
        except Exception:  # noqa: BLE001 - ack bookkeeping is already durable
            pass

    # -- typed first-party trace events ---------------------------------

    def _event_state_path(self) -> Path:
        return self._event_dir / f"{self._event_peer}.state.json"

    def _legacy_event_state_path(self) -> Path:
        return self._event_dir / "state.json"

    def _forward_log_path(self) -> Path:
        return self._event_dir / FORWARD_LOG_NAME

    def _event_pending_path(self) -> Path:
        return self._event_dir / f"{self._event_peer}.pending.json"

    def _legacy_event_pending_path(self) -> Path:
        return self._event_dir / "pending.json"

    def _migrate_legacy_event_pending(self) -> None:
        path = self._event_pending_path()
        legacy = self._legacy_event_pending_path()
        if path.exists() or not legacy.is_file():
            return
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            legacy.replace(path)
        except OSError:
            pass

    def _event_quarantine_path(self) -> Path:
        return self._event_dir / f"{self._event_peer}.quarantine.jsonl"

    @staticmethod
    def _normalise_event_state(data: dict) -> dict:
        raw_files = data.get("files")
        files = {}
        if isinstance(raw_files, dict):
            for name, value in raw_files.items():
                try:
                    files[str(name)] = max(0, int(value or 0))
                except (TypeError, ValueError):
                    continue
        return {
            "next_seq": max(1, int(data.get("next_seq") or 1)),
            "files": files,
        }

    def _load_event_state(self) -> dict:
        path = self._event_state_path()
        data = _read_json(path)
        if not data:
            legacy_path = self._legacy_event_state_path()
            legacy = _read_json(legacy_path)
            if legacy:
                data = self._normalise_event_state(legacy)
                _write_json_atomic(path, data)
                try:
                    legacy_path.unlink()
                except OSError:
                    pass
        return self._normalise_event_state(data)

    def _commit_event_ack(self, cursor: int) -> None:
        if cursor <= 0:
            return
        pending_path = self._event_pending_path()
        state_path = self._event_state_path()
        with _EVENT_STATE_LOCK:
            self._migrate_legacy_event_pending()
            pending = _read_json(pending_path)
            state = self._load_event_state()
            if not pending or int(pending.get("seq") or 0) != cursor:
                return
            files = pending.get("files")
            if isinstance(files, dict):
                committed_files = {}
                for name, value in files.items():
                    try:
                        committed_files[str(name)] = max(0, int(value or 0))
                    except (TypeError, ValueError):
                        continue
                state["files"] = committed_files
            state["next_seq"] = max(state["next_seq"], cursor + 1)
            _write_json_atomic(state_path, state)
            try:
                pending_path.unlink()
            except OSError:
                pass

    def _takeover_path(self) -> Path:
        return self._event_dir / f"{self._event_peer}.takeovers.json"

    def _save_takeovers(self) -> None:
        if self._takeovers:
            _write_json_atomic(self._takeover_path(), self._takeovers)
        else:
            self._takeover_path().unlink(missing_ok=True)

    def settle_takeovers(self) -> None:
        """Give this device's own part of a taken-over chat its own chat.

        Runs from the tick, never from the receive path, and waits for a turn
        that is still running here.
        """
        if not self._takeovers:
            return
        from .fork import announce_branch, branch_diverged
        from .remote_dispatch import (_active_lease, _own_device_ids,
                                      _owner_applies, _ws_obj)

        ws = _ws_obj(self.ws_id)
        if not _owner_applies(ws):
            self._takeovers.clear()
            self._save_takeovers()
            return
        for session_id in list(self._takeovers):
            holder = str(_active_lease(self.ws_id, session_id)
                         .get("holder") or "")
            if holder and holder in _own_device_ids():
                continue
            with self._db:
                sid, title = branch_diverged(
                    self.conn, ws, session_id, node=self.local_node)
            self._takeovers.pop(session_id, None)
            self._save_takeovers()
            if sid:
                log.info("ws %s: %s continued on two devices, branched %s",
                         self.ws_id, session_id, sid)
                announce_branch(ws, sid, title)

    @staticmethod
    def _covered_by_op_log(event: dict) -> bool:
        """A plain chat message already travels as signed ``msg:*`` rows.

        Room rows stay: they carry sender details the rows do not. So do rows
        that point at a spilled body, because a peer fetches the rest of a
        long message through the digest in its trace row.
        """
        if event["type"] != "message" or event.get("sync_scope") != "workspace":
            return False
        metadata = event.get("metadata")
        if not isinstance(metadata, dict) or metadata.get("truncated"):
            return False
        return 'digest="' not in str(metadata.get("content") or "")

    @staticmethod
    def _syncable_wire_event(event, syncable_event) -> dict | None:
        if not isinstance(event, dict):
            return None
        if event.get("transport") == "replicated":
            return None
        for field in ("ts", "session", "type"):
            if not isinstance(event.get(field), str) or not event[field].strip():
                return None
        if WsSync._covered_by_op_log(event):
            return None
        return syncable_event(event)

    def _scan_event_file(
        self,
        path: Path,
        offset: int,
        rows: list[dict],
        batch_bytes: int,
        *,
        forward: bool,
        syncable_event,
    ) -> tuple[int, int, bool]:
        new_offset = offset
        capped = False
        try:
            fh = path.open("rb")
        except OSError:
            return new_offset, batch_bytes, False
        with fh:
            fh.seek(offset)
            while True:
                line = fh.readline()
                if not line or not line.endswith(b"\n"):
                    break
                next_offset = new_offset + len(line)
                try:
                    obj = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    new_offset = next_offset
                    continue
                event = obj
                if forward:
                    if not isinstance(obj, dict):
                        new_offset = next_offset
                        continue
                    if str(obj.get("source") or "") == self.peer:
                        new_offset = next_offset
                        continue
                    event = obj.get("row")
                safe = self._syncable_wire_event(event, syncable_event)
                if safe is None:
                    new_offset = next_offset
                    continue
                try:
                    encoded = json.dumps(
                        safe, ensure_ascii=False,
                        separators=(",", ":")).encode("utf-8")
                except (TypeError, ValueError):
                    new_offset = next_offset
                    continue
                row_bytes = len(encoded)
                if row_bytes > EVENT_BATCH_MAX_BYTES:
                    log.warning(
                        "ws %s: skipping oversized trace event (%d bytes)",
                        self.ws_id, row_bytes)
                    new_offset = next_offset
                    continue
                if (len(rows) >= EVENT_BATCH_MAX_ROWS
                        or batch_bytes + row_bytes > EVENT_BATCH_MAX_BYTES):
                    capped = True
                    break
                rows.append(safe)
                batch_bytes += row_bytes
                new_offset = next_offset
                if (len(rows) >= EVENT_BATCH_MAX_ROWS
                        or batch_bytes >= EVENT_BATCH_MAX_BYTES):
                    capped = True
                    break
        return new_offset, batch_bytes, capped

    def _scan_syncable_events(self, state: dict) -> tuple[list[dict], dict]:
        from agents_traces.replication import syncable_event

        rows: list[dict] = []
        offsets: dict[str, int] = {}
        batch_bytes = 0
        traces = Path(self.ws_dir) / "traces"
        sources = [
            (path, path.name, False)
            for path in (sorted(traces.glob("*.jsonl"))
                         if traces.is_dir() else [])
        ]
        forward_path = self._forward_log_path()
        if forward_path.is_file():
            sources.append((forward_path, FORWARD_LOG_KEY, True))
        committed = state.get("files") or {}
        source_keys = {key for _path, key, _forward in sources}
        for name, value in (committed.items() if isinstance(committed, dict) else []):
            if name not in source_keys:
                continue
            try:
                offsets[str(name)] = max(0, int(value or 0))
            except (TypeError, ValueError):
                continue
        for path, key, forward in sources:
            offset = offsets.get(key, 0)
            try:
                size = path.stat().st_size
            except OSError:
                continue
            if size < offset:
                offset = 0
            if size == offset:
                offsets[key] = offset
                continue
            new_offset, batch_bytes, capped = self._scan_event_file(
                path, offset, rows, batch_bytes,
                forward=forward, syncable_event=syncable_event)
            offsets[key] = new_offset
            if capped:
                break
        return rows, offsets

    def drain_events(self) -> int:
        """Send one ack-gated bounded batch of syncable trace events."""
        pending_path = self._event_pending_path()
        with _EVENT_STATE_LOCK:
            self._migrate_legacy_event_pending()
            pending = _read_json(pending_path)
            if not pending:
                state = self._load_event_state()
                rows, offsets = self._scan_syncable_events(state)
                if not rows:
                    if offsets != state.get("files"):
                        state["files"] = offsets
                        _write_json_atomic(self._event_state_path(), state)
                    return 0
                seq = state["next_seq"]
                # hlc must be canonical spec form or empty — the raw ISO
                # event ts is not a valid HLC and strict v2 validation
                # refuses it (klanker#324 adoption). Convert the latest
                # event clock to epoch-ms HLC shape, preserving the
                # original ordering intent.
                from agents_wire.hlc import format_hlc, normalize_node_id

                from .msgsync import _ms

                ev_ms = _ms(str(rows[-1].get("ts") or ""))
                env = pack_events(
                    rows,
                    self.node_id,
                    seq=seq,
                    hlc=format_hlc(ev_ms, 0, normalize_node_id(self.node_id)) if ev_ms else "",
                )
                pending = {
                    "seq": seq,
                    "files": offsets,
                    "envelopes": [env],
                }
                _write_json_atomic(pending_path, pending)
        envelopes = pending.get("envelopes")
        if not isinstance(envelopes, list) or not envelopes:
            return 0
        self._send("op", {
            "v": 2,
            "ws": self.ws_id,
            "op": "events",
            "batch_cursor": int(pending.get("seq") or 0),
            "envelopes": envelopes,
        })
        return int(pending.get("seq") or 0)

    @staticmethod
    def _valid_inbound_event_row(raw) -> bool:
        if not isinstance(raw, dict):
            return False
        session = raw.get("session")
        event_type = raw.get("type")
        ts = raw.get("ts")
        metadata = raw.get("metadata")
        key = str(raw.get("event_id") or raw.get("natural_key") or "")
        return bool(
            isinstance(session, str) and session.strip()
            and isinstance(event_type, str) and event_type.strip()
            and isinstance(ts, str) and ts.strip()
            and raw.get("sync_scope") in ("workspace", "room")
            and raw.get("origin_class") == "first_party"
            and (metadata is None or isinstance(metadata, dict))
            and key.strip())

    def _partition_event_envelopes(self, envelopes) -> tuple[list[dict], list[dict]]:
        clean: list[dict] = []
        bad: list[dict] = []
        for env in envelopes or []:
            events = env.get("events") if isinstance(env, dict) else None
            if (not isinstance(env, dict) or env.get("v") != 2
                    or not isinstance(env.get("actor"), str)
                    or not env.get("actor")
                    or not isinstance(env.get("seq"), int)
                    or isinstance(env.get("seq"), bool)
                    or not isinstance(env.get("hlc"), str)
                    or env.get("op", "events") != "events"
                    or not isinstance(events, list)):
                bad.append({"error": "malformed event envelope", "envelope": env})
                continue
            valid = []
            for raw in events:
                if self._valid_inbound_event_row(raw):
                    valid.append(raw)
                else:
                    bad.append({"error": "malformed event row", "row": raw})
            if valid or not events:
                env_clean = dict(env)
                env_clean["events"] = valid
                clean.append(env_clean)
        return clean, bad

    def _quarantine_event_rows(self, rows: list[dict]) -> None:
        if not rows:
            return
        path = self._event_quarantine_path()
        try:
            with _EVENT_STATE_LOCK:
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("a", encoding="utf-8") as fh:
                    for row in rows:
                        fh.write(json.dumps(
                            {"ts": time.time(), **row},
                            ensure_ascii=False, default=str,
                            separators=(",", ":")) + "\n")
        except OSError as exc:
            log.warning(
                "ws %s: trace-event quarantine write failed: %s",
                self.ws_id, exc)

    def _append_replicated_rows(self, rows: list[dict]):
        from agents_traces.replication import append_replicated_event
        from agents_traces.store import TraceStore

        store = TraceStore(Path(self.ws_dir) / "traces")
        batch = getattr(store, "append_replicated_events", None)
        if callable(batch):
            return list(batch(rows) or [])
        appended = []
        for row in rows:
            event = append_replicated_event(row, store)
            if event is not None:
                appended.append(event)
        return appended

    def _append_forwarded_events(self, rows: list[dict]) -> None:
        if not self._forward_events or not rows:
            return
        path = self._forward_log_path()
        try:
            with _EVENT_STATE_LOCK:
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("a", encoding="utf-8") as fh:
                    for row in rows:
                        wire = dict(row)
                        wire.pop("transport", None)
                        fh.write(json.dumps(
                            {"source": self.peer, "row": wire},
                            ensure_ascii=False,
                            separators=(",", ":")) + "\n")
        except OSError as exc:
            log.warning(
                "ws %s: trace-event forward journal write failed: %s",
                self.ws_id, exc)

    def on_events(self, payload: dict) -> None:
        envelopes = payload.get("envelopes") or []
        clean, bad = self._partition_event_envelopes(envelopes)
        if bad:
            self._quarantine_event_rows(bad)
            log.warning(
                "ws %s: quarantined %d malformed trace-event rows from %s",
                self.ws_id, len(bad), self.peer)
        rows: list[dict] = []

        def _collect(row: dict) -> bool:
            rows.append(row)
            return True

        stats = receive_events(clean, _collect, None)
        if stats.get("refused"):
            log.warning(
                "ws %s: trace-event batch from %s refused=%d",
                self.ws_id, self.peer, stats["refused"])
        try:
            appended = self._append_replicated_rows(rows)
        except Exception as exc:  # noqa: BLE001 - retry the batch next delivery
            log.warning(
                "ws %s: replicated trace-event append from %s failed: %s",
                self.ws_id, self.peer, exc)
            return
        self._append_forwarded_events(rows)
        if rows:
            log.info(
                "ws %s: +%d replicated trace events from %s (%d new)",
                self.ws_id, len(rows), self.peer, len(appended))
        if appended:
            _emit_local_event("session.changed", {"source": "sync"},
                              workspace=self.ws_id)
        bc = payload.get("batch_cursor")
        if bc is not None:
            self._send("ack", {
                "ws": self.ws_id,
                "kind": "event",
                "cursor": bc,
            })

    def _ingest_event(self, row: dict) -> bool:
        self._append_replicated_rows([row])
        return True

    # -- receive side ---------------------------------------------------

    def on_op(self, payload: dict) -> None:
        if _is_run_control_payload(payload):
            if str((payload or {}).get("ws") or "") == self.ws_id:
                _emit_run_control(payload)
            return
        if int((payload or {}).get("v") or 0) == 2 and \
                str((payload or {}).get("op") or "") == "events":
            self.on_events(payload)
            return
        # klanker#344: snapshot frames ride the op channel — route them
        # through the fail-closed install path, never the op ingest.
        if str((payload or {}).get("kind") or "") == "ws:snapshot":
            frame = (payload or {}).get("snapshot")
            try:
                self.apply_incoming_snapshot(frame)
            except Exception as exc:  # noqa: BLE001 - fail closed loud, store untouched
                log.warning("ws %s: REFUSED snapshot frame from %s: %s",
                            self.ws_id, self.peer, exc)
            return
        with self._db:
            verify_kw = {}
            if self._verify_envelope is not None:
                try:
                    import inspect

                    if "verify_envelope" in inspect.signature(receive).parameters:
                        verify_kw = {"verify_envelope": self._verify_envelope,
                                     "scope": f"ws:{self.ws_id}"}
                except (TypeError, ValueError):  # pragma: no cover
                    pass
            # klanker#250: unseal E2E frames before verification; when the
            # plane requires E2E, plaintext frames refuse loudly.
            try:
                if "unseal_op" in inspect.signature(receive).parameters:
                    verify_kw["unseal_op"] = self._unseal_op_fn()
                    from .e2e_plane import plane_require_e2e

                    if plane_require_e2e("workspace", self.ws_id):
                        verify_kw["require_e2e"] = True
            except (TypeError, ValueError):  # pragma: no cover
                pass
            stats = receive(
                payload.get("envelopes") or [], self._ingest, self.seen,
                **verify_kw)
        if stats["applied"]:
            log.info("ws %s: +%d datoms from %s",
                     self.ws_id, stats["applied"], self.peer)
            # Live UI reactivity (klanker#184): newly arrived messages /
            # sessions must surface on connected browsers without waiting
            # for a manual reload. The sync echo is source-tagged so the
            # runtime's own tick wake ignores it (no echo loop).
            if _batch_touches(payload.get("envelopes") or [],
                              ("msg:", "session:")):
                _emit_local_event("session.changed", {"source": "sync"},
                                  workspace=self.ws_id)
            bound = _batch_entities(
                payload.get("envelopes") or [], "session:host")
            if bound:
                learned = datetime.now(timezone.utc).isoformat()
                self._takeovers.update(
                    {entity.split(":", 1)[-1]: learned for entity in bound})
                self._save_takeovers()
            if _batch_touches(payload.get("envelopes") or [],
                              ("persona:",)):
                _emit_local_event("persona.changed", {"source": "sync"},
                                  workspace=self.ws_id)
            if _batch_touches(payload.get("envelopes") or [],
                              ("inbox:",)):
                _emit_local_event("inbox.changed", {"source": "sync"},
                                  workspace=self.ws_id)
            if _batch_touches(payload.get("envelopes") or [],
                              ("a2a_msg:",)):
                _emit_local_event("a2a.changed", {"source": "sync"},
                                  workspace=self.ws_id)
            if _batch_touches(payload.get("envelopes") or [],
                              ("sched_run:",)):
                # klanker#317: a replicated one-shot result landed — UIs
                # refresh the schedule surface without waiting for local
                # execution (which only ever happens on the owner host).
                _emit_local_event("schedule.fired", {"source": "sync"},
                                  workspace=self.ws_id)
            if _batch_touches(payload.get("envelopes") or [], ("ufile:",)) \
                    or _batch_scrubs(payload.get("envelopes") or [], ("ufile:",)):
                try:
                    from .ufilesync import render_workspace_ufiles

                    with self._db:
                        render_workspace_ufiles(self.conn, self.ws_dir)
                except Exception:  # noqa: BLE001 - next tick re-renders
                    log.debug("ws %s: ufile projection render failed",
                              self.ws_id, exc_info=True)
                _emit_local_event("ufile.changed", {"source": "sync"},
                                  workspace=self.ws_id)
            if _batch_touches(payload.get("envelopes") or [], ("notif:",)):
                try:
                    from .notifsync import materialize_from_envelopes

                    materialize_from_envelopes(
                        self.ws_id, self.conn, payload.get("envelopes") or [])
                except Exception:
                    log.debug("ws %s: notif sync materialize failed",
                              self.ws_id, exc_info=True)
                _emit_local_event("notif.changed", {"source": "sync"},
                                  workspace=self.ws_id)
            # notif_pref:* is user-plane state. Workspace replication must
            # never materialize or forward it; usersync owns that hook.
            if _batch_touches(payload.get("envelopes") or [], ("state:",)):
                # Remote synced-store chrome rows: re-read the touched
                # entities as committed and fan them onto the local relay
                # bus so the kernel folds them into the ui-state topic —
                # same incremental == recompute slice as a local write.
                try:
                    entries = self._synced_state_entries(
                        payload.get("envelopes") or [])
                except Exception:
                    log.debug("ws %s: uistate entry projection failed",
                              self.ws_id, exc_info=True)
                    entries = []
                if entries:
                    _emit_local_event(
                        "uistate.changed",
                        {"source": "sync", "entries": entries},
                        workspace=self.ws_id)
            _emit_local_event(
                "store.changed",
                {"source": "sync", "applied": stats["applied"]},
                workspace=self.ws_id)
        if stats.get("refused") or stats.get("errors"):
            log.warning("ws %s: op batch from %s refused=%d errors=%d",
                        self.ws_id, self.peer,
                        stats.get("refused") or 0, stats.get("errors") or 0)
        bc = payload.get("batch_cursor")
        if bc is not None and not (
                stats.get("refused") or stats.get("errors")):
            # never ack what we did not fully apply — the peer keeps its
            # cursor and re-delivers, so a fixable refusal is retried
            # instead of silently holed (klanker#155).
            self._send("ack", {"ws": self.ws_id, "cursor": bc})
        if stats["applied"] and _batch_touches(
                payload.get("envelopes") or [], ("ws_meta:",)):
            # Physical archive/restore follows the synced truth, but only
            # after this frame has been ingested and acked. The timer lets
            # the channel writer flush first; worker retirement inside the
            # transition closes this very worker, so synchronous application
            # would deadlock/self-close while the frame is still being
            # processed (klanker#268).
            try:
                rt = _runtime()
                if rt is not None:
                    rt.schedule_workspace_lifecycle_apply(self.ws_id)
            except Exception:  # noqa: BLE001 - next redelivery retries
                log.warning("ws %s: lifecycle apply scheduling failed",
                            self.ws_id, exc_info=True)

    def _ingest(self, actor, seq, hlc, datoms, *, op="assert", note=None,
                  origin_signer=None, origin_sig=None):
        allow_scrub = True
        if op == "scrub" and self._scrub_authorizer is not None:
            try:
                allow_scrub = bool(self._scrub_authorizer(actor, note))
            except Exception as exc:  # noqa: BLE001 - fail closed
                log.warning(
                    "ws %s: scrub authorizer failed closed for %s: %s",
                    self.ws_id, actor, exc)
                allow_scrub = False
            if not allow_scrub:
                # Loud + audited: agents-store writes a 'scrub_capability'
                # refusal row and purges nothing (klanker#325).
                log.warning(
                    "ws %s: REFUSING scrub op from unauthorized origin %s "
                    "via peer %s (target %r) — no rows purged",
                    self.ws_id, actor, self.peer, note)
        try:
            return ingest(
                self.conn, actor, seq, hlc, datoms, op=op, note=note,
                clock=self.store._clock, local_node_id=self.node_id,
                allow_scrub=allow_scrub, scrub_keys=_fleet_scrub_keys(),
                origin_signer=origin_signer, origin_sig=origin_sig)
        except TypeError:
            if op == "scrub" and str(note or "").strip().startswith("attr-hmac:"):
                # old agents-store without the keyed-scrub lane: NEVER
                # fall back to an unkeyed ingest for a keyed scrub note —
                # it would misparse the fingerprint target and silently
                # skip the tombstone (klanker#316 fail-closed).
                log.warning(
                    "agents-store too old for keyed scrub tombstones; "
                    "refusing attr-hmac op")
                from agents_store.ingest import IngestResult

                return IngestResult(tx=0, applied=0, dupes=0, refused=1)
            if allow_scrub or op != "scrub":
                # mid-version agents-store with the capability gate but no
                # keyed-scrub lane: keep the gate intact, drop only the
                # scrub_keys kwarg.
                try:
                    return ingest(
                        self.conn, actor, seq, hlc, datoms, op=op, note=note,
                        clock=self.store._clock, local_node_id=self.node_id,
                        allow_scrub=allow_scrub)
                except TypeError:
                    # older agents-store without the capability kwarg:
                    # behavior is identical whenever the scrub is not
                    # being refused
                    return ingest(
                        self.conn, actor, seq, hlc, datoms, op=op, note=note,
                        clock=self.store._clock, local_node_id=self.node_id)
            # old store AND an unauthorized scrub: never apply it — drop
            # the envelope loudly instead of falling back to an ungated
            # ingest (klanker#325).
            log.warning(
                "ws %s: agents-store too old for scrub capability gate; "
                "dropping scrub op from %s unapplied",
                self.ws_id, actor)
            from agents_store.ingest import IngestResult

            return IngestResult(tx=0, applied=0, dupes=0, refused=1)

    def _synced_state_entries(self, envelopes: list) -> list[dict]:
        """Committed rows for every ``state:<scope>/<key>`` entity a batch
        touched — the payload ``uistate.changed`` carries to the kernel."""
        from .kernel.state import synced_entity_row

        entities = {
            str(d.get("e"))
            for env in envelopes
            for d in (env.get("datoms") or [])
            if isinstance(d, dict)
            and isinstance(d.get("a"), str)
            and str(d.get("a")).startswith("state:")
            and isinstance(d.get("e"), str)
        }
        entries = []
        with self._db:
            for entity in sorted(entities):
                row = synced_entity_row(self.conn, entity)
                if row is not None:
                    entries.append(row)
        return entries


def workspace_deleted_tombstone(host, ws_id: str) -> dict:
    """Local proof that ``ws_id`` was user-deleted (empty dict when absent).

    The user catalog is the primary subtraction plane. Workspace-store
    ``ws_meta`` rows are checked too so a peer that has not converged the user
    plane yet still refuses stale desired-state announces while the lifecycle
    datom is locally available.
    """
    ws_id = str(ws_id or "").strip()
    if not ws_id:
        return {}
    try:
        from .ownership import owner_uid, read_user_workspaces

        uid = owner_uid(host, create=False)
        if uid:
            for row in read_user_workspaces(host, uid):
                if str(row.get("workspace_id") or "") == ws_id and \
                        str(row.get("status") or "") == "deleted":
                    return {"source": "user_catalog", "row": dict(row)}
    except Exception:  # noqa: BLE001 - catalog uncertainty falls through to ws truth
        pass
    try:
        from .ws_lifecycle import read_workspace_lifecycle_file

        candidates = []
        try:
            if host.workspace_exists(ws_id):
                candidates.append(Path(host.workspace(ws_id).dir))
        except Exception:  # noqa: BLE001
            pass
        try:
            for row in host.list_archived_workspaces():
                if str(row.get("id") or "") == ws_id:
                    candidates.append(Path(str(row.get("dir") or "")))
        except Exception:  # noqa: BLE001
            pass
        for path in candidates:
            state, ord_key = read_workspace_lifecycle_file(path, ws_id)
            deleted = str(state.get("lifecycle_state") or "").lower() == "deleted" or \
                str(state.get("deleted") or "").lower() == "true"
            if deleted:
                return {"source": "ws_meta", "dir": path, "state": state, "ord": ord_key}
    except Exception:  # noqa: BLE001
        pass
    return {}


class SyncRuntime:
    """Serve-lifetime registry of WsSync workers for both roles."""

    def __init__(self) -> None:
        # RLock: worker spawn paths hold the lock while calling
        # _book_for/_ws_member, which re-enter it (klanker#146).
        self._lock = threading.RLock()
        self._attach_lock = threading.Lock()  # one live client per hub
        self._stop = threading.Event()
        self._dirty = threading.Event()  # notify() wakes the tick early
        self._client_workers: dict[str, list[WsSync]] = {}   # hub_id -> [WsSync]
        # hub role: ws:announce delivery is fire-once per (device, ws)
        # fingerprinted on (member-set, label) — a rename must re-fire
        # or peers keep the frozen old label forever (klanker#186).
        # Frames to offline devices drop silently, so the announce
        # re-fires on the device's next upstream contact — membership
        # survives disconnects (klanker#145).
        self._announce_sent: dict[tuple[str, str], tuple] = {}
        self._hub_workers: dict[tuple[str, str], WsSync] = {}  # (ws, dev) -> WsSync
        self._ws_lookup: dict[str, dict] = {}                # hub-side ws dirs
        self._books: dict[str, PeerBook] = {}                # ws_dir -> PeerBook
        self._hub = None
        self._hub_node = ""
        self._local_node: str | None = None
        self._thread: threading.Thread | None = None
        self._ev_thread: threading.Thread | None = None
        self._ev_sub = None
        self._clients: dict[str, object] = {}            # hub_id -> client
        self._dead_hubs: set[str] = set()                # revoked links — never re-attach
        self._last_errors: dict[str, str] = {}           # hub_id -> last wire error
        self._share_state: dict[tuple, tuple] = {}
        # Serve-boot-only quarantine for workspaces whose user-split
        # migration is partial/failed. This is deliberately in-memory:
        # exclusion must never rewrite workspace policy or emit revokes.
        self._excluded_workspaces: set[str] = set()
        # durable share bookkeeping (klanker#155):
        # _policy_seq    ws -> last minted announce/revoke seq (monotonic
        #                per sender — wall clock can step backwards)
        # _policy_seen   (sender, ws) -> last applied inbound seq; a
        #                replayed/stale announce must never wipe members
        # _pending_revokes (device, ws) whose ws:revoke dropped while the
        #                device was offline — delivered on next contact
        self._policy_seq: dict[str, int] = {}
        self._policy_seen: dict[tuple[str, str], int] = {}
        self._pending_revokes: set[tuple[str, str]] = set()
        self._lifecycle_timers: dict[str, threading.Timer] = {}
        self._lifecycle_attempts: dict[str, int] = {}
        # Spoke-side adoption bookkeeping (klanker#186): revoked prior
        # syncs and refused collision announces are durable so an explicit
        # owner opt-in never depends on a second hub announce.
        self._revoked_shares: dict[tuple[str, str], dict] = {}
        self._collisions: dict[tuple[str, str], dict] = {}
        self._state_lock = threading.RLock()
        self._worker_states: dict[tuple[str, int], dict] = {}
        self._workspace_states: dict[str, dict] = {}
        self._state_last_emit = 0.0
        self._state_emit_timer: threading.Timer | None = None
        self._load_share_state()

    def local_node(self) -> str:
        if self._local_node is None:
            from .msgsync import local_node_id

            self._local_node = self._hub_node or local_node_id()
        return self._local_node

    # -- shared peer books + durable share state -------------------------

    def _book_for(self, ws_dir) -> PeerBook:
        """One PeerBook per workspace store, shared by every worker
        touching it — sibling books overwrite each other's cursors."""
        key = str(Path(ws_dir).resolve())
        with self._lock:
            book = self._books.get(key)
            if book is None:
                book = PeerBook(Path(ws_dir) / "sync_peers.json")
                self._books[key] = book
            return book

    def _state_path(self) -> Path | None:
        return _share_state_path()

    def _load_share_state(self) -> None:
        p = self._state_path()
        if p is None:
            return
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        for row in data.get("announce_sent") or []:
            try:
                dev, ws = row["key"]
                self._announce_sent[(dev, ws)] = (
                    frozenset(row.get("hosts") or ()),
                    str(row.get("label") or ""),
                    str(row.get("policy") or ""),
                    str(row.get("meta") or ""))
            except (KeyError, TypeError):
                continue
        for row in data.get("share_state") or []:
            try:
                key = tuple(row["key"])
                self._share_state[key] = (
                    frozenset(row.get("hosts") or ()),
                    str(row.get("label") or ""),
                    str(row.get("policy") or ""),
                    str(row.get("meta") or ""))
            except (KeyError, TypeError):
                continue
        for row in data.get("pending_revokes") or []:
            try:
                dev, ws = row
                self._pending_revokes.add((str(dev), str(ws)))
            except (TypeError, ValueError):
                continue
        for k, v in (data.get("policy_seq") or {}).items():
            try:
                self._policy_seq[str(k)] = int(v)
            except (TypeError, ValueError):
                continue
        for row in data.get("policy_seen") or []:
            try:
                sender, ws = row["key"]
                self._policy_seen[(str(sender), str(ws))] = \
                    int(row.get("seq") or 0)
            except (KeyError, TypeError, ValueError):
                continue
        for row in data.get("revoked_shares") or []:
            if not isinstance(row, dict):
                continue
            hub, ws = str(row.get("hub") or ""), str(row.get("ws") or "")
            if hub and ws:
                self._revoked_shares[(hub, ws)] = dict(row)
        for row in data.get("collisions") or []:
            if not isinstance(row, dict):
                continue
            hub, ws = str(row.get("hub") or ""), str(row.get("ws") or "")
            frame = row.get("frame")
            if hub and ws and isinstance(frame, dict):
                self._collisions[(hub, ws)] = dict(row)

    def _save_share_state(self) -> None:
        """Persist pending announce/share state — offline devices get
        their announce/revoke after the next restart + reconnect."""
        p = self._state_path()
        if p is None:
            return
        with self._lock:
            data = {
                "announce_sent": [
                    {"key": list(k), "hosts": sorted(_fp_parts(v)[0]),
                     "label": _fp_parts(v)[1], "policy": _fp_parts(v)[2],
                     "meta": _fp_parts(v)[3]}
                    for k, v in self._announce_sent.items()],
                "share_state": [
                    {"key": list(k), "hosts": sorted(_fp_parts(v)[0]),
                     "label": _fp_parts(v)[1], "policy": _fp_parts(v)[2],
                     "meta": _fp_parts(v)[3]}
                    for k, v in self._share_state.items()],
                "pending_revokes": sorted(
                    list(k) for k in self._pending_revokes),
                "policy_seq": dict(self._policy_seq),
                "policy_seen": [
                    {"key": list(k), "seq": v}
                    for k, v in self._policy_seen.items()],
                "revoked_shares": [
                    dict(self._revoked_shares[k], hub=k[0], ws=k[1])
                    for k in sorted(self._revoked_shares)],
                "collisions": [
                    dict(self._collisions[k], hub=k[0], ws=k[1])
                    for k in sorted(self._collisions)],
            }
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(p.parent), suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps(data, indent=1) + "\n")
            os.replace(tmp, p)
        except OSError as exc:
            log.warning("ws share state persist failed: %s", exc)

    def queue_revoke(self, device_id: str, ws_id: str) -> None:
        """Durably owe one ws:revoke to a legacy member device.

        The share-end migration runs before channels are live.  Queueing the
        existing revoke lane preserves its delivery contract without inventing
        a second control path: the frame is published on the device's next
        contact and remains pending across restarts until then.
        """
        device_id, ws_id = str(device_id or ""), str(ws_id or "")
        if not device_id or not ws_id:
            return
        with self._lock:
            self._pending_revokes.add((device_id, ws_id))
        self._save_share_state()

    def _next_policy_seq(self, ws_id: str) -> int:
        """Monotonic ws:announce/ws:revoke seq per ws — wall clock can
        step backwards; a stale seq must never win over a newer one."""
        with self._lock:
            seq = max(int(time.time() * 1000),
                      self._policy_seq.get(ws_id, 0) + 1)
            self._policy_seq[ws_id] = seq
            return seq

    def _policy_stale(self, sender: str, ws_id: str, payload: dict) -> bool:
        """True when the inbound frame's seq is older than the newest we
        already applied from this sender (replay echo / offline queue)."""
        try:
            seq = int((payload or {}).get("seq") or 0)
        except (TypeError, ValueError):
            seq = 0
        last = self._policy_seen.get((sender, ws_id), 0)
        return bool(seq) and seq <= last

    def _policy_mark_seen(self, sender: str, ws_id: str,
                          payload: dict) -> None:
        try:
            seq = int((payload or {}).get("seq") or 0)
        except (TypeError, ValueError):
            seq = 0
        if seq:
            key = (sender, ws_id)
            self._policy_seen[key] = max(seq,
                                         self._policy_seen.get(key, 0))

    # -- spoke adoption/collision state ---------------------------------

    @staticmethod
    def _collision_frame(payload: dict) -> dict:
        hosts = (payload or {}).get("sync_hosts") or []
        if not isinstance(hosts, (list, tuple)):
            hosts = []
        try:
            seq = int((payload or {}).get("seq") or 0)
        except (TypeError, ValueError):
            seq = 0
        frame = {
            "ws": str((payload or {}).get("ws") or ""),
            "label": str((payload or {}).get("label") or ""),
            "owner": str((payload or {}).get("owner") or ""),
            "sync_hosts": [str(d) for d in hosts],
            "sync_policy": str((payload or {}).get("sync_policy") or ""),
            "seq": seq,
        }
        try:
            metadata = _payload_metadata(payload or {})
        except ValueError:
            metadata = None
        if metadata is not None:
            for key in WS_METADATA_FIELDS:
                value = metadata[key]
                frame[key] = json.loads(json.dumps(value))  # detach mutable rows
        return frame

    def _remember_collision(self, hub_id: str, ws_id: str,
                            payload: dict) -> None:
        frame = self._collision_frame(payload)
        row = {"hub": hub_id, "ws": ws_id, "frame": frame,
               "stored_at": int(time.time())}
        with self._lock:
            self._collisions[(hub_id, ws_id)] = row
        self._save_share_state()

    def _spoke_adoption_allowed(self, host, ws, hub_id: str,
                                payload: dict) -> bool:
        """True when a local-policy ws may safely adopt this announce.

        Adoption is safe when the user explicitly joined this hub/ws, when
        the same owner previously shared then revoked it, when the durable
        owner already matches (legacy pre-marker re-shares), or when the
        workspace is still stock/empty and carries no foreign owner. Real
        independent local data without one of those links stays a collision.
        """
        key = (str(hub_id or ""), str(ws.id or ""))
        owner = str((getattr(ws, "execution", None) or {})
                    .get("owner") or "")
        incoming = str((payload or {}).get("owner") or "")
        revoked = self._revoked_shares.get(key)
        if revoked is not None:
            prior = str(revoked.get("owner") or "")
            if not prior or not incoming or prior == incoming:
                return True
        if owner and incoming and owner == incoming:
            return True
        if not _workspace_has_independent_data(ws) and (
                _local_default_owner(host, owner)
                or (owner and owner == incoming)):
            return True
        return False

    def pending_collisions(self, ws_id: str = "") -> list[dict]:
        """Durable refused announces, optionally scoped to one workspace."""
        with self._lock:
            rows = [dict(row, hub=k[0], ws=k[1])
                    for k, row in self._collisions.items()
                    if not ws_id or k[1] == ws_id]
        return sorted(rows, key=lambda r: (r["ws"], r["hub"]))

    def adopt_pending_collision(self, ws_id: str,
                                hub_id: str = "") -> bool:
        """Explicitly apply a stored collision frame — no second announce.

        Returns True only when a pending frame was actually applied. The
        force path is operator/user driven; inbound frames still pass through
        the collision oracle first.
        """
        ws_id = str(ws_id or "")
        if not ws_id:
            return False
        with self._lock:
            keys = [(str(hub_id or ""), ws_id)] if hub_id else [
                k for k in self._collisions if k[1] == ws_id]
            candidates = []
            for key in keys:
                row = self._collisions.get(key)
                client = self._clients.get(key[0])
                workers = self._client_workers.get(key[0])
                if row and client is not None and workers is not None:
                    candidates.append((row, client, workers))
        for row, client, workers in candidates:
            frame = dict(row.get("frame") or {})
            if str(frame.get("ws") or "") != ws_id:
                continue
            if self._apply_spoke_announce(
                    client, workers, frame, force=True):
                return True
        return False

    def _adopt_ready_collisions(self) -> None:
        """Apply collision frames after the user flipped a ws to synced."""
        with self._lock:
            rows = list(self._collisions)
        for hub_id, ws_id in rows:
            try:
                ws = self._ws_live(ws_id)
                if ws is not None and _norm_policy(ws) == "synced":
                    self.adopt_pending_collision(ws_id, hub_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("ws %s: pending collision adopt failed: %s",
                            ws_id, exc)

    def notify(self, ws_id: str = "") -> None:
        """A local write just landed — drain now instead of next tick.

        Debounced by the tick loop: the event stays set until the next
        tick consumes it, so bursts collapse into one drain (<=200ms)."""
        self._dirty.set()

    # -- live sync telemetry ---------------------------------------------

    def _pending_ops_count(self, worker: WsSync) -> int:
        try:
            local = tuple(local_origin_prefixes(worker.local_node))
            node_id = str(getattr(worker, "node_id", "") or "")
            node_prefixes = tuple(local_origin_prefixes(node_id)) if (node_id and node_id != worker.local_node) else ()
            local_with_node = tuple(dict.fromkeys((*local, *node_prefixes, *((node_id,) if node_id else ()))))
            peer_node = str(getattr(worker, "peer_node", "") or "")
            exclude = tuple(local_origin_prefixes(peer_node)) if (peer_node and peer_node != worker.local_node) else ()
            origin_only = bool(getattr(worker, "_origin_only", False))

            def count_rows(acked: int) -> int:
                count = 0
                for op in ops_since(worker.conn, acked, limit=1000,
                                    origin_only=origin_only,
                                    local_origins=local_with_node):
                    origin = str(op.get("origin_actor") or "")
                    if origin_only and origin and origin != node_id and not any(
                            origin.startswith(prefix) for prefix in local_with_node if prefix):
                        continue
                    if origin and origin == str(worker.peer):
                        continue
                    if exclude and any(origin.startswith(prefix) for prefix in exclude if prefix):
                        continue
                    count += 1
                return count

            return count_pending_ops(worker, count_rows)
        except Exception:  # noqa: BLE001 - unknown backlog is zero, not a crash
            return 0

    def hub_peer_offline(self, worker) -> bool:
        """True when ``worker`` serves a hub member that has no stream now."""
        with self._lock:
            hub = self._hub
            if hub is None or not any(w is worker for w in self._hub_workers.values()):
                return False
        return not _hub_device_connected(hub, worker.peer)

    def _worker_peer_status(self, worker) -> tuple[str, bool | None]:
        with self._lock:
            for (_scope_id, dev), w in self._hub_workers.items():
                if w is worker:
                    if self._hub is None:
                        return ("hub", False)
                    fn = getattr(self._hub, "connected_devices", None)
                    if callable(fn):
                        return ("hub", str(dev) in set(fn()))
                    return ("hub", None)
            for hub_id, rows in self._client_workers.items():
                if any(w is worker for w in rows):
                    if hub_id in getattr(self, "_dead_hubs", ()):
                        return ("spoke", False)
                    client = self._clients.get(hub_id)
                    return ("spoke", _client_stream_connected(client))
        return ("unknown", None)

    def _observe_worker(self, worker: WsSync, *, error: str = "") -> dict:
        """Fold one worker observation into the thread-safe ws state map."""
        pending = self._pending_ops_count(worker)
        acked = 0
        try:
            acked = int(worker.book.acked(worker.peer) or 0)
        except Exception:  # noqa: BLE001
            pass
        role, peer_connected = self._worker_peer_status(worker)
        now = time.time()
        key = (str(worker.ws_id), id(worker))
        with self._state_lock:
            prior = self._worker_states.get(key) or {}
            prior_scope = dict(self._workspace_states.get(str(worker.ws_id)) or {})
            prev_acked = int(prior.get("last_acked", -1))
            prev_pending = int(prior.get("pending_ops", 0))
            last_progress_at = float(prior.get("last_progress_at") or 0.0)
            if pending == 0:
                last_progress_at = now
            elif prev_pending == 0 or acked > prev_acked or last_progress_at <= 0:
                last_progress_at = now
            eff_error = str(error or "")
            if eff_error:
                state = "error"
            elif pending == 0:
                state = "offline" if (role == "spoke" and peer_connected is False) else "synced"
            elif peer_connected is False:
                state = "offline" if role == "spoke" else "waiting"
            elif peer_connected is True and (now - last_progress_at) >= STALL_SEC:
                state = "stalled"
                eff_error = f"sync stalled ({pending} pending ops unacknowledged)"
            elif acked <= 0:
                state = "bootstrapping"
            else:
                state = "syncing"
            last_synced = float(prior.get("last_synced_at") or 0.0)
            if state == "synced" and (prior.get("state") != "synced" or not last_synced):
                last_synced = now
            if pending <= 0:
                batch_start_pending = 0
            elif prev_pending == 0:
                batch_start_pending = pending
            else:
                batch_start_pending = max(int(prior.get("batch_start_pending") or 0), pending)
            transfer_total = batch_start_pending if pending > 0 else 0
            transfer_done = max(0, transfer_total - pending) if pending > 0 else 0
            reason_code, retryable = _classify_sync_reason(
                state, eff_error, role, peer_connected)
            row = {"state": state, "pending_ops": pending,
                   "last_synced_at": last_synced, "error": eff_error,
                   "last_acked": acked, "last_progress_at": last_progress_at,
                   "batch_start_pending": batch_start_pending,
                   "transfer_done": transfer_done, "transfer_total": transfer_total,
                   "peer": str(getattr(worker, "peer", "") or ""),
                   "role": role, "peer_connected": peer_connected,
                   "reason_code": reason_code, "retryable": retryable,
                   "last_ok_at": last_synced}
            self._worker_states[key] = row
            self._recompute_workspace_state_locked(str(worker.ws_id))
            scope = self._workspace_states.get(str(worker.ws_id)) or {}
            changed = any(prior_scope.get(k) != scope.get(k)
                          for k in ("state", "pending_ops", "error"))
        if changed:
            self._emit_state_transition()
        return dict(row)

    def _recompute_workspace_state_locked(self, ws_id: str) -> None:
        rows = [row for (wid, _obj), row in self._worker_states.items() if wid == ws_id]
        if not rows:
            self._workspace_states.pop(ws_id, None)
            return
        states = {str(row.get("state") or "") for row in rows}
        for candidate in ("error", "stalled", "bootstrapping", "syncing", "offline", "synced", "waiting"):
            if candidate in states:
                state = candidate
                break
        else:
            state = "synced"

        def _state_rank(row: dict) -> int:
            return {
                "error": 0,
                "stalled": 1,
                "offline": 2,
                "waiting": 3,
                "bootstrapping": 4,
                "syncing": 5,
                "synced": 6,
                "local": 7,
            }.get(str(row.get("state") or ""), 8)

        ordered = sorted(rows, key=lambda row: (_state_rank(row), str(row.get("peer") or "")))
        affected_devices = []
        for row in ordered:
            peer = str(row.get("peer") or "")
            if not peer:
                continue
            try:
                pending_ops = int(row.get("pending_ops") or 0)
            except (TypeError, ValueError):
                pending_ops = 0
            try:
                last_ok_at = float(row.get("last_synced_at") or 0.0)
            except (TypeError, ValueError):
                last_ok_at = 0.0
            affected_devices.append({
                "device_id": peer,
                "role": str(row.get("role") or ""),
                "state": str(row.get("state") or ""),
                "online": bool(row.get("peer_connected")),
                "pending_ops": pending_ops,
                "error": str(row.get("error") or ""),
                "last_ok_at": last_ok_at,
            })
        winning = next((row for row in ordered if str(row.get("state") or "") == state), ordered[0])
        reason_code = str(winning.get("reason_code") or "")
        retryable = bool(winning.get("retryable"))
        if not reason_code:
            reason_code, retryable = _classify_sync_reason(
                state,
                str(winning.get("error") or ""),
                str(winning.get("role") or ""),
                winning.get("peer_connected"),
            )
        merged = {
            "state": state,
            "pending_ops": sum(int(row.get("pending_ops") or 0) for row in rows if str(row.get("state") or "") != "waiting"),
            "last_synced_at": max(float(row.get("last_synced_at") or 0.0) for row in rows),
            "error": next((str(row.get("error") or "") for row in rows if row.get("error")), ""),
        }
        merged["last_ok_at"] = merged["last_synced_at"]
        merged["reason_code"] = reason_code
        merged["retryable"] = retryable
        merged["affected_devices"] = affected_devices
        transferring = [row for row in rows
                        if str(row.get("state") or "") in ("syncing", "bootstrapping")
                        and int(row.get("transfer_total") or 0) > 0]
        if transferring:
            merged["transfer_done"] = sum(int(row.get("transfer_done") or 0) for row in transferring)
            merged["transfer_total"] = sum(int(row.get("transfer_total") or 0) for row in transferring)
        self._workspace_states[ws_id] = merged

    def _prune_worker_states_locked(self, active: list[WsSync]) -> None:
        live = {(str(w.ws_id), id(w)) for w in active}
        stale = [key for key in self._worker_states if key not in live]
        touched = {key[0] for key in stale}
        for key in stale:
            self._worker_states.pop(key, None)
        for ws_id in touched:
            self._recompute_workspace_state_locked(ws_id)

    def workspace_states(self) -> dict[str, dict]:
        """Live state rows keyed by workspace id for active sync workers."""
        workers = self._workers()
        for worker in workers:
            self._observe_worker(worker)
        with self._state_lock:
            self._prune_worker_states_locked(workers)
            return {ws: dict(row) for ws, row in self._workspace_states.items()}

    def retry_workspace(self, ws_id: str = "") -> dict:
        """Wake the sync runtime and drain matching live workers immediately."""
        ws_id = str(ws_id or "")
        workers = [
            worker for worker in self._workers()
            if not ws_id or str(getattr(worker, "ws_id", "") or "") == ws_id
        ]
        with self._lock:
            worker_ids = {id(worker) for worker in workers}
            for hub_id, rows in self._client_workers.items():
                if not ws_id or any(id(worker) in worker_ids for worker in rows):
                    self._dead_hubs.discard(hub_id)
        # Wake the background tick loop so share reconciliation / hub attach runs immediately.
        self._dirty.set()
        drained = 0
        for worker in workers:
            try:
                _try_drain(worker)
                drained += 1
            except Exception as exc:  # noqa: BLE001 - drain errors surface through worker observation
                log.warning("ws %s: retry drain failed: %s",
                            getattr(worker, "ws_id", ""), exc)
            try:
                self._observe_worker(worker)
            except Exception as exc:  # noqa: BLE001 - status remains readable
                log.warning("ws %s: retry re-observe failed: %s",
                            getattr(worker, "ws_id", ""), exc)
        with self._state_lock:
            current = dict(self._workspace_states.get(ws_id) or {}) if ws_id else {}
        return {
            "ok": True,
            "workspace": ws_id,
            "workers_nudged": drained,
            "runtime_woken": True,
            "state": current,
        }

    def hub_connected(self) -> bool:
        with self._lock:
            if self._hub is not None:
                return True
            clients = list(self._clients.values())
        for client in clients:
            try:
                stream_state = _client_stream_connected(client)
                if stream_state is True:
                    return True
                if stream_state is None and getattr(client, "device_id", ""):
                    return True
            except Exception:  # noqa: BLE001
                continue
        return False

    def _emit_state_transition(self) -> None:
        """Debounced sync.state SSE fan-out; payloads are snapshots."""
        now = time.monotonic()
        with self._state_lock:
            due = now - self._state_last_emit >= 0.25
            if due:
                self._state_last_emit = now
            elif self._state_emit_timer is None:
                def _later():
                    with self._state_lock:
                        self._state_emit_timer = None
                        self._state_last_emit = time.monotonic()
                    try:
                        _emit_local_event("sync.state",
                                          {"source": "sync", "scope": "workspace"})
                    except Exception:  # noqa: BLE001
                        pass

                timer = threading.Timer(0.25, _later)
                timer.daemon = True
                self._state_emit_timer = timer
                timer.start()
                return
            else:
                return
        try:
            _emit_local_event("sync.state", {"source": "sync", "scope": "workspace"})
        except Exception:  # noqa: BLE001
            pass

    def publish_run_control(self, kind: str, *, workspace: str, session_id: str,
                            run_id: str, host_id: str) -> int:
        """Best-effort ephemeral live-run signal fan-out over hub channels.

        The signal is control, not content: it never enters the durable op log
        and never waits for the sync tick. Spokes send it upstream as an op
        envelope; the hub-side op handler projects it onto the hub event bus
        and forwards it to the other workspace members.
        """
        ws_id = str(workspace or "")
        if not ws_id:
            return 0
        payload = run_control_payload(
            kind, workspace=ws_id, session_id=session_id,
            run_id=run_id, host_id=host_id)
        sent = 0
        hub = self._hub
        if hub is not None:
            with self._lock:
                entry = dict(self._ws_lookup.get(ws_id) or {})
            for dev in sorted(entry.get("hosts") or ()):
                try:
                    rc = hub.publish(str(dev), "op", dict(payload))
                    if rc is None or rc >= 0:
                        sent += 1
                except Exception:  # noqa: BLE001 - next member still gets the signal
                    continue
        with self._lock:
            clients = dict(self._clients)
            workers = {hub_id: list(rows) for hub_id, rows in self._client_workers.items()}
        for hub_id, client in clients.items():
            if not any(w.ws_id == ws_id for w in workers.get(hub_id, [])):
                continue
            try:
                client.send("op", dict(payload))
                sent += 1
            except Exception:  # noqa: BLE001 - control lane is best-effort
                continue
        return sent

    # -- one-boot migration quarantine -----------------------------------

    def exclude_workspaces(self, workspace_ids) -> None:
        """Exclude workspaces from sync for this runtime lifetime only.

        Used when serve-boot user-split migration is partial/failed. This
        is a local safety gate, not a desired-state change: no revoke or
        announce is emitted and workspace.json is never mutated.
        """
        ids = {str(ws) for ws in (workspace_ids or ()) if str(ws)}
        if not ids:
            return
        close_workers = []
        with self._lock:
            self._excluded_workspaces.update(ids)
            for ws_id in ids:
                self._ws_lookup.pop(ws_id, None)
                for key in list(self._hub_workers):
                    if key[0] == ws_id:
                        close_workers.append(self._hub_workers.pop(key))
                for hub_id, workers in list(self._client_workers.items()):
                    keep = []
                    for worker in workers:
                        if worker.ws_id == ws_id:
                            close_workers.append(worker)
                        else:
                            keep.append(worker)
                    workers[:] = keep  # same list the hub client delivers to
        for worker in close_workers:
            try:
                worker.close()
            except Exception:  # noqa: BLE001
                pass
        log.warning("ws sync quarantined for this boot: %s",
                    ", ".join(sorted(ids)))

    def workspace_sync_excluded(self, ws_id: str) -> bool:
        with self._lock:
            return str(ws_id) in self._excluded_workspaces

    # -- spoke role -----------------------------------------------------

    def _heal_client_worker_key(self, client, w: WsSync) -> None:
        """Best-effort fleet-key heal for one newly attached spoke worker."""
        hub_id = str(getattr(client, "hub_id", "") or "").strip()
        hub_did = str(getattr(client, "hub_did", "") or "").strip()
        if not hub_id or not hub_did.startswith("did:key:z"):
            return
        try:
            from .oplog_auth import heal_hub_fleet_key

            with w._db:
                heal_hub_fleet_key(
                    w.conn, hub_id=hub_id, hub_did=hub_did, node=w.local_node)
        except Exception as exc:  # noqa: BLE001 - one store must not block adoption
            log.warning("fleet_key heal on worker attach failed for hub %s ws %s: %s",
                        hub_id, w.ws_id, exc)

    def _on_client_hello(self, hub_id: str, client, payload: dict) -> None:
        """Hub hello: heal the legacy trust gap, then reconnect catch-up."""
        payload = payload if isinstance(payload, dict) else {}
        with self._lock:
            workers = list(self._client_workers.get(hub_id, ()))
        hub_did = str(payload.get("hub_did")
                      or getattr(client, "hub_did", "") or "").strip()
        if payload.get("hub_did_mismatch"):
            log.warning("hub %s hello carried hub_did_mismatch; fleet_key heal refused",
                        hub_id)
        elif hub_did.startswith("did:key:z"):
            from .oplog_auth import heal_hub_fleet_key

            for w in workers:
                try:
                    with w._db:
                        heal_hub_fleet_key(
                            w.conn, hub_id=hub_id, hub_did=hub_did,
                            node=w.local_node)
                except Exception as exc:  # noqa: BLE001 - other workspaces still heal/drain
                    log.warning("fleet_key heal failed for hub %s ws %s: %s",
                                hub_id, w.ws_id, exc)
        for w in workers:
            _try_drain(w)

    def attach_client(self, client, workspaces) -> None:
        """Wire op/ack frames of a hub link to one WsSync per workspace."""
        # peer key is the hub link id, not the literal "hub" — two hub
        # links to the same ws keep separate ack cursors in the shared
        # workspace PeerBook.
        peer = str(getattr(client, "hub_id", "") or "hub")
        workers = []
        for ws_id, ws_dir, in workspaces:
            if self.workspace_sync_excluded(ws_id):
                continue
            w = WsSync(
                ws_id, ws_dir, client.device_id, peer,
                lambda kind, p: client.send(kind, p),
                origin_only=True,
                local_node=self.local_node(),
                book=self._book_for(ws_dir),
            )
            workers.append(w)
        client.on_op = lambda p: _fanout_safe(workers, p, "on_op")
        client.on_ack = lambda p: _fanout_safe(workers, p, "on_ack")
        client.on_hello = lambda p, c=client: self._on_client_hello(
            str(getattr(c, "hub_id", "") or ""), c, p)
        client.on_revoked = lambda: self._client_revoked(client)
        if hasattr(client, "on_ws"):
            def _on_ws(kind, p):
                try:
                    self._spoke_ws_frame(client, workers, kind, p)
                except Exception as exc:  # noqa: BLE001
                    # channel reader thread must survive a bad frame
                    log.warning("ws %s frame handling failed: %s",
                                (p or {}).get("ws"), exc)
            client.on_ws = _on_ws
        with self._lock:
            self._client_workers[client.hub_id] = workers
            self._clients[client.hub_id] = client
        for w in workers:
            self._heal_client_worker_key(client, w)
            _try_drain(w)  # catch-up on connect

    def detach_client(self, hub_id: str) -> bool:
        """Live unlink: stop the ChannelClient thread and retire its
        ws workers — DELETE /v1/hub/links/<id> (agents-relay#43)."""
        with self._lock:
            client = self._clients.pop(hub_id, None)
            workers = self._client_workers.pop(hub_id, [])
        for w in workers:
            try:
                w.close()
            except Exception:  # noqa: BLE001
                pass
        if client is not None:
            try:
                client.stop()
            except Exception:  # noqa: BLE001
                pass
            log.info("hub channel detached live: %s", hub_id)
            return True
        return False

    def retire_workspace_workers(self, ws_id: str) -> int:
        """Close and detach every sync worker bound to one workspace.

        Archive/restore moves the directory underneath the store. Workers
        are deliberately recreated by ordinary desired-state reconciliation
        at the new path instead of mutating live SQLite handles.
        """
        ws_id = str(ws_id)
        doomed = []
        with self._lock:
            hub_keys = [key for key in self._hub_workers if key[0] == ws_id]
            for key in hub_keys:
                worker = self._hub_workers.pop(key, None)
                if worker is not None:
                    doomed.append(worker)
            for hub_id, workers in list(self._client_workers.items()):
                keep = []
                for worker in workers:
                    if worker.ws_id == ws_id:
                        doomed.append(worker)
                    else:
                        keep.append(worker)
                workers[:] = keep  # same list the hub client delivers to
            for key, timer in list(self._lifecycle_timers.items()):
                if key == ws_id and not timer.is_alive():
                    self._lifecycle_timers.pop(key, None)
        for worker in doomed:
            try:
                worker.close()
            except Exception:  # noqa: BLE001
                pass
        return len(doomed)

    def schedule_workspace_lifecycle_apply(
            self, ws_id: str, *, delay: float = 0.35, fresh: bool = True) -> None:
        """Debounce application of the currently synced lifecycle state."""
        ws_id = str(ws_id)
        with self._lock:
            if fresh:
                self._lifecycle_attempts.pop(ws_id, None)
            prior = self._lifecycle_timers.get(ws_id)
            if prior is not None and prior.is_alive():
                return
            timer = threading.Timer(
                delay, self.apply_workspace_lifecycle, args=(ws_id,))
            timer.daemon = True
            self._lifecycle_timers[ws_id] = timer
            timer.start()

    def _retry_workspace_lifecycle(self, ws_id: str) -> None:
        """Bounded transient-failure retry. Redelivery alone cannot heal a
        failed physical apply because the already-ingested op dedupes."""
        with self._lock:
            attempt = int(self._lifecycle_attempts.get(ws_id, 0)) + 1
            self._lifecycle_attempts[ws_id] = attempt
        if attempt <= 3:
            self.schedule_workspace_lifecycle_apply(
                ws_id, delay=float(attempt * 2), fresh=False)
        else:
            with self._lock:
                self._lifecycle_attempts.pop(ws_id, None)
            log.warning("ws %s: lifecycle apply gave up after 3 retries", ws_id)

    def _workspace_lifecycle_store_path(self, ws_id: str) -> tuple[Path | None, bool, str]:
        """Resolve the store carrying the newest lifecycle truth for ``ws_id``.

        Returns ``(workspace_dir, active, archive_id)``. A blank recreated
        active shell must not mask an archived/deleted copy whose ``ws_meta``
        datoms are newer; lifecycle authority is compared before physical
        recency.
        """
        from agents_workspace import Host

        from .ws_lifecycle import read_workspace_lifecycle_file

        host = Host.from_env()
        active_dir = None
        active_state: dict = {}
        active_ord = ""
        try:
            if host.workspace_exists(ws_id):
                active_dir = Path(host.workspace(ws_id).dir)
                active_state, active_ord = read_workspace_lifecycle_file(active_dir, ws_id)
        except Exception:  # noqa: BLE001
            active_dir = None
        try:
            rows = host.list_archived_workspaces()
        except Exception:  # noqa: BLE001
            rows = []
        archived: list[tuple[str, str, Path, dict, str]] = []
        for row in rows:
            if str(row.get("id") or "") != ws_id:
                continue
            path = Path(str(row.get("dir") or ""))
            state, ord_key = read_workspace_lifecycle_file(path, ws_id)
            archived.append((ord_key, str(row.get("archive_id") or ""), path, state,
                             str(row.get("archived_at") or "")))
        archived.sort(key=lambda item: (item[0], item[4], item[1]), reverse=True)
        best_archive = archived[0] if archived else None
        if active_dir is not None:
            if best_archive is not None and best_archive[3] and (
                    not active_state or best_archive[0] > active_ord):
                return best_archive[2], False, best_archive[1]
            return active_dir, True, ""
        if best_archive is not None:
            return best_archive[2], False, best_archive[1]
        return None, False, ""

    def apply_workspace_lifecycle(self, ws_id: str) -> bool:
        """Apply replicated lifecycle truth to the physical workspace pool.

        The newest store projection is authoritative. Applying it uses the
        original Host archive/restore/delete operations under lifecycle-write
        suppression, so convergence never mints echo transitions back onto the
        wire. Deletion first lands the local user-catalog tombstone; without
        that durable subtraction the ownership reconciler could recreate a
        blank shell behind the delete.
        """
        ws_id = str(ws_id)
        with self._lock:
            self._lifecycle_timers.pop(ws_id, None)
        from .ws_lifecycle import LIFECYCLE_LOCK

        with LIFECYCLE_LOCK:
            return self._apply_workspace_lifecycle_locked(ws_id)

    def _apply_workspace_lifecycle_locked(self, ws_id: str) -> bool:
        try:
            from agents_store import connect
            from agents_workspace import Host

            from .ws_lifecycle import (
                _write_user_catalog_state,
                ensure_ws_lifecycle_domains,
                read_workspace_lifecycle,
                suppress_lifecycle_writes,
            )

            ws_dir, active, archive_id = self._workspace_lifecycle_store_path(ws_id)
            if ws_dir is None or not (ws_dir / "store.db").exists():
                return False
            conn = connect(ws_dir / "store.db", check_same_thread=False)
            try:
                ensure_ws_lifecycle_domains(conn)
                state = read_workspace_lifecycle(conn, ws_id)
            finally:
                conn.close()
            lifecycle_state = str(state.get("lifecycle_state") or "").lower()
            archived = lifecycle_state == "archived" or (
                not lifecycle_state and str(state.get("archived") or "").lower() == "true")
            deleted = lifecycle_state == "deleted" or \
                str(state.get("deleted") or "").lower() == "true"
            host = Host.from_env()
            if deleted:
                # The user-plane tombstone is the durable subtraction that
                # prevents reconcile/announce resurrection after the physical
                # store is gone. Failing here is retryable and fail-closed.
                _write_user_catalog_state(
                    host, ws_id, "deleted", node=self.local_node())
                self.retire_workspace_workers(ws_id)
                with suppress_lifecycle_writes():
                    if host.workspace_exists(ws_id):
                        host.delete(ws_id, hard=True)
                    try:
                        archived_rows = [
                            row for row in host.list_archived_workspaces()
                            if str(row.get("id") or "") == ws_id]
                    except Exception:  # noqa: BLE001
                        archived_rows = []
                    for row in archived_rows:
                        aid = str(row.get("archive_id") or "")
                        if aid:
                            host.purge_archived_workspace(aid)
                log.info("ws %s: applied synced delete lifecycle", ws_id)
                _emit_local_event(
                    "workspace.changed",
                    {"source": "sync", "action": "delete", "ws": ws_id},
                    workspace=ws_id)
                with self._lock:
                    self._lifecycle_attempts.pop(ws_id, None)
                return True

            live_exists = False
            try:
                live_exists = host.workspace_exists(ws_id)
            except Exception:  # noqa: BLE001
                live_exists = bool(active)
            if not active and live_exists:
                # A resurrected same-id active shell must not mask or block
                # the archived store that carries newer lifecycle truth.
                self.retire_workspace_workers(ws_id)
                with suppress_lifecycle_writes():
                    host.delete(ws_id)
                active = False
                live_exists = False
            if archived and active:
                self.retire_workspace_workers(ws_id)
                with suppress_lifecycle_writes():
                    host.delete(ws_id)
                log.info("ws %s: applied synced archive lifecycle", ws_id)
                _emit_local_event(
                    "workspace.changed",
                    {"source": "sync", "action": "archive", "ws": ws_id},
                    workspace=ws_id)
                with self._lock:
                    self._lifecycle_attempts.pop(ws_id, None)
                return True
            if not archived and not active and not live_exists and archive_id:
                self.retire_workspace_workers(ws_id)
                with suppress_lifecycle_writes():
                    host.restore_workspace(archive_id)
                log.info("ws %s: applied synced restore lifecycle", ws_id)
                _emit_local_event(
                    "workspace.changed",
                    {"source": "sync", "action": "restore", "ws": ws_id},
                    workspace=ws_id)
                with self._lock:
                    self._lifecycle_attempts.pop(ws_id, None)
                return True
            if not archived and not deleted and live_exists:
                synced_label = str(state.get("label") or "").strip()
                if synced_label:
                    try:
                        ws_obj = host.workspace(ws_id)
                        cur_label = str(getattr(ws_obj, "label", "") or "").strip()
                        if cur_label != synced_label and (cur_label in ("", ws_id) or synced_label != ws_id):
                            update_fn = getattr(host, "update_workspace", None)
                            if callable(update_fn):
                                update_fn(ws_id, label=synced_label)
                                try:
                                    from agents_relay.workspaces import invalidate_workspace_read_cache

                                    invalidate_workspace_read_cache()
                                except Exception:  # noqa: BLE001
                                    pass
                                _emit_local_event(
                                    "workspace.changed",
                                    {"source": "sync", "action": "rename", "ws": ws_id, "label": synced_label},
                                    workspace=ws_id)
                    except Exception:  # noqa: BLE001
                        log.debug("ws %s: synced label update skipped", ws_id, exc_info=True)
            converged = bool(state) and archived != active
            with self._lock:
                self._lifecycle_attempts.pop(ws_id, None)
            return converged
        except Exception as exc:  # noqa: BLE001 - bounded retry below
            log.warning("ws %s: lifecycle apply failed: %s", ws_id, exc)
            self._retry_workspace_lifecycle(ws_id)
            return False

    def client_connected(self, hub_id: str) -> bool:
        with self._lock:
            return hub_id in self._clients

    def client_status(self, hub_id: str) -> dict:
        """Link health for /v1/hub/links (klanker#155)."""
        with self._lock:
            c = self._clients.get(hub_id)
            dead = hub_id in self._dead_hubs
            err = self._last_errors.get(hub_id, "")
        return {
            "connected": c is not None and not dead,
            "revoked": bool(dead or getattr(c, "revoked", False)),
            "last_error": err or str(
                getattr(c, "last_error", "") or "") if c is not None
            else err,
        }

    def _client_revoked(self, client) -> None:
        """Hub answered 401 — the credential is dead forever: retire the
        link AND pin the hub id dead so _attach_new_hubs cannot resurrect
        it into a connect-401 loop (klanker#155)."""
        hub_id = str(getattr(client, "hub_id", "") or "")
        if not hub_id:
            return
        with self._lock:
            self._dead_hubs.add(hub_id)
            self._last_errors[hub_id] = "device revoked (401)"
        self.detach_client(hub_id)
        log.warning("hub %s: device revoked — link retired", hub_id)

    def _spoke_ws_frame(self, client, workers, kind, payload) -> None:
        """ws-share control frames on the spoke (klanker#145): announce
        provisions/adopts the ws and starts a worker; revoke freezes it."""
        ws_id = str(payload.get("ws") or "")
        if not ws_id:
            return
        from agents_workspace import Host

        sender = str(getattr(client, "hub_id", "") or "hub")
        if not _ws_control_auth_ok(sender, ws_id, kind, payload):
            return
        if self._policy_stale(sender, ws_id, payload):
            # replayed/offline-queued policy frame — applying it would
            # roll membership back to an older member set (klanker#155)
            log.info("ws %s: stale %s from %s dropped",
                     ws_id, kind, sender)
            return
        host = Host.from_env()
        if kind == "ws:revoke":
            prior_owner = ""
            try:
                if host.workspace_exists(ws_id):
                    prior_ws = host.workspace(ws_id)
                    prior_owner = str(
                        (getattr(prior_ws, "execution", None) or {})
                        .get("owner") or "")
                # W05 invariant: local + non-empty sync_hosts raises —
                # clear the member set in the same write.
                host.update_workspace(
                    ws_id, sync_policy="local", sync_hosts=[])
            except Exception as exc:  # noqa: BLE001
                log.warning("ws %s: revoke apply failed: %s", ws_id, exc)
                return
            self._policy_mark_seen(sender, ws_id, payload)
            key = (sender, ws_id)
            owner = prior_owner or str(payload.get("owner") or "")
            evicted = []
            with self._lock:
                evicted = [w for w in workers if w.ws_id == ws_id]
                workers[:] = [w for w in workers if w.ws_id != ws_id]
                lst = self._client_workers.get(client.hub_id, [])
                lst[:] = [w for w in lst if w.ws_id != ws_id]
                self._share_state.pop(("spoke", client.hub_id, ws_id), None)
                self._collisions.pop(key, None)
                if owner:
                    # A revoke freezes data locally; it must not erase the
                    # provenance needed for a later same-owner re-share.
                    self._revoked_shares[key] = {
                        "hub": sender, "ws": ws_id, "owner": owner,
                        "at": int(time.time())}
            for w in evicted:
                w.close()
            self._save_share_state()
            _emit_local_event(
                "workspace.changed",
                {"action": "revoke", "source": "sync"},
                workspace=ws_id)
            log.info("ws %s: revoked — frozen to local", ws_id)
            return
        if kind == "ws:announce":
            self._apply_spoke_announce(client, workers, payload)

    def _apply_spoke_announce(self, client, workers, payload,
                              *, force: bool = False) -> bool:
        """Apply one desired-state ws:announce on the spoke.

        Inbound frames (``force=False``) adopt only stock/explicitly linked
        workspaces. A genuine independent local workspace is left untouched
        and its desired frame is persisted as a collision, so an explicit
        later adopt can apply exactly this state without waiting for the
        hub to re-announce (klanker#186).
        """
        ws_id = str(payload.get("ws") or "")
        if not ws_id:
            return False
        if self.workspace_sync_excluded(ws_id):
            log.warning("ws %s: announce dropped — migration quarantine "
                        "active for this boot", ws_id)
            return False
        from agents_workspace import Host

        try:
            wire_meta = _payload_metadata(payload)
        except ValueError as exc:
            log.warning("ws %s: announce metadata rejected on spoke: %s",
                        ws_id, exc)
            return False
        sender = str(getattr(client, "hub_id", "") or "hub")
        host = Host.from_env()
        tombstone = workspace_deleted_tombstone(host, ws_id)
        if tombstone:
            self._policy_mark_seen(sender, ws_id, payload)
            log.warning(
                "ws %s: announce from %s rejected — user deletion tombstone (%s)",
                ws_id, sender, tombstone.get("source") or "local")
            return False
        origin = str(payload.get("origin_host_id") or "").strip()
        if not host.workspace_exists(ws_id):
            ws = _create_workspace(
                host, ws_id, str(payload.get("label") or ws_id), origin,
                persona=(wire_meta or {}).get("default_persona") or "default",
                isolation=(wire_meta or {}).get("isolation") or "")
            log.info("ws %s: provisioned from share announce", ws_id)
        else:
            ws = host.workspace(ws_id)
            policy = _norm_policy(ws)
            explicitly_synced = policy == "synced"
            if not force and not explicitly_synced \
                    and not self._spoke_adoption_allowed(
                        host, ws, sender, payload):
                label = str(payload.get("label") or "")
                owner = str(payload.get("owner") or "")
                log.warning(
                    "ws %s: announce from %s collides with independent "
                    "local data — silent adoption refused; inspect the "
                    "pending collision or adopt it explicitly",
                    ws_id, sender)
                self._policy_mark_seen(sender, ws_id, payload)
                self._remember_collision(sender, ws_id, payload)
                _emit_local_event(
                    "workspace.changed",
                    {"action": "collision", "source": "sync",
                     "ws": ws_id, "label": label, "hub": sender,
                     "owner": owner},
                    workspace=ws_id)
                return False
        ws = _stamp_origin(host, ws_id, ws, origin)
        members = list(payload.get("sync_hosts") or [])
        policy = announced_policy(
            host, ws, _payload_policy(payload),
            members)
        owner_claim = str(payload.get("owner") or "")
        if wire_meta is not None and not owner_claim:
            owner_claim = str(
                (wire_meta.get("execution") or {}).get("owner") or "")
        base_kwargs = {
            "label": str(payload.get("label") or "") or None,
            "sync_hosts": members,
            "sync_policy": policy,
        }
        try:
            if wire_meta is not None:
                # execution.owner is a CLAIM carried by desired-state sync;
                # leases and 409 dispatch conflict resolution remain the
                # authority that decides whether that host may execute.
                ws = _update_wire_metadata(
                    host, ws_id, wire_meta,
                    owner=owner_claim, base_kwargs=base_kwargs)
            else:
                # Legacy frames (pre-#276 peers) carry no execution metadata.
                # An empty/absent owner field is the ABSENCE of a claim, not
                # a claim of emptiness: merging it blindly wiped a locally
                # configured execution owner every time an old peer
                # re-announced (QA wave F2 — pre-wave semantics were
                # ``prior_owner or claim``). Only a non-empty claim writes.
                execution = dict(getattr(ws, "execution", None) or {})
                if owner_claim:
                    execution["owner"] = owner_claim
                ws = host.update_workspace(
                    ws_id,
                    **base_kwargs,
                    execution=execution)
        except TypeError:
            # Older agents-workspace releases reject the metadata/execution
            # kwargs. Membership and policy are the transport-critical part
            # of the announce; retry them without the extended metadata
            # instead of starting a worker for state that never persisted.
            try:
                ws = host.update_workspace(ws_id, **base_kwargs)
            except TypeError:
                pass  # oldest agents-workspace: ws exists, policy fields absent
        self._policy_mark_seen(sender, ws_id, payload)
        meta_fp = _metadata_fp(_workspace_metadata(ws))
        key = (sender, ws_id)
        with self._lock:
            self._share_state[("spoke", client.hub_id, ws_id)] = (
                frozenset(members), str(payload.get("label") or ""),
                policy, meta_fp)
            self._revoked_shares.pop(key, None)
            self._collisions.pop(key, None)
        self._save_share_state()
        _emit_local_event(
            "workspace.changed",
            {"action": "announce", "source": "sync"},
            workspace=ws_id)
        if not any(w.ws_id == ws_id for w in workers):
            peer = str(getattr(client, "hub_id", "") or "hub")
            w = WsSync(
                ws_id, ws.dir, client.device_id, peer,
                lambda k, p: client.send(k, p),
                origin_only=True, local_node=self.local_node(),
                book=self._book_for(ws.dir))
            with self._lock:
                workers.append(w)  # workers IS _client_workers[hub_id]
            self._heal_client_worker_key(client, w)
            _try_drain(w)
        return True

    # -- hub role -------------------------------------------------------

    def attach_hub(self, hub, ws_lookup: dict[str, Path], node_id: str) -> None:
        """Hub ingests spoke ops, acks, and fans out; lazy (ws,dev) workers."""
        self._hub = hub
        self._hub_node = node_id
        normalized: dict[str, dict] = {}
        for ws_id, entry in dict(ws_lookup or {}).items():
            if self.workspace_sync_excluded(str(ws_id)):
                continue
            row = dict(entry or {})
            live = None
            if not row.get("policy") or not row.get("meta"):
                live = self._ws_live(str(ws_id))
            if not row.get("policy"):
                row["policy"] = (_effective_policy(live)
                                 if live is not None else "synced")
            if not row.get("meta"):
                row["meta"] = _metadata_fp(_workspace_metadata(live))
            normalized[str(ws_id)] = row
        with self._lock:
            self._ws_lookup = normalized

        def op_handler(device_id: str, payload: dict) -> None:
            try:
                self._ensure_announced(hub, device_id)
                ws_id = str(payload.get("ws") or "")
                if not self._ws_member(ws_id, device_id):
                    # Inbound write ACL: sync_hosts is THE member set —
                    # ops from non-member devices never enter the hub
                    # copy and never fan out (klanker#145/#146).
                    log.warning(
                        "ws %s: dropping op from non-member device %s",
                        ws_id, device_id)
                    return
                if _is_run_control_payload(payload):
                    # Ephemeral control plane: project onto the hub's relay
                    # bus, then forward to workspace members without entering
                    # the durable datom op log or ack/cursor machinery.
                    _emit_run_control(payload)
                    with self._lock:
                        entry = dict(self._ws_lookup.get(ws_id) or {})
                    for dev in sorted(entry.get("hosts") or ()):
                        if str(dev) == str(device_id):
                            continue
                        hub.publish(str(dev), "op", dict(payload))
                    return
                w = self._hub_worker(device_id, ws_id)
                if w is None:
                    return  # local-policy or unknown ws: never ingest
                w.on_op(payload)
                # Never forward the spoke's raw batch — its batch_cursor
                # is cursor in the SPOKE's store. The hub ingests, then
                # each member worker drains the hub tail and mints a
                # hub-local batch_cursor the peer can ack (klanker#146).
                self._notify_members(ws_id, skip=device_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("hub op handling failed: %s", exc)

        def ack_handler(device_id: str, payload: dict) -> None:
            try:
                self._ensure_announced(hub, device_id)
                ws_id = str(payload.get("ws") or "")
                if not self._ws_member(ws_id, device_id):
                    log.warning(
                        "ws %s: dropping ack from non-member device %s",
                        ws_id, device_id)
                    return
                w = self._hub_worker(device_id, ws_id)
                if w is not None:
                    w.on_ack(payload)
            except Exception as exc:  # noqa: BLE001
                log.warning("hub ack handling failed: %s", exc)

        def ws_handler(device_id: str, kind: str, payload: dict) -> None:
            try:
                self._ensure_announced(hub, device_id)
                ws_id = str(payload.get("ws") or "")
                if not ws_id:
                    return
                if not _ws_control_auth_ok(device_id, ws_id, kind, payload):
                    return
                if kind == "ws:announce":
                    with _MEMBERS_LOCK:
                        self._hub_announce(hub, device_id, ws_id, payload)
                elif kind == "ws:revoke":
                    self._hub_revoke(hub, device_id, ws_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("hub ws %s handling failed: %s", kind, exc)

        hub.set_op_handler(op_handler)
        hub.set_ack_handler(ack_handler)
        if hasattr(hub, "set_ws_handler"):
            hub.set_ws_handler(ws_handler)
        if hasattr(hub, "set_connect_handler"):
            def _on_connect(dev):
                try:
                    self._ensure_announced(hub, dev)
                except Exception as exc:  # noqa: BLE001
                    log.warning("announce on connect %s failed: %s",
                                dev, exc)
                threading.Thread(
                    target=self._drain_connected_device,
                    args=(dev,), daemon=True).start()
            hub.set_connect_handler(_on_connect)

    def _drain_connected_device(self, device_id: str) -> None:
        """Drain every workspace tail owed to one freshly connected device."""
        device_id = str(device_id or "")
        if not device_id:
            return
        with self._lock:
            ws_ids = [
                ws_id for ws_id, entry in self._ws_lookup.items()
                if device_id in (entry.get("hosts") or ())
            ]
        for ws_id in ws_ids:
            try:
                w = self._hub_worker(device_id, ws_id)
                if w is not None:
                    _try_drain(w)
            except Exception as exc:  # noqa: BLE001 - one ws must not block the rest
                log.warning("ws %s: reconnect drain for device %s failed: %s",
                            ws_id, device_id, exc)

    def _ws_live(self, ws_id: str):
        """Fresh workspace.json read — never trust cached policy for
        security gates (klanker#146). Returns None when unknown."""
        try:
            from agents_workspace import Host

            host = Host.from_env()
            if not host.workspace_exists(ws_id):
                return None
            return host.workspace(ws_id)
        except Exception:  # noqa: BLE001
            return None

    def _ws_member(self, ws_id: str, device_id: str) -> bool:
        """Live ACL: syncable ws plus the compiled EffectiveDeviceSet."""
        ws = self._ws_live(ws_id)
        if ws is None:
            return False
        syncable = getattr(ws, "is_syncable", None)
        try:
            if callable(syncable) and not syncable():
                return False
        except Exception:  # noqa: BLE001
            return False
        try:
            from agents_workspace import Host

            from .ownership import compile_workspace_devices

            return str(device_id) in compile_workspace_devices(Host.from_env(), ws)
        except Exception:  # noqa: BLE001 - compiler failure closes the ACL
            return False

    def _notify_members(self, ws_id: str, *, skip: str = "") -> None:
        """Nudge every member worker of a ws to drain the hub tail —
        lazily spawning workers for members that have not talked yet.

        Each drain mints a hub-local batch_cursor — the only cursor a
        peer may ever ack."""
        with self._lock:
            entry = self._ws_lookup.get(ws_id) or {}
        workers = []
        for dev in sorted(entry.get("hosts") or ()):
            if dev == skip:
                continue
            w = self._hub_worker(dev, ws_id)
            if w is not None:
                workers.append(w)
        for w in workers:
            _try_drain(w)

    def _publish_revoke(self, hub, device_id: str, ws_id: str) -> None:
        """ws:revoke with delivery guarantee: an offline drop is
        remembered in _pending_revokes and retried on the device's next
        contact — a missed revoke is a silent ACL hole (klanker#155)."""
        rc = hub.publish(device_id, "ws:revoke",
                         _sign_ws_control_payload(
                             {"ws": ws_id,
                              "seq": self._next_policy_seq(ws_id)}))
        key = (device_id, ws_id)
        if rc is not None and rc < 0:
            self._pending_revokes.add(key)
        else:
            self._pending_revokes.discard(key)

    def _ensure_announced(self, hub, device_id: str) -> None:
        """Deliver owed ws:revokes, then publish ws:announce for every
        member ws the device has not heard of (or whose member set
        changed since). Called on each upstream contact — ws frames to
        offline devices are dropped, so the next contact is the delivery
        opportunity."""
        with self._lock:
            owed = sorted(w for d, w in self._pending_revokes
                          if d == device_id)
            lookup = dict(self._ws_lookup)
        for ws_id in owed:
            self._publish_revoke(hub, device_id, ws_id)
        for ws_id, entry in lookup.items():
            self._hub_announce_to(hub, device_id, ws_id, entry)

    def _hub_announce_to(self, hub, device_id: str, ws_id: str,
                         entry: dict) -> bool:
        """Fire-once-per-desired-state announce + backfill.

        The fingerprint covers the full ownership tuple — member set, label,
        sync policy AND one digest of the portable metadata blob — so a PATCH
        that only edits repos/default_host/execution/persona/isolation still
        wakes reconcile and re-announces (klanker#276).
        """
        hosts = frozenset(entry.get("hosts") or ())
        if device_id not in hosts:
            return False
        key = (device_id, ws_id)
        label, owner, origin = "", "", ""
        metadata = _workspace_metadata(None)
        policy = str(entry.get("policy") or "")
        try:
            ws = self._ws_live(ws_id)
            if ws is not None:
                label = str(getattr(ws, "label", "") or "")
                owner = str((getattr(ws, "execution", None) or {})
                            .get("owner") or "")
                origin = _origin_host_id(ws)
                policy = _effective_policy(ws)
                metadata = _workspace_metadata(ws)
        except Exception:  # noqa: BLE001
            pass
        if policy not in ("synced", "shared"):
            policy = "synced"
        fp = (hosts, label, policy, _metadata_fp(metadata))
        if _fp_parts(self._announce_sent.get(key)) == fp:
            return False
        payload = {
            "ws": ws_id, "label": label, "owner": owner,
            "sync_hosts": sorted(hosts), "sync_policy": policy,
            **_metadata_payload_fields(metadata),
            "seq": self._next_policy_seq(ws_id)}
        if origin:
            payload["origin_host_id"] = origin
        _sign_ws_control_payload(payload)
        rc = hub.publish(device_id, "ws:announce", payload)
        if rc is not None and rc < 0:
            return False  # offline: stays unmarked, connect handler retries
        self._announce_sent[key] = fp
        self._save_share_state()
        w = self._hub_worker(device_id, ws_id)
        if w is not None:
            _try_drain(w)
        return True

    def _hub_announce(self, hub, device_id: str, ws_id: str,
                      payload: dict) -> None:
        """ws-share announce upstream: provision the ws on the hub on
        first contact, merge the member set, forward the announce to
        newly added devices (plus full backfill), revoke removed ones.

        Announce carries the owner's FULL desired member set; owner and
        sender are always kept members so nobody locks themselves out.
        """
        if self._policy_stale(device_id, ws_id, payload):
            # a replayed announce must never resurrect removed members
            log.info("ws %s: stale announce from %s dropped",
                     ws_id, device_id)
            return
        from agents_workspace import Host

        host = Host.from_env()
        sender_role = _device_role(device_id)
        try:
            wire_meta = _payload_metadata(payload)
        except ValueError as exc:
            log.warning("ws %s: announce metadata rejected on hub: %s",
                        ws_id, exc)
            return
        tombstone = workspace_deleted_tombstone(host, ws_id)
        if tombstone:
            self._policy_mark_seen(device_id, ws_id, payload)
            log.warning(
                "ws %s: announce from %s rejected on hub — user deletion tombstone (%s)",
                ws_id, device_id, tombstone.get("source") or "local")
            return
        origin = str(payload.get("origin_host_id") or "").strip()
        fleet_snapshot = _owner_fleet_snapshot(host)
        negative = _owner_fleet_negative_ids(host, fleet_snapshot=fleet_snapshot)
        if device_id in negative or fleet_snapshot[2].get("projection_error"):
            log.warning("ws %s: ineligible announce sender %s", ws_id, device_id)
            return
        admitted = None
        exists = host.workspace_exists(ws_id)
        if exists:
            ws = host.workspace(ws_id)
            if getattr(ws, "sync_policy", "local") == "local":
                # local-only ws never joins the share graph — an inbound
                # announce can neither adopt nor widen it (klanker#146).
                log.warning(
                    "ws %s: announce for local-policy ws from %s dropped",
                    ws_id, device_id)
                return
            owner = str((getattr(ws, "execution", None) or {})
                        .get("owner") or "")
            if not owner:
                # Hijack guard: an existing workspace with no recorded
                # owner is never claimed over the wire. The hub-side
                # owner must `workspace share` explicitly (klanker#146).
                log.warning(
                    "ws %s: announce on unowned ws from %s dropped — "
                    "set an owner or share it explicitly", ws_id, device_id)
                return
            existing_members = set(getattr(ws, "sync_hosts", None) or ())
            if fleet_snapshot[0]:
                try:
                    from .ownership import compile_workspace_devices

                    admitted = compile_workspace_devices(host, ws, strict=False)
                except Exception:  # noqa: BLE001 - callers fail closed on empty proof
                    admitted = frozenset()
            if not _owner_announce_authorized(
                    host, device_id, sender_role, owner, existing_members,
                    ws_id=ws_id, fleet_snapshot=fleet_snapshot,
                    _admitted=admitted):
                log.warning(
                    "ws %s: announce from non-owner %s dropped",
                    ws_id, device_id)
                return
        else:
            if fleet_snapshot[0] and (sender_role != "host" or device_id not in fleet_snapshot[1]):
                log.warning("ws %s: provisioning requires an owner channel", ws_id)
                return
            ws = _create_workspace(
                host, ws_id, str(payload.get("label") or ws_id), origin,
                persona=(wire_meta or {}).get("default_persona") or "default",
                isolation=(wire_meta or {}).get("isolation") or "")
            provision_policy = _payload_policy(payload)
            owner = _always_on_host(host) or device_id
            if wire_meta is None:
                try:
                    host.update_workspace(
                        ws_id, sync_policy=provision_policy,
                        execution={"owner": owner, "failover": "none"})
                except (TypeError, ValueError):
                    pass  # older agents-workspace: owner unenforceable
            # Metadata-bearing frames defer the owner write to the single
            # desired-state update below: no transient failover=none write
            # precedes the owner's real failover/lease claim.
            ws = host.workspace(ws_id)
        ws = _stamp_origin(host, ws_id, ws, origin)
        if admitted is None and fleet_snapshot[0]:
            try:
                from .ownership import compile_workspace_devices

                admitted = compile_workspace_devices(host, ws, strict=False)
            except Exception:  # noqa: BLE001 - callers fail closed on empty proof
                admitted = frozenset()
        policy = _payload_policy(payload)
        with self._lock:
            entry = self._ws_lookup.get(ws_id)
            old_members = set((entry or {}).get("hosts") or ())
        offered = payload.get("sync_hosts")
        members = set(old_members if offered is None else
                      (str(d) for d in offered))
        with self._lock:
            known = _fp_parts(self._announce_sent.get((device_id, ws_id)))[0]
        if exists and known:
            # Someone who joined by invite after the sender last heard from
            # us is missing from its list because it cannot know them yet.
            # Only members the sender knew about can be removed by it.
            members |= existing_members - known
        members -= negative
        members.add(device_id)
        if owner:
            owner_member = _owner_member_channel(
                host, owner, ws_id=ws_id, fleet_snapshot=fleet_snapshot,
                _admitted=admitted)
            if owner_member:
                members.add(owner_member)
        policy = announced_policy(host, ws, policy, members)
        try:
            # label rides the same desired-state frame: a rename on the
            # owner re-announces through the hub instead of freezing the
            # old label on every peer (klanker#186). Empty/missing labels
            # never wipe — update_workspace only applies a non-empty one.
            base_kwargs = {
                "label": str(payload.get("label") or "") or None,
                "sync_hosts": sorted(members),
                "sync_policy": policy,
            }
            if wire_meta is not None:
                # execution.owner is never displaced by the wire triple:
                # owner stays the already-authorized hub owner (or the
                # first-contact provisioner) and sync carries only the
                # claim.  Leases/409 dispatch remain authoritative.
                ws = _update_wire_metadata(
                    host, ws_id, wire_meta,
                    owner=owner, base_kwargs=base_kwargs)
            else:
                ws = host.update_workspace(ws_id, **base_kwargs)
        except (TypeError, ValueError) as exc:
            log.warning("ws %s: announce member write failed: %s",
                        ws_id, exc)
            return
        new_hosts = frozenset(members)
        new_label = str(getattr(ws, "label", "") or "")
        meta_fp = _metadata_fp(_workspace_metadata(ws))
        with self._lock:
            self._ws_lookup[ws_id] = {
                "dir": ws.dir, "hosts": new_hosts,
                "label": new_label, "policy": policy, "meta": meta_fp}
        self._policy_mark_seen(device_id, ws_id, payload)
        # The hub's own browser tabs are local consumers too: a spoke-owned
        # rename/provisioning update must invalidate them immediately.
        _emit_local_event(
            "workspace.changed",
            {"action": "announce", "source": "sync"},
            workspace=ws_id)
        offered_set = None if offered is None else {
            str(d) for d in offered}
        # A device that was away still names the previous owner. It has to hear
        # who owns the workspace now, or both would run the same schedules.
        claimed = str(payload.get("owner") or "")
        if claimed and claimed != str((getattr(ws, "execution", None) or {}).get("owner") or ""):
            self._announce_sent.pop((device_id, ws_id), None)
            offered_set = None
        sender_exact = offered_set is not None and members == offered_set
        # Never echo a pure owner-originated desired-state frame back to
        # that owner when the hub added nothing. The echo used to carry a
        # fresh seq, so rapid local renames could be reverted by the older
        # in-flight label. The sender fingerprint still advances — without
        # the ws:announce frame — while its worker drains real data ops.
        for dev in sorted(members):
            entry = {"hosts": new_hosts, "policy": policy}
            if dev == device_id and sender_exact:
                self._announce_sent[(dev, ws_id)] = (
                    new_hosts, new_label, policy, meta_fp)
                w = self._hub_worker(dev, ws_id)
                if w is not None:
                    _try_drain(w)
                continue
            self._hub_announce_to(hub, dev, ws_id, entry)
        for dev in sorted(old_members - members):
            self._announce_sent.pop((dev, ws_id), None)
            self._publish_revoke(hub, dev, ws_id)
            self._evict_hub_worker(ws_id, dev)
        self._save_share_state()

    def _hub_revoke(self, hub, device_id: str, ws_id: str) -> None:
        """Upstream revoke = member self-leave. Owners cannot self-leave;
        shrinking the set goes through ws:announce."""
        ws = self._ws_live(ws_id)
        if ws is None or not self._ws_member(ws_id, device_id):
            return
        try:
            from agents_workspace import Host

            host = Host.from_env()
        except Exception:  # noqa: BLE001
            return
        owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
        if _execution_owner_device(host, owner, device_id, ws_id=ws_id):
            self._hub_owner_leave(hub, device_id, ws_id, ws)
            return
        try:
            from .ownership import compile_workspace_devices

            members = set(compile_workspace_devices(host, ws, strict=False))
        except Exception:  # noqa: BLE001 - membership uncertainty never rewrites ACLs
            log.warning("ws %s: revoke member compile failed", ws_id)
            return
        members.discard(device_id)
        try:
            host.update_workspace(
                ws_id, sync_hosts=sorted(members))
        except (TypeError, ValueError) as exc:
            log.warning("ws %s: revoke member write failed: %s", ws_id, exc)
            return
        with self._lock:
            entry = self._ws_lookup.get(ws_id)
            if entry is not None:
                entry["hosts"] = frozenset(members)
        self._announce_sent.pop((device_id, ws_id), None)
        self._evict_hub_worker(ws_id, device_id)
        self._publish_revoke(hub, device_id, ws_id)
        self._save_share_state()

    def _hub_owner_leave(self, hub, device_id: str, ws_id: str,
                         ws) -> None:
        """Owner self-leave: the upstream ws:revoke is the ONLY way an
        owner exits the share graph — the announce path always re-adds
        owner+sender, so blocking it here used to make owner unshare
        impossible (klanker w20b).

        Succession: the share survives when another remaining member is
        one of the operator's own paired ``host``/``client`` devices —
        ownership transfers deterministically (sorted first) and every
        remaining member is re-announced with the new ownership. Without
        an eligible successor the share dissolves: every member is
        revoked, the member set empties, but the departed owner stays
        recorded so a later re-share by the same owner passes the
        ownership check instead of dying on the unowned-ws hijack guard.
        """
        try:
            from agents_workspace import Host

            from .ownership import compile_workspace_devices

            host = Host.from_env()
            members = set(compile_workspace_devices(host, ws, strict=False))
        except Exception:  # noqa: BLE001 - membership uncertainty never rewrites ownership
            log.warning("ws %s: owner-leave member compile failed", ws_id)
            return
        members.discard(device_id)
        successors = sorted(
            d for d in members if _device_role(d) in ("host", "client"))
        exec_prev = dict(getattr(ws, "execution", None) or {})
        new_owner = successors[0] if successors else \
            str(exec_prev.get("owner") or device_id)
        keep = sorted(members) if successors else []
        try:
            host.update_workspace(
                ws_id, sync_hosts=keep,
                execution={**exec_prev, "owner": new_owner})
        except (TypeError, ValueError) as exc:
            log.warning("ws %s: owner-leave write failed: %s", ws_id, exc)
            return
        with self._lock:
            entry = self._ws_lookup.get(ws_id)
            if entry is not None:
                entry["hosts"] = frozenset(keep)
        self._announce_sent.pop((device_id, ws_id), None)
        self._evict_hub_worker(ws_id, device_id)
        self._publish_revoke(hub, device_id, ws_id)
        if successors:
            log.info("ws %s: owner %s left — ownership transferred to %s",
                     ws_id, device_id, new_owner)
            # force a fresh announce carrying the new owner: the
            # (member-set, label) fingerprint alone would not resend.
            for dev in sorted(members):
                self._announce_sent.pop((dev, ws_id), None)
                self._hub_announce_to(
                    hub, dev, ws_id, {"hosts": frozenset(members)})
        else:
            log.info("ws %s: owner %s left without successor — "
                     "share dissolved", ws_id, device_id)
            for dev in sorted(members):
                self._announce_sent.pop((dev, ws_id), None)
                self._publish_revoke(hub, dev, ws_id)
                self._evict_hub_worker(ws_id, dev)
        self._save_share_state()

    def _evict_hub_worker(self, ws_id: str, device_id: str) -> None:
        with self._lock:
            w = self._hub_workers.pop((ws_id, device_id), None)
        if w is not None:
            w.close()

    def _hub_worker(self, device_id: str, ws_id: str) -> WsSync | None:
        """Member-gated lazy worker. Non-members never get a worker —
        without one there is nothing to ingest into or drain from."""
        if not self._ws_member(ws_id, device_id):
            return None
        with self._lock:
            entry = self._ws_lookup.get(ws_id)
            if entry is None or self._hub is None:
                return None
            ws_dir = entry["dir"]
            key = (ws_id, device_id)
            w = self._hub_workers.get(key)
            if w is None:
                hub = self._hub
                w = WsSync(
                    ws_id, ws_dir, self._hub_node, device_id,
                    lambda kind, p: hub.publish(device_id, kind, p),
                    local_node=self.local_node(),
                    book=self._book_for(ws_dir),
                    peer_node=self._device_host(device_id),
                    forward_events=True,
                    scrub_authorizer=_sender_scrub_authorizer(device_id, ws_id),
                    is_hub=True,
                )
                self._hub_workers[key] = w
                # klanker#339: seed fleet pubkey directory before first fan-out
                # so spokes receive trusted signers ahead of peer ops.
                try:
                    from .oplog_auth import publish_fleet_keys

                    members = set(entry.get("hosts") or ())
                    with w._db:
                        publish_fleet_keys(
                            w.conn, ws_members=members, node=w.local_node)
                except Exception:  # noqa: BLE001 - best-effort on keyless hosts
                    log.debug("ws %s: fleet_key publish on worker create skipped",
                              ws_id, exc_info=True)
            return w

    @staticmethod
    def _device_host(device_id: str) -> str:
        """device_id -> paired host_id (devices.json). Used to suppress
        echoing the peer's own proj@/bind@/import@ origins back at it."""
        try:
            from agents_relay.devices import list_public

            for row in list_public():
                if row.get("id") == device_id:
                    return str(row.get("host_id") or "")
        except Exception:  # noqa: BLE001
            pass
        return ""

    # -- periodic drain -------------------------------------------------

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        # event-driven sync: store.changed/persona.changed events (local
        # in-process writes through the serve HTTP surface) wake the tick —
        # debounced inside _run (klanker#146).
        try:
            from agents_relay import events as _ev

            self._ev_sub = _ev.subscribe(tag="wssync")
            self._ev_thread = threading.Thread(
                target=self._event_run, daemon=True)
            self._ev_thread.start()
        except Exception:  # noqa: BLE001 - no relay events wired
            pass

    def _event_run(self) -> None:
        sub = self._ev_sub
        while sub is not None and not self._stop.is_set():
            try:
                item = sub.queue.get(timeout=1.0)
            except Exception:  # noqa: BLE001 - empty queue poll
                continue
            if item is None:
                return
            kind = str(item.get("kind") or "")
            if kind in ("store.changed", "persona.changed",
                        "inbox.changed", "workspace.changed"):
                # Sync-originated echoes (on_op/ws-frame fan-out,
                # klanker#184/#186) must NOT wake the tick — the ingest
                # needs no re-drain, and waking on our own echo would
                # drain-loop every batch. Local workspace patches do wake:
                # a pure label-only PATCH must re-announce within the
                # debounce window instead of waiting out TICK_SEC.
                if (item.get("payload") or {}).get("source") != "sync":
                    self._dirty.set()

    def stop(self) -> None:
        self._stop.set()
        self._dirty.set()  # wake the tick loop immediately
        sub = self._ev_sub
        if sub is not None:
            try:
                from agents_relay import events as _ev

                _ev.unsubscribe(sub)
            except Exception:  # noqa: BLE001
                pass
            self._ev_sub = None

    def _run(self) -> None:
        while not self._stop.is_set():
            woke = self._dirty.wait(TICK_SEC)
            if self._stop.is_set():
                break
            if woke:
                # debounce: burst writes collapse into one drain (<=200ms)
                self._dirty.clear()
                time.sleep(min(WAKE_DEBOUNCE_SEC, TICK_SEC))
                self._dirty.clear()
            self.tick()

    def tick(self) -> None:
        """Project new trace messages once per ws dir, then drain all."""
        try:
            self._reconcile_shares()
        except Exception as exc:  # noqa: BLE001
            # A failed reconcile leaves stale workers live — draining
            # them would keep pushing ops for ws that should have been
            # retired (klanker#155). Skip drains; projections stay local
            # and are safe to retry on the next tick.
            log.warning("ws share reconcile failed: %s", exc)
            return
        workers = self._workers()
        projected: set[str] = set()
        for w in workers:
            key = str(Path(w.ws_dir).resolve())
            if key in projected:
                continue  # several links share one store.db: project once
            projected.add(key)
            try:
                self._project_msgs(w)
            except Exception as exc:  # noqa: BLE001
                log.warning("ws %s: msg projection failed: %s", w.ws_id, exc)
        for w in workers:
            try:
                w.settle_takeovers()
            except Exception as exc:  # noqa: BLE001 - next tick retries
                log.warning("ws %s: takeover settling failed: %s",
                            w.ws_id, exc)
        drain_workers = list(workers)
        if len(drain_workers) > 1:
            with concurrent.futures.ThreadPoolExecutor(
                    max_workers=min(4, len(drain_workers)),
                    thread_name_prefix="ws-drain") as pool:
                list(pool.map(_try_drain, drain_workers))
        else:
            for w in drain_workers:
                _try_drain(w)

    def _reconcile_shares(self) -> None:
        """Diff the local ws registry against live sync state (klanker#145
        R3): `klanker ws share/unshare` only edits workspace.json — this
        loop emits announce/revoke frames for member-set changes, spawns
        workers for newly synced ws, retires workers for ws that went
        local. Desired-state reconciliation; self-heals after disconnect."""
        # Attach first, then apply any collision the user explicitly
        # opted into. The registry scan must happen AFTER that mutation —
        # scanning first would see the ws as still local and immediately
        # retire the worker the adoption just spawned.
        self._attach_new_hubs()
        self._adopt_ready_collisions()
        try:
            from .ownership import reconcile_user_wide_state

            stats = reconcile_user_wide_state(node=self.local_node())
            if stats.get("changed"):
                self._dirty.set()
        except Exception as exc:  # noqa: BLE001 - ownership reconcile retries next tick
            log.warning("ownership reconcile failed: %s", exc)
        try:
            from agents_workspace import Host

            from .wsprivacy import settle_own_workspaces

            with _MEMBERS_LOCK:
                settle_own_workspaces(Host.from_env())
        except Exception as exc:  # noqa: BLE001 - workspaces stay shared, next tick retries
            log.warning("ws privacy settle failed: %s", exc)
        try:
            fresh_all = sync_workspaces()
        except Exception as exc:  # noqa: BLE001
            log.warning("ws reconcile: registry scan failed: %s", exc)
            return
        with self._lock:
            excluded = set(self._excluded_workspaces)
        try:
            from agents_workspace import Host

            from .ownership import local_discovery_exclusions

            local_exclusions = local_discovery_exclusions(Host.from_env())
        except Exception:  # noqa: BLE001 - unknown local config never opens a worker
            local_exclusions = {"*"}
        if "*" in local_exclusions:
            fresh = {}
        else:
            excluded.update(local_exclusions)
            fresh = {ws_id: entry for ws_id, entry in fresh_all.items()
                     if ws_id not in excluded}
        state_changed = False

        # spoke role: announce member-set changes; retire gone-local ws
        with self._lock:
            clients = dict(self._clients)
            cws = {h: list(v) for h, v in self._client_workers.items()}
        for hub_id, client in clients.items():
            workers = cws.get(hub_id, [])
            known = {w.ws_id for w in workers}
            for w in list(workers):
                if w.ws_id in excluded:
                    # Migration quarantine is not a policy revocation — retire
                    # the worker locally and emit nothing on the wire.
                    with self._lock:
                        if w in self._client_workers.get(hub_id, []):
                            self._client_workers[hub_id].remove(w)
                    w.close()
                    continue
                if w.ws_id in fresh:
                    # Archive/restore moves the same logical workspace between
                    # <host>/workspaces/<id> and .trash. That is not a revoke;
                    # retire only the path-stale worker so the spawn pass below
                    # recreates it against the moved store (klanker#268).
                    try:
                        desired_dir = Path(fresh[w.ws_id]["dir"])
                        if Path(w.ws_dir) != desired_dir:
                            with self._lock:
                                if w in self._client_workers.get(hub_id, []):
                                    self._client_workers[hub_id].remove(w)
                            w.close()
                    except Exception:  # noqa: BLE001
                        pass
                    continue
                try:
                    client.send("ws:revoke", _sign_ws_control_payload({
                        "ws": w.ws_id,
                        "seq": self._next_policy_seq(w.ws_id)}))
                except Exception as exc:  # noqa: BLE001
                    log.warning(
                        "ws %s: revoke send failed: %s", w.ws_id, exc)
                with self._lock:
                    if w in self._client_workers.get(hub_id, []):
                        self._client_workers[hub_id].remove(w)
                self._share_state.pop(("spoke", hub_id, w.ws_id), None)
                state_changed = True
                w.close()
            for ws_id, entry in fresh.items():
                hosts = frozenset(entry.get("hosts") or ())
                label = str(entry.get("label") or "")
                policy = str(entry.get("policy") or "synced")
                metadata = entry.get("metadata")
                if not isinstance(metadata, Mapping):
                    metadata = _workspace_metadata(None)
                meta_fp = _metadata_fp(metadata)
                key = ("spoke", hub_id, ws_id)
                prev = self._share_state.get(key)
                # fingerprint = (member-set, label, policy, metadata-blob):
                # a metadata-only PATCH must upstream a fresh announce or the
                # hub/peers never see the new desired state (klanker#276).
                changed = key not in self._share_state or \
                    _fp_parts(prev) != (hosts, label, policy, meta_fp)
                if changed:
                    state_changed = True
                    try:
                        # send first, mark after — marking before a failed
                        # send silently eats the member-set update
                        # (klanker#155)
                        payload = {
                            "ws": ws_id,
                            "label": str(entry.get("label") or ""),
                            "owner": str(getattr(client, "device_id", "")
                                         or ""),
                            "sync_hosts": sorted(hosts),
                            "sync_policy": policy,
                            **_metadata_payload_fields(metadata),
                            "seq": self._next_policy_seq(ws_id)}
                        origin = str(entry.get("origin_host_id") or "")
                        if origin:
                            payload["origin_host_id"] = origin
                        client.send(
                            "ws:announce", _sign_ws_control_payload(payload))
                    except Exception as exc:  # noqa: BLE001
                        log.warning(
                            "ws %s: announce send failed: %s", ws_id, exc)
                        continue
                    self._share_state[key] = (hosts, label, policy, meta_fp)
                if ws_id not in known:
                    peer = str(getattr(client, "hub_id", "") or "hub")
                    w = WsSync(
                        ws_id, entry["dir"], client.device_id, peer,
                        lambda k, p, c=client: c.send(k, p),
                        origin_only=True, local_node=self.local_node(),
                        book=self._book_for(entry["dir"]))
                    with self._lock:
                        self._client_workers.setdefault(
                            hub_id, []).append(w)
                    self._heal_client_worker_key(client, w)
                    _try_drain(w)

        # hub role: registry edits on the hub host fan out the same way
        hub = self._hub
        if hub is None:
            if state_changed:
                self._save_share_state()
            return
        # revoked devices: workers + pending announces die with the
        # registration — the device id can never come back (klanker#146)
        alive = None
        try:
            from agents_relay.devices import list_public

            alive = {r["id"] for r in list_public()}
        except Exception:  # noqa: BLE001
            pass
        if alive is not None:
            with self._lock:
                dead = [k for k in self._hub_workers if k[1] not in alive]
            for (wid, dev) in dead:
                self._evict_hub_worker(wid, dev)
                self._announce_sent.pop((dev, wid), None)
        with self._lock:
            lookup = dict(self._ws_lookup)
        for ws_id, entry in lookup.items():
            if ws_id in excluded:
                # Leave lookup state untouched. Treating quarantine as
                # "went local" here would publish revokes to every member.
                continue
            old = set(entry.get("hosts") or ())
            f = fresh.get(ws_id)
            if f is not None:
                try:
                    desired_dir = Path(f["dir"])
                    if Path(entry.get("dir") or "") != desired_dir:
                        # Path-only lifecycle move: workers bound to the old
                        # store path must die, but membership/announce state
                        # is unchanged and no revoke is emitted.
                        for dev in sorted(old):
                            self._evict_hub_worker(ws_id, dev)
                        entry["dir"] = desired_dir
                        with self._lock:
                            self._ws_lookup[ws_id] = entry
                except Exception:  # noqa: BLE001
                    pass
            if f is None:
                # went local / deleted on this host: revoke every member
                with self._lock:
                    self._ws_lookup.pop(ws_id, None)
                for dev in sorted(old):
                    self._announce_sent.pop((dev, ws_id), None)
                    self._publish_revoke(hub, dev, ws_id)
                    self._evict_hub_worker(ws_id, dev)
                state_changed = True
                continue
            new = set(f.get("hosts") or ())
            new_label = str(f.get("label") or "")
            new_policy = str(f.get("policy") or "synced")
            new_metadata = f.get("metadata")
            if not isinstance(new_metadata, Mapping):
                new_metadata = _workspace_metadata(None)
            new_meta_fp = _metadata_fp(new_metadata)
            # member-set, label, policy AND the metadata blob are desired
            # state — a metadata-only PATCH must re-publish the announce or
            # spokes keep the frozen old state (klanker#186/#276).
            if (old == new and str(entry.get("label") or "") == new_label
                    and str(entry.get("policy") or "") == new_policy
                    and str(entry.get("meta") or "") == new_meta_fp):
                continue
            state_changed = True
            with self._lock:
                self._ws_lookup[ws_id] = {
                    "dir": f["dir"], "hosts": frozenset(new),
                    "label": new_label, "policy": new_policy,
                    "meta": new_meta_fp}
            payload = {"ws": ws_id,
                       "label": new_label,
                       "owner": str(self._ws_owner(ws_id) or ""),
                       "sync_hosts": sorted(new),
                       "sync_policy": new_policy,
                       **_metadata_payload_fields(new_metadata),
                       "seq": self._next_policy_seq(ws_id)}
            live = self._ws_live(ws_id)
            if live is not None:
                _payload_with_origin(payload, live)
            _sign_ws_control_payload(payload)
            for dev in sorted(new):
                self._announce_sent.pop((dev, ws_id), None)
                rc = hub.publish(dev, "ws:announce", payload)
                if rc is not None and rc < 0:
                    # offline: stays unmarked — the next contact replays
                    # the announce via _ensure_announced (klanker#155)
                    continue
                self._announce_sent[(dev, ws_id)] = (
                    frozenset(new), new_label, new_policy, new_meta_fp)
                if dev not in old:
                    w = self._hub_worker(dev, ws_id)
                    if w is not None:
                        _try_drain(w)
            for dev in sorted(old - new):
                self._announce_sent.pop((dev, ws_id), None)
                self._publish_revoke(hub, dev, ws_id)
                self._evict_hub_worker(ws_id, dev)
        for ws_id, f in fresh.items():
            if ws_id not in lookup:
                metadata = f.get("metadata")
                if not isinstance(metadata, Mapping):
                    metadata = _workspace_metadata(None)
                entry = {"dir": f["dir"],
                         "hosts": frozenset(f.get("hosts") or ()),
                         "label": str(f.get("label") or ""),
                         "policy": str(f.get("policy") or "synced"),
                         "meta": _metadata_fp(metadata)}
                with self._lock:
                    self._ws_lookup[ws_id] = entry
                # newly discovered ws: announce to every member —
                # offline devices pick it up on their next contact via
                # _ensure_announced (klanker#145)
                for dev in sorted(entry["hosts"]):
                    self._hub_announce_to(hub, dev, ws_id, entry)
        # periodic sweep: closes the connect-before-discovery race —
        # a device that linked up before the ws was discovered still
        # gets its announce on the next tick
        with self._lock:
            connected_lookup = dict(self._ws_lookup)
        for dev in hub.connected_devices():
            self._ensure_announced(hub, dev)
            for ws_id, entry in connected_lookup.items():
                if dev in (entry.get("hosts") or ()):
                    self._hub_worker(dev, ws_id)
        # worker eviction on live membership: a device may have lost
        # access via a policy edit that kept the ws entry identical
        with self._lock:
            pairs = list(self._hub_workers)
        for (wid, dev) in pairs:
            if not self._ws_member(wid, dev):
                self._evict_hub_worker(wid, dev)
        if state_changed:
            self._save_share_state()

    def _attach_new_hubs(self) -> None:
        """hubs.json rows that appeared after serve boot (e.g. a fresh
        `workspace join`) get a live ChannelClient + all registered
        client hooks — no serve restart needed (klanker#147).

        Pairing and the sync tick call this at the same moment. Two clients
        for one hub kick each other off the stream forever and lose frames,
        so only one caller attaches at a time."""
        with self._attach_lock:
            self._attach_new_hubs_locked()

    def _attach_new_hubs_locked(self) -> None:
        try:
            from agents_relay import channel_client as _cc

            hubs = _cc._load_hubs()
        except Exception:  # noqa: BLE001
            return
        with self._lock:
            missing = [h for h in hubs
                       if h not in self._clients
                       and h not in self._dead_hubs]
        for hub_id in missing:
            try:
                c = _cc.ChannelClient(hub_id)
                for hook in list(getattr(_cc, "CLIENT_HOOKS", [])):
                    try:
                        hook(c)
                    except Exception as exc:  # noqa: BLE001
                        log.warning(
                            "hub %s client hook failed: %s", hub_id, exc)
                threading.Thread(target=c.run_forever, daemon=True).start()
                with self._lock:
                    self._clients[hub_id] = c
                log.info("hub channel attached live: %s", hub_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("hub channel %s attach failed: %s", hub_id, exc)

    def _ws_owner(self, ws_id: str) -> str:
        try:
            from agents_workspace import Host
            ws = Host.from_env().workspace(ws_id)
            return str((getattr(ws, "execution", None) or {}).get("owner")
                       or "")
        except Exception:  # noqa: BLE001
            return ""

    def _workers(self) -> list[WsSync]:
        with self._lock:
            out = [w for ws in self._client_workers.values() for w in ws]
            out.extend(self._hub_workers.values())
            return out

    def covers(self, ws_id: str) -> bool:
        return any(w.ws_id == ws_id for w in self._workers())

    def _project_msgs(self, w: WsSync) -> None:
        """Fold trace message lines appended since the last tick into
        msg:* datoms (incremental byte cursor, no full rescan), live memory
        writes into mem:* datoms, persona manifests into persona:* datoms,
        and persona inbox tasks into inbox:* blob datoms (files -> store
        legs; generated projections never feed back). Artifact payload bytes
        are deliberately outside this path: only their small index rows are
        projected here; bodies remain fetch-on-demand (klanker#278)."""
        from agents_workspace import Host

        from .artifactsync import project_artifacts
        from .inboxsync import project_inbox
        from .migrate import (
            project_memory, project_personas, render_memory_projection,
        )
        from .msgsync import project_traces
        from .ufilesync import project_workspace_ufiles, render_workspace_ufiles
        from .usermigrate import project_workspace_memory

        with w._db:
            if getattr(w, "_is_hub", False):
                from .oplog_auth import publish_fleet_keys

                with self._lock:
                    entry = self._ws_lookup.get(w.ws_id) or {}
                    members = set(entry.get("hosts") or ())
                publish_fleet_keys(
                    w.conn, ws_members=members, node=w.local_node)
            project_traces(w.conn, w.ws_dir, node=w.local_node, ws_id=w.ws_id)
            try:
                host = Host.from_env()
                ws = host.workspace(w.ws_id)
            except Exception:  # noqa: BLE001 - without its host only plain notes sync
                project_memory(w.conn, w.ws_dir, node=w.local_node)
            else:
                project_workspace_memory(w.conn, host, ws, node=w.local_node)
            project_personas(w.conn, w.ws_dir, node=w.local_node)
            project_inbox(w.conn, w.ws_dir, node=w.local_node)
            project_workspace_ufiles(w.conn, w.ws_dir, node=w.local_node)
            project_artifacts(w.conn, w.ws_dir, node=w.local_node)
            # store -> files leg: materialize synced mem:* datoms (incl.
            # retractions from peers' deleted files) under
            # memory/projection/ every tick (klanker#155).  ufile:* gets the
            # analogous generated overlay for rules/skills/schedules; persona
            # inbox files deliberately remain write-only sources (#275).
            render_memory_projection(w.conn, w.ws_dir)
            render_workspace_ufiles(w.conn, w.ws_dir)


def _archived_workspace_objects() -> list:
    """Newest archived object per workspace id, preserving ownership fields.

    Archived workspaces intentionally remain in desired sync state: their
    lifecycle datoms must keep flowing while the directory lives under
    ``workspaces/.trash`` or a restore transition could never converge back
    onto peers (klanker#268).
    """
    try:
        from agents_workspace import Host, Workspace
        from agents_workspace.workspace import _ownership_from_meta
    except Exception:  # noqa: BLE001
        return []
    try:
        host = Host.from_env()
        rows = host.list_archived_workspaces()
    except Exception:  # noqa: BLE001
        return []
    out = []
    seen = set()
    for row in rows:
        ws_id = str(row.get("id") or "").strip()
        if not ws_id or ws_id in seen:
            continue
        root = Path(str(row.get("dir") or ""))
        meta = _read_json(root / "workspace.json")
        try:
            ws = Workspace(
                host=host,
                dir=root,
                workdir=root / "work",
                id=ws_id,
                label=str(meta.get("label") or row.get("label") or ""),
                default_persona=str(meta.get("default_persona") or "default"),
                parent_workspace=str(meta.get("parent_workspace") or ""),
                isolation=str(meta.get("isolation") or ""),
                image=str(meta.get("image") or ""),
                origin_host_id=str(meta.get("origin_host_id") or row.get("origin_host_id") or ""),
                **_ownership_from_meta(meta),
                apply_overrides=False,
            )
        except Exception:  # noqa: BLE001 - malformed archive fails closed/local
            continue
        seen.add(ws_id)
        out.append(ws)
    return out


def sync_workspaces() -> dict:
    """ws_id -> desired sync state for emittable ws.

    `is_syncable()` (sync_policy synced/shared) gates the wire entirely:
    local workspaces get no workers, no ingest, no fan-out (ws#43/#44).
    `sync_hosts` is THE member set (klanker#145): it gates BOTH hub
    fan-out and inbound writes — and ``frozenset()`` means CLOSED.
    There is no open-herd mode: every member device must be listed
    explicitly (klanker#146). Entries are hub channel device ids (the
    id this hub minted at pairing, `/v1/hub/devices`), compared against
    `hub.connected_devices()` -- not Host.host_id() values.

    Each row also carries the canonical portable metadata blob used by
    ws:announce fingerprints (klanker#276). It is deliberately a blob —
    never per-field reconcile state — because the metadata is small and
    mutable together.
    """
    from agents_workspace import Workspace

    out = {}
    active_workspaces = list(Workspace.list_all())
    archived_candidates: dict[str, list] = {}
    for ws in _archived_workspace_objects():
        archived_candidates.setdefault(str(ws.id), []).append(ws)
    archived_by_id = {}
    if archived_candidates:
        from .ws_lifecycle import read_workspace_lifecycle_file

        def truth(ws_obj) -> tuple[dict, str]:
            try:
                return read_workspace_lifecycle_file(Path(ws_obj.dir), str(ws_obj.id))
            except Exception:  # noqa: BLE001
                return {}, ""

        for ws in list(active_workspaces):
            ws_id = str(ws.id)
            candidates = archived_candidates.get(ws_id) or []
            if not candidates:
                continue
            best = max(candidates, key=lambda row: (
                truth(row)[1], str(getattr(row, "archived_at", "") or ""), str(row.dir)))
            active_state, active_ord = truth(ws)
            archive_state, archive_ord = truth(best)
            if archive_state and (not active_state or archive_ord > active_ord):
                # The archive carries newer lifecycle truth than a recreated
                # active shell. Desired state must follow that truth rather
                # than silently re-announcing the blank shell.
                archived_by_id[ws_id] = best
                active_workspaces.remove(ws)
            # Otherwise the active copy is a real restore/newer truth and the
            # stranded archive stays off the desired-state wire.
        active_ids = {str(ws.id) for ws in active_workspaces}
        for ws_id, candidates in archived_candidates.items():
            if ws_id in active_ids or ws_id in archived_by_id:
                continue
            archived_by_id[ws_id] = max(candidates, key=lambda row: (
                truth(row)[1], str(getattr(row, "archived_at", "") or ""), str(row.dir)))
    else:
        active_ids = {str(ws.id) for ws in active_workspaces}
        for ws in _archived_workspace_objects():
            if str(ws.id) not in active_ids and str(ws.id) not in archived_by_id:
                archived_by_id[str(ws.id)] = ws
    for ws in [*active_workspaces, *archived_by_id.values()]:
        syncable = getattr(ws, "is_syncable", None)
        if callable(syncable):
            if not syncable():
                continue
        elif getattr(ws, "sync_policy", "local") \
                not in ("synced", "shared"):
            # fail closed: a ws whose policy field is missing/unknown is
            # local — never wire-synced by default (klanker#155)
            continue
        hosts = getattr(ws, "sync_hosts", None) or ()
        try:
            from agents_workspace import Host

            from .ownership import compile_workspace_devices

            hosts = compile_workspace_devices(Host.from_env(), ws)
        except Exception:  # noqa: BLE001 - compilation uncertainty closes fan-out
            hosts = frozenset()
        out[str(ws.id)] = {
            "dir": ws.dir,
            "hosts": frozenset(str(h) for h in hosts),
            "label": str(getattr(ws, "label", "") or ""),
            "origin_host_id": _origin_host_id(ws),
            "policy": _effective_policy(ws),
            "metadata": _workspace_metadata(ws),
            "archived": str(ws.id) in archived_by_id,
        }
    return out


def _execution_lease_sec(ws_id: str) -> float:
    """ws.execution.lease_sec for the relay lease ttl hook (klanker#148)."""
    try:
        from agents_workspace import Host

        ws = Host.from_env().workspace(ws_id)
        return float(
            (getattr(ws, "execution", None) or {}).get("lease_sec") or 0)
    except Exception:  # noqa: BLE001
        return 0.0


def _own_hub_device_ids() -> set[str]:
    """Channel device ids this host owns across paired hubs."""
    try:
        from agents_workspace import Host

        p = Host.from_env().clients / "hubs.json"
        rows = (json.loads(p.read_text(encoding="utf-8")) or {}).get("hubs") or {}
        return {str(r.get("device_id") or "") for r in rows.values()
                if r.get("device_id")}
    except (OSError, json.JSONDecodeError):
        return set()


class _WorkerGate:
    """Per-worker drain and backlog state, shared by both sync planes."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.draining = self.again = False
        self.pending_key: tuple | None = None
        self.pending = 0


def _gate(worker) -> _WorkerGate:
    return worker.__dict__.setdefault("_sync_gate", _WorkerGate())


def drain_coalesced(worker, drain_once) -> None:
    """Run ``drain_once`` for one worker, never twice at the same time.

    Every incoming op, ack and tick asks for a drain. Waiting for a running
    one parks a request thread per caller, and all of them then repeat the
    same work. A caller that finds a drain running leaves a note instead and
    the running one goes round again, so no tail is ever missed.
    """
    gate = _gate(worker)
    with gate.lock:
        if gate.draining:
            gate.again = True
            return
        gate.draining = True
    while True:
        try:
            drain_once(worker)
        except BaseException:
            with gate.lock:
                gate.draining = gate.again = False
            raise
        with gate.lock:
            if not gate.again:
                gate.draining = False
                return
            gate.again = False


def count_pending_ops(worker, count_rows) -> int:
    """Backlog of one worker without ever waiting for a running drain.

    The count feeds status dots and ``/v1/workspaces``; it must not make the
    app wait for a sync that is busy, so a busy store answers with the last
    known number. An unchanged log is not read again.
    """
    gate = _gate(worker)
    if not worker._db.acquire(blocking=False):
        return gate.pending
    try:
        acked = int(worker.book.acked(worker.peer) or 0)
        head = worker.conn.execute("SELECT COALESCE(MAX(id), 0) FROM tx").fetchone()[0]
        if gate.pending_key != (acked, head):
            gate.pending = count_rows(acked)
            gate.pending_key = (acked, head)
        return gate.pending
    finally:
        worker._db.release()


def _hub_device_connected(hub, device_id: str) -> bool:
    """False only when the hub knows the device has no stream."""
    fn = getattr(hub, "connected_devices", None)
    return not callable(fn) or str(device_id) in set(fn())


def _try_drain(w: WsSync) -> None:
    rt = _runtime()
    if rt is not None and rt.hub_peer_offline(w):
        # The hub drops frames to a device without a stream, so building them
        # (a full snapshot for a device that never acked) is pure waste. The
        # connect handler drains this worker when the device comes back.
        rt._observe_worker(w)
        return
    drain_coalesced(w, _drain_once)


def _drain_once(w: WsSync) -> None:
    error = ""
    rc = None
    try:
        rc = w.drain()
    except Exception as exc:  # noqa: BLE001
        error = str(exc)
        log.warning("ws %s: drain failed: %s", w.ws_id, exc)
    if rc == -1 and not error:
        error = "sync halted behind compaction floor (snapshot required)"
    try:
        w.drain_events()
    except Exception as exc:  # noqa: BLE001
        error = error or str(exc)
        log.warning("ws %s: trace-event drain failed: %s", w.ws_id, exc)
    try:
        rt = _runtime()
        if rt is not None:
            rt._observe_worker(w, error=error)
    except Exception:  # noqa: BLE001 - telemetry never breaks sync
        pass


def _fanout(workers, payload: dict, method: str) -> None:
    ws_id = payload.get("ws") or ""
    for w in tuple(workers):
        if w.ws_id == ws_id:
            getattr(w, method)(payload)


def _fanout_safe(workers, payload: dict, method: str) -> None:
    """Same routing as _fanout, but a bad frame can never kill the
    channel reader thread it runs on (klanker#146)."""
    ws_id = payload.get("ws") or ""
    for w in tuple(workers):
        if w.ws_id != ws_id:
            continue
        try:
            getattr(w, method)(payload)
        except Exception as exc:  # noqa: BLE001
            log.warning("ws %s: %s failed: %s", ws_id, method, exc)


# -- approval mirroring (klanker#148) ---------------------------------------
#
# Pending approvals are host-local files; in a shared ws the operator may
# be watching ANY member's UI. A turn executing on a spoke mirrors its
# pending asks upstream as ``approval-req``; the hub keeps a local mirror
# record (so its own /v1/approvals surface shows them) and fans out to
# ws members. Decisions ride back as ``approval-res`` — the origin's own
# wait_for_decision unblocks, and mirrors learn the terminal state.
# All applies are idempotent by approval id; mirror-apply suppresses the
# outbound hook so a mirror can never echo itself forever.

def approval_mirror_pending(record: dict) -> None:
    """approvals.on_pending_fn: fan a local pending ask to ws members.

    Spoke -> upstream via every channel client; hub -> publish to ws
    member devices. The origin device id rides inside ``request`` as
    ``__device`` so the decision can be routed back.
    """
    try:
        from agents_relay.channel_client import _load_hubs

        rows = _load_hubs()
    except Exception:  # noqa: BLE001
        rows = {}
    req = dict(record.get("request") or {})
    ws_id = str(record.get("workspace") or req.get("workspace") or "")
    if rows:
        own = next(iter(rows.values()), {}).get("device_id") or ""
        req["__device"] = str(own)
        payload = {"id": str(record.get("id") or ""), "ws": ws_id,
                   "request": req}
        _send_upstream("approval-req", payload)
        return
    # hub side: publish to the ws member devices directly
    try:
        from agents_relay.channel import hub as _hub

        req["__device"] = ""
        for dev in _ws_member_ids(ws_id):
            _hub().publish(dev, "approval-req",
                           {"id": str(record.get("id") or ""),
                            "ws": ws_id, "request": req})
    except Exception:  # noqa: BLE001
        pass


def approval_mirror_decided(record: dict) -> None:
    """approvals.on_decided_fn: relay a terminal decision.

    A record mirrored FROM another device carries ``request.__device`` —
    the res goes back there (hub publish or spoke upstream). A decision
    on a locally-created record fans out to ws members so their mirror
    copies close too.
    """
    req = dict(record.get("request") or {})
    target = str(req.get("__device") or "")
    payload = {"id": str(record.get("id") or ""),
               "status": str(record.get("status") or ""),
               "note": str(record.get("note") or ""),
               "device": target,
               "ws": str(record.get("workspace")
                         or req.get("workspace") or "")}
    try:
        from agents_relay.channel_client import _load_hubs

        rows = _load_hubs()
    except Exception:  # noqa: BLE001
        rows = {}
    if rows:
        _send_upstream("approval-res", payload)
        return
    try:
        from agents_relay.channel import hub as _hub

        if target:
            _hub().publish(target, "approval-res", payload)
        else:
            for dev in _ws_member_ids(payload["ws"]):
                _hub().publish(dev, "approval-res", payload)
    except Exception:  # noqa: BLE001
        pass


def _ws_allows_device(ws_id: str, device_id: str) -> bool:
    """Live ACL for inbound approval frames (klanker#155): only ws
    members may inject approval state into this host."""
    if not ws_id or not device_id:
        return not device_id  # unscoped frames need no ACL; unauthed
        # senders without a ws get nothing either way
    try:
        from agents_workspace import Host

        ws = Host.from_env().workspace(ws_id)
    except Exception:  # noqa: BLE001
        return False
    try:
        syncable = getattr(ws, "is_syncable", None)
        if callable(syncable) and not syncable():
            return False
    except Exception:  # noqa: BLE001
        return False
    try:
        from agents_workspace import Host

        from .ownership import compile_workspace_devices

        return device_id in compile_workspace_devices(Host.from_env(), ws, strict=False)
    except Exception:  # noqa: BLE001 - compiler failure closes approval injection
        return False


def approval_apply(kind: str, payload: dict, device_id: str = "") -> None:
    """Inbound approval frame — hub ws-handler AND spoke client hook.

    ``approval-req``: keep a local mirror record (suppressed hooks —
    never echo). ``approval-res``: apply the terminal decision locally;
    on the hub the mirror is updated AND the res is forwarded to the
    origin device named in ``payload["device"]``.

    ``device_id`` is the AUTHENTICATED sender (hub channel device id).
    Frames from non-member devices are dropped — a stranger's approval
    request/decision must never write into this host's approval book
    (klanker#155). Every applied frame emits ``approval.changed`` so
    member UIs watch one event stream regardless of origin.
    """
    from agents_relay.approvals import (
        create_pending, read_approval, record_decision)
    from agents_relay.config import RelayConfig

    ws_id = str(payload.get("ws") or "")
    if device_id and not _ws_allows_device(ws_id, device_id):
        log.warning(
            "ws %s: dropping %s from non-member device %s",
            ws_id or "-", kind, device_id)
        return
    cfg = RelayConfig.from_env()
    if kind == "approval-req":
        req = dict(payload.get("request") or {})
        if device_id:
            # The authenticated sender owns the return route. A member
            # must never mirror an ask while naming another device as
            # the decision target (klanker#155).
            req["__device"] = device_id
        req.setdefault("id", str(payload.get("id") or ""))
        create_pending(cfg, 0, req,
                       workspace=ws_id,
                       from_mirror=True)
        _emit_approval_changed("pending", str(payload.get("id") or ""),
                               ws_id, device_id)
        return
    # approval-res: close the local/mirror record first — but only a
    # decision addressed to the workspace the record belongs to may
    # mutate it. The sender ACL above judges the frame's claimed ws;
    # this check binds the claim to the durable record (klanker#155).
    ident = str(payload.get("id") or "")
    status = str(payload.get("status") or "")
    rec = read_approval(cfg, ident)
    if rec is not None \
            and str(rec.get("workspace") or "") != ws_id:
        log.warning(
            "approval %s: dropping res for ws %s — record belongs to ws %s",
            ident, ws_id or "-", str(rec.get("workspace") or "") or "-")
        return
    record_decision(
        cfg, ident,
        status=status,
        note=str(payload.get("note") or "remote decision"),
        decided_by=None, from_mirror=True)
    _emit_approval_changed(status or "decided", ident, ws_id, device_id)
    try:
        from agents_relay.channel import hub as _hub

        target = str(payload.get("device") or "")
        if target:
            _hub().publish(target, "approval-res", payload)
    except Exception:  # noqa: BLE001
        pass


def _emit_approval_changed(state: str, ident: str, ws_id: str,
                           device_id: str) -> None:
    """SSE fan-out: member UIs watch approval.changed regardless of
    which device originated the ask/decision (klanker#155)."""
    try:
        from agents_relay.events import emit_event

        emit_event("approval.changed",
                   {"id": ident, "state": state, "device": device_id},
                   workspace=ws_id)
    except Exception:  # noqa: BLE001 - no relay events wired
        pass


def _send_upstream(kind: str, payload: dict) -> None:
    """Push a channel frame upstream via any attached SyncRuntime client."""
    rt = _runtime()
    if rt is None:
        return
    with rt._lock:
        clients = list(rt._clients.values())
    for c in clients:
        try:
            c.send(kind, payload)
        except Exception as exc:  # noqa: BLE001
            log.warning("upstream %s send failed: %s", kind, exc)


def _ws_member_ids(ws_id: str) -> list[str]:
    try:
        from agents_workspace import Host

        host = Host.from_env()
        ws = host.workspace(ws_id)
        try:
            from .ownership import compile_workspace_devices

            return sorted(str(d) for d in compile_workspace_devices(host, ws) if d)
        except Exception:  # noqa: BLE001 - compiler uncertainty closes fan-out
            return []
    except Exception:  # noqa: BLE001
        return []


_RUNTIME = None


def _runtime():
    return _RUNTIME


def _get_runtime():
    return _RUNTIME


def _set_runtime(rt) -> None:
    global _RUNTIME
    _RUNTIME = rt
