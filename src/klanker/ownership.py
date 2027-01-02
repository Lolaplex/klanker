"""uid ownership control plane and EffectiveDeviceSet compilation.

This module is the klanker-side seam between the replicated datom domains
(``user_device:*``, ``user_ws:*``, ``ws_member:*``) and the older transport
projection (``workspace.json.sync_hosts`` / ``user.json.sync_hosts``).  The
datoms are authoritative; the JSON host lists remain a one-release legacy
read projection for the existing channel machinery.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from agents_store.db import connect
from agents_store.ingest import ingest
from agents_wire.hlc import fresh_ord, next_seq

from . import store_domains as _store_domains
from .fleet import _machine_active, collapse_reset_host_aliases, compile_fleet_projection
from .store_domains import ALL_ATTRS, ensure_domains

_OWNERSHIP_ATTR_EXTENSIONS = {
    "user_device:dismissed": ("bool", "one"),
    "user_device:dismissed_at": ("instant", "one"),
    "user_machine:dismissed": ("bool", "one"),
    "user_machine:dismissed_at": ("instant", "one"),
    "user_specialist:archived": ("bool", "one"),
    "user_specialist:archived_at": ("instant", "one"),
}
for _attr, _spec in _OWNERSHIP_ATTR_EXTENSIONS.items():
    _store_domains.KLANKER_ATTRS.setdefault(_attr, _spec)
    ALL_ATTRS.setdefault(_attr, _spec)

log = logging.getLogger(__name__)

USER_DEVICE_PREFIX = "user_device:"
USER_MACHINE_PREFIX = "user_machine:"
USER_WS_PREFIX = "user_ws:"
WS_MEMBER_PREFIX = "ws_member:"
USER_SPECIALIST_PREFIX = "user_specialist:"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _atomic_json_write(path: Path, data: Mapping) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(dict(data), indent=2, sort_keys=True) + "\n")
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        except OSError:
            pass


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _connect_store(path: Path, *, timeout: float = 5.0):
    try:
        return connect(path, check_same_thread=False, timeout=timeout)
    except TypeError:
        return connect(path)


def sqlite_busy_error(exc: BaseException) -> bool:
    """True for SQLite writer/reader lock contention across Python versions."""
    if not isinstance(exc, sqlite3.OperationalError):
        return False
    if getattr(exc, "sqlite_errorcode", None) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
        return True
    text = str(exc).lower()
    return "database is locked" in text or "database table is locked" in text or "database is busy" in text


def _connect_store_readonly(path: Path, *, timeout: float = 0.25):
    """Open a non-bootstrapping query-only SQLite connection.

    agents_store.connect() intentionally performs WAL/schema bootstrap writes;
    management-plane reads must never join that writer convoy. Prefer SQLite's
    read-only URI mode and fall back to an ordinary connection plus
    ``PRAGMA query_only`` for WAL shapes SQLite cannot open read-only on this
    platform. Neither path performs schema or journal-mode writes.
    """
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=timeout)
    except sqlite3.Error:
        conn = sqlite3.connect(str(path), timeout=timeout)
    try:
        conn.execute("PRAGMA query_only = ON")
    except BaseException:
        conn.close()
        raise
    return conn


def _attr_types(conn) -> dict[str, str]:
    return {
        str(name): str(value_type)
        for name, value_type in conn.execute("SELECT name, value_type FROM attr")
    }


def _encode_value(value_type: str, value: Any) -> str:
    if value_type == "json":
        return json.dumps(value, sort_keys=True, separators=(",", ":"))
    if value_type == "bool":
        return "true" if value is True or value == "true" else "false"
    if value_type == "int":
        return str(int(value))
    return str(value)


def _decode_value(value_type: str, value: str) -> Any:
    if value_type == "json":
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return None
    if value_type == "bool":
        return value == "true"
    if value_type == "int":
        try:
            return int(value)
        except (TypeError, ValueError):
            return 0
    return value


def _registry_types() -> dict[str, str]:
    return {str(name): str(spec[0]) for name, spec in ALL_ATTRS.items()}


def _read_store_raw(
    store_path: str | Path,
    *,
    prefix: str = "",
    entities: list[str] | None = None,
    strict: bool = False,
    timeout: float = 0.25,
) -> tuple[dict[str, str], dict[str, dict[str, str]]]:
    """Read raw current datoms without write-schema bootstrap.

    Returns ``(attr_types, {entity: {attr: encoded_value}})``. Non-strict
    callers preserve the historical compile-closed behavior for malformed or
    absent replication state; strict callers get the underlying SQLite error
    so management routes can answer a typed busy/unavailable response.

    Reads go through the process-wide query-only WAL pool.  The cached
    snapshot key includes the entity/prefix selection and is republished only
    when ``PRAGMA data_version`` plus the database/WAL file signatures are
    unchanged across the read transaction, so local or peer replication writes
    invalidate deterministically on the very next read.
    """
    path = Path(store_path)
    registry_types = _registry_types()
    if not path.is_file():
        return registry_types, {}
    entity_key = None if entities is None else tuple(sorted(str(item) for item in entities))
    if entity_key == ():
        return registry_types, {}

    def load(conn) -> tuple[dict[str, str], dict[str, dict[str, str]]]:
        types = _registry_types()
        # A store.db that exists without the EAV schema is a store whose
        # bootstrap has not landed yet (e.g. a user-plane file created by
        # replication mid-first-sync). Read it as empty, same as a missing
        # file, instead of failing the whole compile.
        has_attr = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attr' LIMIT 1"
        ).fetchone()
        if not has_attr:
            return types, {}
        types.update(_attr_types(conn))
        params: list[str] = []
        where = ""
        if entities is not None:
            where = "WHERE e IN (%s)" % ",".join("?" for _ in entities)
            params.extend(entities)
        elif prefix:
            where = "WHERE e >= ? AND e < ?"
            params.extend([prefix, prefix + chr(0x10FFFF)])
        rows: dict[str, dict[str, str]] = {}
        for entity, attr, value in conn.execute(
            f"SELECT e, a, v FROM v_current {where} ORDER BY e, a", params
        ):
            rows.setdefault(str(entity), {})[str(attr)] = str(value)
        return types, rows

    try:
        from .store_pool import SNAPSHOTS

        return SNAPSHOTS.get_or_load(
            path,
            ("ownership-raw", str(prefix), entity_key),
            load,
            timeout=timeout,
        )
    except Exception as exc:
        if strict or sqlite_busy_error(exc):
            raise
        log.warning("ownership store read failed for %s prefix %s", path, prefix, exc_info=True)
        return registry_types, {}


def _diff_store_records(
    records: Mapping[str, Mapping[str, Any]],
    current: Mapping[str, Mapping[str, str]],
    types: Mapping[str, str],
) -> list[tuple[str, str, str, bool]]:
    datoms: list[tuple[str, str, str, bool]] = []
    for entity in sorted(records):
        attrs = records[entity]
        old_attrs = current.get(entity) or {}
        for attr, raw in attrs.items():
            value_type = types.get(attr)
            if not value_type:
                raise ValueError(f"unknown ownership attr: {attr}")
            encoded = None if raw is None else _encode_value(value_type, raw)
            old = old_attrs.get(attr)
            if old == encoded or (old is None and encoded is None):
                continue
            if old is not None:
                datoms.append((entity, attr, old, False))
            if encoded is not None:
                datoms.append((entity, attr, encoded, True))
    return datoms


def _ingest_ownership_datoms(
    store_path: str | Path,
    datoms: list[tuple[str, str, str, bool]],
    *,
    node: str,
    timeout: float,
) -> bool:
    if not datoms:
        return False
    path = Path(store_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = _connect_store(path, timeout=timeout)
    try:
        ensure_domains(conn)
        origin = f"proj@{node}:ownership"
        res = ingest(
            conn,
            origin,
            next_seq(conn, origin),
            fresh_ord(conn, node),
            datoms,
        )
        if res.refused:
            raise RuntimeError(f"ownership write refused: {res.refused} datoms")
        applied = bool(res.applied)
        if applied:
            try:
                from .store_pool import SNAPSHOTS

                SNAPSHOTS.invalidate_path(path)
            except Exception:  # noqa: BLE001 - data_version invalidation is the durable guard
                pass
        return applied
    finally:
        conn.close()


def upsert_store_records(
    store_path: str | Path,
    records: Mapping[str, Mapping[str, Any]],
    *,
    node: str = "local",
    write_timeout: float = 0.5,
    _current: Mapping[str, Mapping[str, str]] | None = None,
    _types: Mapping[str, str] | None = None,
) -> bool:
    """Diff and batch-upsert ownership records through one write connection.

    The read side is query-only and performs no schema bootstrap. When every
    row already matches, no write connection is opened at all. Changed rows
    are emitted as one ingest batch rather than one SQLite open/scan/write per
    device.
    """
    clean = {str(entity): dict(attrs) for entity, attrs in records.items() if str(entity)}
    if not clean:
        return False
    if _current is None or _types is None:
        types, current = _read_store_raw(
            store_path, entities=sorted(clean), strict=True, timeout=0.25)
    else:
        types, current = dict(_types), {str(e): dict(v) for e, v in _current.items()}
    datoms = _diff_store_records(clean, current, types)
    return _ingest_ownership_datoms(
        store_path, datoms, node=node, timeout=write_timeout)


def upsert_store_record(
    store_path: str | Path,
    entity: str,
    attrs: Mapping[str, Any],
    *,
    node: str = "local",
) -> bool:
    """Card-one upsert of one ownership record. Returns True on a write.

    ``None`` retracts an existing value. Writes are ordinary ingest ops under
    a local projection actor, so they replicate through the existing op-log
    lane without any special transport case.
    """
    return upsert_store_records(store_path, {str(entity): attrs}, node=node)


def read_store_records(
    store_path: str | Path,
    prefix: str,
    *,
    strict: bool = False,
    timeout: float = 0.25,
) -> list[dict]:
    """Read current card-one records whose entities share ``prefix``."""
    types, raw_rows = _read_store_raw(
        store_path, prefix=prefix, strict=strict, timeout=timeout)
    rows: list[dict] = []
    for entity in sorted(raw_rows):
        row = {"entity": entity}
        for attr, value in raw_rows[entity].items():
            row[attr] = _decode_value(types.get(attr, "text"), value)
        rows.append(row)
    return rows


def owner_user(host, *, create: bool = False):
    try:
        uid = str(host.owner_user_id(create=create) or "").strip()
    except TypeError:
        uid = str(host.owner_user_id() or "").strip()
    except Exception:  # noqa: BLE001
        uid = ""
    if not uid:
        return None
    try:
        return host.resolve_user(uid, create=create)
    except Exception:  # noqa: BLE001
        try:
            return host.user(uid) if host.user_exists(uid) else None
        except Exception:  # noqa: BLE001
            return None


def owner_uid(host, *, create: bool = False) -> str:
    user = owner_user(host, create=create)
    return str(getattr(user, "id", "") or "").strip()


def user_store_path(host, uid: str) -> Path:
    if hasattr(host, "users_dir"):
        return Path(host.users_dir) / str(uid) / "store.db"
    root = Path(host)
    if root.name == "users":
        return root / str(uid) / "store.db"
    return root / "users" / str(uid) / "store.db"


def user_device_entity(uid: str, device_id: str) -> str:
    return f"user_device:{uid}/{device_id}"


def user_ws_entity(uid: str, workspace_id: str) -> str:
    return f"user_ws:{uid}/{workspace_id}"


def ws_member_entity(ws_id: str, uid: str) -> str:
    return f"ws_member:{ws_id}/{uid}"


def _user_device_attrs(device_id: str, existing: Mapping[str, Any], row: Mapping[str, Any], *, now: str) -> dict:
    def _value(key: str, default):
        if key in row:
            return row[key]
        if key in existing:
            return existing.get(key)
        return default

    capabilities = _value("capabilities", [])
    if not isinstance(capabilities, (list, dict)):
        capabilities = []
    excluded = _value("excluded_workspaces", [])
    if not isinstance(excluded, list):
        excluded = []
    return {
        "user_device:device_id": device_id,
        "user_device:pubkey": str(row.get("pubkey") or row.get("pubkey_did")
                                  or existing.get("pubkey") or ""),
        "user_device:label": str(row.get("label") or existing.get("label") or device_id),
        "user_device:capabilities": capabilities,
        "user_device:status": str(_value("status", "active") or "active"),
        "user_device:excluded_workspaces": list(excluded),
        "user_device:sync_mode": str(_value("sync_mode", "full") or "full"),
        "user_device:paired_at": str(_value("paired_at", now) or now),
        "user_device:revoked_at": _value("revoked_at", None) or None,
        "user_device:dismissed": bool(_value("dismissed", False)),
        "user_device:dismissed_at": _value("dismissed_at", None) or None,
    }


def upsert_user_device(host, uid: str, device_id: str, *, node: str = "local", **row) -> bool:
    device_id = str(device_id or "").strip()
    uid = str(uid or "").strip()
    if not uid or not device_id:
        raise ValueError("uid and device_id are required")
    existing_rows = [old for old in read_user_devices(host, uid)
                     if old.get("device_id") == device_id]
    existing = dict(existing_rows[0]) if existing_rows else {}
    attrs = _user_device_attrs(device_id, existing, row, now=utc_now())
    return upsert_store_record(
        user_store_path(host, uid), user_device_entity(uid, device_id), attrs, node=node
    )


def merge_user_device(host, uid: str, device_id: str, *, node: str = "local", **patch) -> bool:
    """Merge one partial user_device update without blanking replicated attrs."""
    rows = [row for row in read_user_devices(host, uid) if row.get("device_id") == device_id]
    base = dict(rows[0]) if rows else {"device_id": device_id}
    for key in ("pubkey", "label", "capabilities", "status", "excluded_workspaces",
                "sync_mode", "paired_at", "revoked_at", "dismissed", "dismissed_at"):
        if key in patch:
            base[key] = patch[key]
    for internal in ("uid", "device_id", "entity"):
        base.pop(internal, None)
    return upsert_user_device(host, uid, device_id, node=node, **base)


def _normalize_user_device_rows(rows: list[dict], uid: str) -> list[dict]:
    out = []
    for row in rows:
        row = dict(row)
        row["uid"] = uid
        row["device_id"] = str(row.get("user_device:device_id") or row["entity"].rsplit("/", 1)[-1])
        row["pubkey"] = str(row.get("user_device:pubkey") or "")
        row["label"] = str(row.get("user_device:label") or row["device_id"])
        row["status"] = str(row.get("user_device:status") or "active")
        row["sync_mode"] = str(row.get("user_device:sync_mode") or "full")
        excluded = row.get("user_device:excluded_workspaces")
        row["excluded_workspaces"] = list(excluded) if isinstance(excluded, list) else []
        row["paired_at"] = str(row.get("user_device:paired_at") or "")
        row["revoked_at"] = str(row.get("user_device:revoked_at") or "")
        row["dismissed"] = bool(row.get("user_device:dismissed"))
        row["dismissed_at"] = str(row.get("user_device:dismissed_at") or "")
        out.append(row)
    return sorted(out, key=lambda r: r["device_id"])


# -- canonical machine directory (sync-v2) -------------------------------

def user_machine_entity(uid: str, host_id: str) -> str:
    return f"user_machine:{uid}/{host_id}"


def _list_value(value) -> list:
    if isinstance(value, list):
        return list(value)
    if isinstance(value, tuple):
        return list(value)
    return []


def _machine_host_os() -> str:
    import platform

    name = platform.system().strip().lower()
    if name == "darwin":
        return "macos"
    if name.startswith("win"):
        return "windows"
    if name == "linux":
        return "linux"
    return name or "linux"


def _local_device_did() -> str:
    try:
        from .oplog_auth import device_secret_bytes

        _secret, did = device_secret_bytes()
        return str(did or "")
    except Exception:  # noqa: BLE001 - keyless hosts carry no pubkey fact
        return ""


def _own_host_id(host) -> str:
    try:
        return str(host.host_id() or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _own_host_label(host) -> str:
    try:
        fn = getattr(host, "host_label", None)
        label = str(fn() if callable(fn) else "").strip()
    except Exception:  # noqa: BLE001
        label = ""
    return label or _own_host_id(host) or "this-host"


def _host_serves_inbound_hub(host=None) -> bool:
    """True when this relay actually terminates inbound fleet/guest channels.

    Every klanker serve constructs the relay hub object, so the runtime object
    alone is not topology evidence. Inbound non-loopback credentials are.
    """
    try:
        own = _own_host_id(host)
        for device_id, meta in _read_transport_registry(host).items():
            if _is_loopback_transport_row(host, device_id, meta):
                continue
            if str(meta.get("host_id") or "") == own:
                continue
            if str(meta.get("role") or "") in ("host", "client"):
                return True
    except Exception:  # noqa: BLE001 - absent registry is not hub proof
        pass
    return False


def _devices_json_path(host) -> Path:
    return Path(host.clients) / "devices.json"


def _hubs_json_path(host) -> Path:
    return Path(host.clients) / "hubs.json"


def _read_transport_registry(host) -> dict[str, dict]:
    """Raw devices.json rows, including fields tolerant relay reads omit."""
    data = _read_json(_devices_json_path(host))
    rows = data.get("devices") if isinstance(data.get("devices"), dict) else {}
    return {str(k): dict(v) for k, v in rows.items() if isinstance(v, dict)}


def _read_hub_link_rows(host) -> dict[str, dict]:
    data = _read_json(_hubs_json_path(host))
    rows = data.get("hubs") if isinstance(data.get("hubs"), dict) else {}
    return {str(k): dict(v) for k, v in rows.items() if isinstance(v, dict)}


def _owner_link_rows(host) -> dict[str, dict]:
    try:
        from .usersync import owner_link_state
    except Exception:  # noqa: BLE001 - no relay sync layer means no owner proof
        return {}
    return {
        hub_id: row for hub_id, row in _read_hub_link_rows(host).items()
        if owner_link_state(row) == "owner"
    }


def _is_loopback_transport_row(host, device_id: str, meta: Mapping[str, Any]) -> bool:
    own = _own_host_id(host)
    host_id = str((meta or {}).get("host_id") or "").strip()
    label = str((meta or {}).get("label") or "")
    return bool(
        meta.get("local_ipc") is True
        or (own and host_id == own and label.startswith("klanker-desktop-"))
    )


def _owner_machine_credentials(host) -> dict[str, dict[str, dict]]:
    """physical host_id -> transport credential rows for the owner fleet.

    Registry ``host`` rows prove machines paired inbound to this hub. Owner-
    marked outbound hub links prove THIS machine's credential on the remote
    hub. Loopback IPC rows remain credentials of this physical machine, but
    are never separate fleet replicas.
    """
    own = _own_host_id(host)
    out: dict[str, dict[str, dict]] = {}
    for did, meta in _read_transport_registry(host).items():
        if str(meta.get("role") or "host") != "host":
            continue
        host_id = str(meta.get("host_id") or "").strip()
        legacy_host_id_fallback = not host_id
        if not host_id:
            # Pre-host_id registry rows are one-machine-one-credential legacy
            # rows. They still resolve deterministically by credential id.
            host_id = str(did)
        row = dict(meta)
        row["device_id"] = str(did)
        row["host_id_fallback"] = legacy_host_id_fallback
        row["local_ipc"] = _is_loopback_transport_row(host, did, meta)
        out.setdefault(host_id, {})[str(did)] = row
    for _hub_id, link in _owner_link_rows(host).items():
        did = str(link.get("device_id") or "").strip()
        if not did or not own:
            continue
        row = dict(link)
        row.update({
            "device_id": did,
            "host_id": own,
            "role": "host",
            "owner_link": True,
            "label": _own_host_label(host),
            "local_ipc": False,
        })
        # A local registry row for the same id can be the desktop's loopback
        # IPC credential. Preserve that fact while keeping one credential.
        existing = out.setdefault(own, {}).get(did)
        if existing is not None:
            merged = dict(existing)
            merged.update({k: v for k, v in row.items() if v not in ("", None, [], {})})
            merged["local_ipc"] = bool(existing.get("local_ipc"))
            out[own][did] = merged
        else:
            out[own][did] = row
    return out


def _machine_display_fallback(host_id: str) -> str:
    clean = str(host_id or "").strip()
    if not clean:
        return "Machine"
    if clean.startswith("host_"):
        return f"Machine {clean[5:11]}"
    return f"Machine {clean[:8]}"


def _user_machine_attrs(host_id: str, existing: Mapping[str, Any], row: Mapping[str, Any], *, now: str) -> dict:
    def _value(key: str, default):
        if key in row:
            return row[key]
        if key in existing:
            return existing.get(key)
        return default

    credentials = []
    for item in _list_value(_value("credential_ids", [])):
        item = str(item or "").strip()
        if item and item not in credentials:
            credentials.append(item)
    capabilities = _value("capabilities", [])
    if not isinstance(capabilities, (list, dict)):
        capabilities = []
    excluded = _value("excluded_workspaces", [])
    if not isinstance(excluded, list):
        excluded = []
    display = str(_value("display_name", "") or "").strip()
    if not display:
        display = str(_value("label", "") or "").strip()
    if not display:
        display = _machine_display_fallback(host_id)
    role = str(_value("role", "host") or "host")
    if role not in ("hub", "host", "client"):
        role = "host"
    host_kind = str(_value("host_kind", "") or "").strip().lower()
    if host_kind not in ("server", "desktop"):
        host_kind = ""
    advertised_url = str(_value("advertised_url", "") or "").strip().rstrip("/")
    hub_transfer = _value("hub_transfer", None)
    if not isinstance(hub_transfer, dict):
        hub_transfer = None
    os_name = str(_value("os", "") or "")
    if os_name not in ("macos", "windows", "linux"):
        # Remote legacy rows carry no OS proof. Empty is honest unknown; the
        # peer's canonical self-row heals it on replication. Self rows pass an
        # explicit local OS and never take this branch.
        os_name = ""
    sync_mode = str(_value("sync_mode", "full") or "full")
    if sync_mode not in ("full", "metadata-only"):
        # Legacy user_device had an ``excluded`` spelling. Canonical machine
        # rows encode that policy as metadata-only plus explicit exclusions.
        sync_mode = "metadata-only" if sync_mode == "excluded" else "full"
    status = str(_value("status", "active") or "active")
    if status not in ("active", "revoked"):
        status = "revoked"
    paired_at = str(_value("paired_at", now) or now)
    return {
        "user_machine:host_id": str(host_id),
        "user_machine:display_name": display,
        "user_machine:role": role,
        "user_machine:host_kind": host_kind,
        "user_machine:advertised_url": advertised_url,
        "user_machine:os": os_name,
        "user_machine:pubkey": str(_value("pubkey", "") or ""),
        "user_machine:credential_ids": sorted(credentials),
        "user_machine:capabilities": capabilities,
        "user_machine:status": status,
        "user_machine:sync_mode": sync_mode,
        "user_machine:excluded_workspaces": sorted({str(ws).strip() for ws in excluded if str(ws).strip()}),
        "user_machine:paired_at": paired_at,
        "user_machine:revoked_at": _value("revoked_at", None) or None,
        "user_machine:dismissed": bool(_value("dismissed", False)),
        "user_machine:dismissed_at": _value("dismissed_at", None) or None,
        "user_machine:hub_transfer": hub_transfer,
        "user_machine:updated_at": str(_value("updated_at", now) or now),
    }


def _normalize_user_machine_rows(rows: list[dict], uid: str) -> list[dict]:
    out = []
    for row in rows:
        row = dict(row)
        entity = str(row.get("entity") or "")
        row["uid"] = uid
        row["host_id"] = str(row.get("user_machine:host_id") or entity.rsplit("/", 1)[-1])
        row["display_name"] = str(row.get("user_machine:display_name") or _machine_display_fallback(row["host_id"]))
        row["label"] = row["display_name"]
        row["role"] = str(row.get("user_machine:role") or "host")
        row["is_hub"] = row["role"] == "hub"
        host_kind = str(row.get("user_machine:host_kind") or "").strip().lower()
        row["host_kind"] = host_kind if host_kind in ("server", "desktop") else ""
        row["is_server"] = row["host_kind"] == "server"
        row["advertised_url"] = str(row.get("user_machine:advertised_url") or "").strip().rstrip("/")
        row["os"] = str(row.get("user_machine:os") or "")
        row["pubkey"] = str(row.get("user_machine:pubkey") or "")
        credentials = row.get("user_machine:credential_ids")
        row["credential_ids"] = [str(x) for x in credentials if str(x)] if isinstance(credentials, list) else []
        row["capabilities"] = row.get("user_machine:capabilities") if isinstance(row.get("user_machine:capabilities"), (list, dict)) else []
        row["status"] = str(row.get("user_machine:status") or "active")
        row["sync_mode"] = str(row.get("user_machine:sync_mode") or "full")
        excluded = row.get("user_machine:excluded_workspaces")
        row["excluded_workspaces"] = list(excluded) if isinstance(excluded, list) else []
        row["paired_at"] = str(row.get("user_machine:paired_at") or "")
        row["revoked_at"] = str(row.get("user_machine:revoked_at") or "")
        row["dismissed"] = bool(row.get("user_machine:dismissed"))
        row["dismissed_at"] = str(row.get("user_machine:dismissed_at") or "")
        hub_transfer = row.get("user_machine:hub_transfer")
        row["hub_transfer"] = dict(hub_transfer) if isinstance(hub_transfer, dict) else None
        row["updated_at"] = str(row.get("user_machine:updated_at") or "")
        row["device_id"] = row["credential_ids"][0] if row["credential_ids"] else row["host_id"]
        out.append(row)
    return sorted(out, key=lambda r: (r["display_name"].lower(), r["host_id"]))


def _read_user_machine_state(
    host,
    uid: str,
    *,
    strict: bool = False,
    timeout: float = 0.25,
) -> tuple[list[dict], dict[str, dict[str, str]], dict[str, str]]:
    prefix = f"user_machine:{uid}/"
    types, raw = _read_store_raw(
        user_store_path(host, uid), prefix=prefix, strict=strict, timeout=timeout)
    return _normalize_user_machine_rows(_decode_store_rows(raw, types), uid), raw, types


def read_user_machines(
    host,
    uid: str,
    *,
    strict: bool = False,
    timeout: float = 0.25,
) -> list[dict]:
    path = user_store_path(host, uid)
    if not Path(path).is_file():
        return []

    def load(_conn) -> list[dict]:
        rows, _raw, _types = _read_user_machine_state(
            host, uid, strict=strict, timeout=timeout)
        return rows

    try:
        from .store_pool import SNAPSHOTS

        return SNAPSHOTS.get_or_load(
            path, ("user-machines-normalized", str(uid)), load, timeout=timeout)
    except Exception:  # noqa: BLE001 - control-plane reads stay fail-closed empty unless strict
        if strict:
            raise
        return []


def upsert_user_machine(host, uid: str, host_id: str, *, node: str = "local", **row) -> bool:
    host_id = str(host_id or "").strip()
    uid = str(uid or "").strip()
    if not uid or not host_id or "/" in host_id:
        raise ValueError("uid and a slash-free host_id are required")
    existing_rows = [old for old in read_user_machines(host, uid)
                     if old.get("host_id") == host_id]
    existing = dict(existing_rows[0]) if existing_rows else {}
    attrs = _user_machine_attrs(host_id, existing, row, now=utc_now())
    return upsert_store_record(
        user_store_path(host, uid), user_machine_entity(uid, host_id), attrs, node=node
    )


def merge_user_machine(host, uid: str, host_id: str, *, node: str = "local", **patch) -> bool:
    rows = [row for row in read_user_machines(host, uid) if row.get("host_id") == host_id]
    base = dict(rows[0]) if rows else {"host_id": host_id}
    for key in ("display_name", "role", "host_kind", "advertised_url", "os", "pubkey",
                "credential_ids", "capabilities", "status", "sync_mode", "excluded_workspaces",
                "paired_at", "revoked_at", "dismissed", "dismissed_at", "hub_transfer"):
        if key in patch:
            base[key] = patch[key]
    for internal in ("uid", "host_id", "entity", "label", "is_hub", "is_server", "device_id", "updated_at"):
        base.pop(internal, None)
    base["updated_at"] = utc_now()
    return upsert_user_machine(host, uid, host_id, node=node, **base)


def _machine_label_ord(host, uid: str, host_id: str) -> str:
    """HLC ord of the current display_name datom; empty when unknown."""
    path = user_store_path(host, uid)
    if not Path(path).is_file():
        return ""
    try:
        conn = _connect_store_readonly(path)
        try:
            entity = user_machine_entity(uid, host_id)
            row = conn.execute(
                "SELECT MAX(ord) FROM datom WHERE e = ? AND a = ?",
                (entity, "user_machine:display_name"),
            ).fetchone()
            return str(row[0] or "") if row else ""
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - no ordering evidence means legacy apply behavior
        return ""


def _host_config_path(host) -> Path:
    path = getattr(host, "agents_json", None)
    if path is not None:
        return Path(path)
    return Path(host.dir) / "agents.json"


def _read_host_config(host) -> dict:
    return _read_json(_host_config_path(host))


def _mark_host_label_ord(host, ord_value: str) -> None:
    if not ord_value:
        return
    ord_value = str(ord_value)
    if str(_read_host_config(host).get("host_label_sync_ord") or "") == ord_value:
        return
    host.update_host_config(host_label_sync_ord=ord_value)


def update_device_labels_by_host(host, host_id: str, display_name: str) -> list[str]:
    """Heal every local devices.json credential row for one physical host."""
    host_id = str(host_id or "").strip()
    display_name = str(display_name or "").strip()
    if not host_id or not display_name:
        return []
    path = _devices_json_path(host)
    data = _read_json(path)
    rows = data.get("devices") if isinstance(data.get("devices"), dict) else {}
    changed: list[str] = []
    for did, meta in rows.items():
        if not isinstance(meta, dict) or str(meta.get("host_id") or "") != host_id:
            continue
        if str(meta.get("label") or "") == display_name:
            continue
        meta["label"] = display_name
        changed.append(str(did))
    if changed:
        data["devices"] = rows
        _atomic_json_write(path, data)
    return changed


def update_hub_label(host, host_id: str, display_name: str) -> list[str]:
    """Heal local hubs.json labels for a replicated machine rename."""
    host_id = str(host_id or "").strip()
    display_name = str(display_name or "").strip()
    if not host_id or not display_name:
        return []
    path = _hubs_json_path(host)
    data = _read_json(path)
    rows = data.get("hubs") if isinstance(data.get("hubs"), dict) else {}
    changed: list[str] = []
    for hub_id, row in rows.items():
        if not isinstance(row, dict):
            continue
        row_host = str(row.get("host_id") or row.get("hub_host_id") or hub_id)
        if row_host != host_id and str(hub_id) != host_id:
            continue
        before = str(row.get("label") or row.get("hub_label") or "")
        if before == display_name:
            continue
        row["label"] = display_name
        row["hub_label"] = display_name
        row.setdefault("host_id", host_id)
        changed.append(str(hub_id))
    if changed:
        data["hubs"] = rows
        _atomic_json_write(path, data)
    return changed


def apply_replicated_machine_labels(host, uid: str) -> dict:
    """Apply fleet-canonical machine names to local label projections.

    The user_machine datoms are authoritative. Local files remain projections:
    agents.json for this host, hubs.json for upstream hub labels, and
    devices.json for paired inbound credentials. Writes are idempotent and
    deliberately skip empty names.
    """
    out = {"host": False, "hubs": [], "devices": [], "machines": 0}
    try:
        machines = read_user_machines(host, uid, strict=False)
    except Exception:  # noqa: BLE001
        machines = []
    out["machines"] = len(machines)
    own = _own_host_id(host)
    for machine in machines:
        host_id = str(machine.get("host_id") or "")
        display = str(machine.get("display_name") or "").strip()
        if not host_id or not display or str(machine.get("status") or "active") == "revoked":
            continue
        if own and host_id == own:
            try:
                current = _own_host_label(host)
                cfg = _read_host_config(host)
                applied_ord = str(cfg.get("host_label_sync_ord") or "")
                datom_ord = _machine_label_ord(host, uid, host_id)
                newer = not applied_ord or (datom_ord and datom_ord >= applied_ord)
                if current != display and newer:
                    set_fn = getattr(host, "set_host_label", None)
                    if callable(set_fn):
                        set_fn(display)
                        _mark_host_label_ord(host, datom_ord)
                        out["host"] = True
            except Exception:  # noqa: BLE001 - other projections still heal
                log.warning("self machine label heal failed for %s", host_id, exc_info=True)
        try:
            out["hubs"].extend(update_hub_label(host, host_id, display))
        except Exception:  # noqa: BLE001
            log.warning("hub label heal failed for %s", host_id, exc_info=True)
        try:
            out["devices"].extend(update_device_labels_by_host(host, host_id, display))
        except Exception:  # noqa: BLE001
            log.warning("device label heal failed for %s", host_id, exc_info=True)
    out["hubs"] = sorted(set(out["hubs"]))
    out["devices"] = sorted(set(out["devices"]))
    return out


def _wake_user_sync() -> None:
    try:
        from .usersync import _runtime

        rt = _runtime()
        if rt is not None and hasattr(rt, "notify"):
            rt.notify()
    except Exception:  # noqa: BLE001 - the datom is durable; next tick still converges
        pass


def _emit_machine_events(host_id: str, label: str) -> None:
    try:
        from agents_relay import events as _events

        payload = {"host_id": host_id, "display_name": label, "label": label}
        _events.emit_event("devices.changed", dict(payload), workspace="")
        _events.emit_event("host.changed", dict(payload, host_label=label), workspace="")
    except Exception:  # noqa: BLE001 - no relay bus in tests/CLI
        pass


def rename_user_machine(host, uid: str, target_id: str, new_label: str, *, node: str = "local") -> dict:
    """Rename one canonical machine by host_id OR any mapped credential id."""
    uid = str(uid or "").strip()
    target = str(target_id or "").strip()
    label = str(new_label or "").strip()
    if not uid or not target:
        raise ValueError("uid and target machine id are required")
    if not label:
        raise ValueError("machine label must be non-empty")
    reconcile_user_machine_directory(host, node=node, strict=False)
    machines = read_user_machines(host, uid, strict=False)
    row = next((m for m in machines if str(m.get("host_id") or "") == target), None)
    if row is None:
        row = next((m for m in machines if target in (m.get("credential_ids") or [])), None)
    if row is None:
        raise ValueError(f"unknown owner-fleet machine: {target}")
    host_id = str(row.get("host_id") or "")
    changed = merge_user_machine(host, uid, host_id, node=node, display_name=label)
    healed = apply_replicated_machine_labels(host, uid)
    _wake_user_sync()
    _emit_machine_events(host_id, label)
    machine = next((m for m in read_user_machines(host, uid, strict=False)
                    if str(m.get("host_id") or "") == host_id), dict(row))
    return {"ok": True, "changed": bool(changed), "machine": machine,
            "host_id": host_id, "display_name": label, "healed": healed}


def _decode_store_rows(
    raw_rows: Mapping[str, Mapping[str, str]],
    types: Mapping[str, str],
) -> list[dict]:
    rows: list[dict] = []
    for entity in sorted(raw_rows):
        row = {"entity": entity}
        for attr, value in raw_rows[entity].items():
            row[attr] = _decode_value(types.get(attr, "text"), value)
        rows.append(row)
    return rows


def _read_user_device_state(
    host,
    uid: str,
    *,
    strict: bool = False,
    timeout: float = 0.25,
) -> tuple[list[dict], dict[str, dict[str, str]], dict[str, str]]:
    """One query-only owner-device read: normalized rows plus raw datoms."""
    prefix = f"user_device:{uid}/"
    types, raw = _read_store_raw(
        user_store_path(host, uid), prefix=prefix, strict=strict, timeout=timeout)
    return _normalize_user_device_rows(_decode_store_rows(raw, types), uid), raw, types


def read_user_devices(
    host,
    uid: str,
    *,
    strict: bool = False,
    timeout: float = 0.25,
) -> list[dict]:
    """Owner-device catalog rows through the normalized snapshot cache.

    The outer cache stores exactly the hot management shape; datom decode and
    normalization rerun only when SQLite's data_version/file fingerprint moves.
    """
    path = user_store_path(host, uid)
    if not Path(path).is_file():
        return []

    def load(_conn) -> list[dict]:
        rows, _raw, _types = _read_user_device_state(
            host, uid, strict=strict, timeout=timeout)
        return rows

    try:
        from .store_pool import SNAPSHOTS

        return SNAPSHOTS.get_or_load(
            path, ("user-devices-normalized", str(uid), bool(strict)), load, timeout=timeout)
    except Exception as exc:
        if strict or sqlite_busy_error(exc):
            raise
        rows, _raw, _types = _read_user_device_state(
            host, uid, strict=strict, timeout=timeout)
        return rows


def _lifecycle_epoch(value=None, existing=None) -> int:
    """Monotonic per-row lifecycle epoch, tolerant of clock skew/replay."""
    try:
        candidate = int(value if value is not None else time.time_ns())
    except (TypeError, ValueError):
        candidate = int(time.time_ns())
    try:
        prior = int(existing or 0)
    except (TypeError, ValueError):
        prior = 0
    return max(candidate, prior + 1)


def upsert_user_workspace(host, uid: str, workspace_id: str, *, node: str = "local", **row) -> bool:
    uid = str(uid or "").strip()
    workspace_id = str(workspace_id or "").strip()
    if not uid or not workspace_id:
        raise ValueError("uid and workspace_id are required")
    explicit_restore = bool(row.pop("_restore", False) or row.pop("allow_restore", False))
    existing_rows = [old for old in read_user_workspaces(host, uid)
                     if old.get("workspace_id") == workspace_id]
    existing = dict(existing_rows[0]) if existing_rows else {}
    existing_status = str(existing.get("status") or "active")

    def _value(key: str, default):
        if key in row:
            return row[key]
        if key in existing:
            return existing.get(key)
        return default

    status = str(_value("status", "active") or "active")
    if existing_status in ("archived", "deleted") and status == "active" and not explicit_restore:
        # Enrollment and ordinary share/compile writes are additive. They may
        # touch role/hub fields, but they never reopen a lifecycle tombstone;
        # only the explicit restore path may do that.
        status = existing_status
    existing_origin = str(existing.get("origin_host_id")
                          or existing.get("user_ws:origin_host_id") or "").strip()
    incoming_origin = str(row.get("origin_host_id") or "").strip()
    existing_label = str(existing.get("label") or existing.get("user_ws:label") or "").strip()
    incoming_label = str(row.get("label") or "").strip()
    force_label = bool(row.get("_force_label") or row.get("force_label"))
    if force_label and incoming_label:
        effective_label = incoming_label
    elif incoming_label and (not existing_label or (existing_label == workspace_id and incoming_label != workspace_id)):
        effective_label = incoming_label
    else:
        effective_label = existing_label
    attrs = {
        "user_ws:workspace_id": workspace_id,
        "user_ws:label": effective_label,
        "user_ws:origin_host_id": existing_origin or incoming_origin,
        "user_ws:role": str(_value("role", "owner") or "owner"),
        "user_ws:hub_url": str(_value("hub_url", "") or ""),
        "user_ws:grant_sig": str(_value("grant_sig", "") or ""),
        "user_ws:status": status,
        "user_ws:joined_at": str(_value("joined_at", utc_now()) or utc_now()),
        "user_ws:deleted_at": str(_value("deleted_at", "") or ""),
        "user_ws:lifecycle_epoch": _lifecycle_epoch(
            _value("lifecycle_epoch", 0), existing.get("lifecycle_epoch"))
        if "lifecycle_epoch" in row else int(existing.get("lifecycle_epoch") or 0),
    }
    return upsert_store_record(
        user_store_path(host, uid), user_ws_entity(uid, workspace_id), attrs, node=node
    )


def tombstone_user_workspace(host_dir, uid: str, ws_id: str, *, status: str = "deleted",
                             epoch=None, node: str = "local") -> bool:
    """Write the user-wide terminal/non-materializing workspace tombstone.

    ``host_dir`` may be a Host object, the host root, or the host ``users``
    directory. Deleted rows are terminal for passive enrollment; archived rows
    are non-materializing until the explicit restore path flips them active.
    """
    status = str(status or "").strip().lower()
    if status not in ("archived", "deleted"):
        raise ValueError("workspace tombstone status must be archived or deleted")
    uid = str(uid or "").strip()
    ws_id = str(ws_id or "").strip()
    if not uid or not ws_id:
        raise ValueError("uid and workspace_id are required")
    existing_rows = [old for old in read_user_workspaces(host_dir, uid)
                     if old.get("workspace_id") == ws_id]
    existing = dict(existing_rows[0]) if existing_rows else {}
    lifecycle_epoch = _lifecycle_epoch(epoch, existing.get("lifecycle_epoch"))
    return upsert_user_workspace(
        host_dir,
        uid,
        ws_id,
        node=node,
        status=status,
        deleted_at=utc_now() if status == "deleted" else str(existing.get("deleted_at") or ""),
        lifecycle_epoch=lifecycle_epoch,
    )


def restore_user_workspace(host_dir, uid: str, ws_id: str, *, node: str = "local") -> bool:
    """Explicitly reopen an archived/deleted catalog row after a restore."""
    return upsert_user_workspace(
        host_dir,
        uid,
        ws_id,
        node=node,
        status="active",
        deleted_at="",
        lifecycle_epoch=_lifecycle_epoch(),
        _restore=True,
    )


def read_user_workspaces(host, uid: str) -> list[dict]:
    path = user_store_path(host, uid)
    if not Path(path).is_file():
        return []

    def load(_conn) -> list[dict]:
        rows = read_store_records(path, f"user_ws:{uid}/")
        out = []
        for row in rows:
            row = dict(row)
            row["uid"] = uid
            row["workspace_id"] = str(row.get("user_ws:workspace_id") or row["entity"].rsplit("/", 1)[-1])
            row["label"] = str(row.get("user_ws:label") or "").strip()
            row["role"] = str(row.get("user_ws:role") or "")
            row["status"] = str(row.get("user_ws:status") or "active")
            row["hub_url"] = str(row.get("user_ws:hub_url") or "")
            row["grant_sig"] = str(row.get("user_ws:grant_sig") or "")
            row["joined_at"] = str(row.get("user_ws:joined_at") or "")
            row["deleted_at"] = str(row.get("user_ws:deleted_at") or "")
            row["origin_host_id"] = str(row.get("user_ws:origin_host_id") or "")
            try:
                row["lifecycle_epoch"] = int(row.get("user_ws:lifecycle_epoch") or 0)
            except (TypeError, ValueError):
                row["lifecycle_epoch"] = 0
            out.append(row)
        return sorted(out, key=lambda r: r["workspace_id"])

    try:
        from .store_pool import SNAPSHOTS

        return SNAPSHOTS.get_or_load(
            path, ("user-workspaces-normalized", str(uid)), load, timeout=0.25)
    except Exception:  # noqa: BLE001 - legacy catalog reads are fail-closed-empty, never route-fatal
        return load(None)


def upsert_workspace_member(ws, uid: str, *, node: str = "local", **row) -> bool:
    uid = str(uid or "").strip()
    ws_id = str(getattr(ws, "id", "") or "").strip()
    if not ws_id or not uid:
        raise ValueError("workspace id and uid are required")
    attrs = {
        "ws_member:uid": uid,
        "ws_member:role": str(row.get("role") or "member"),
        "ws_member:granted_by": str(row.get("granted_by") or ""),
        "ws_member:grant_sig": str(row.get("grant_sig") or ""),
        "ws_member:status": str(row.get("status") or "active"),
        "ws_member:updated_at": str(row.get("updated_at") or utc_now()),
    }
    return upsert_store_record(
        Path(ws.dir) / "store.db", ws_member_entity(ws_id, uid), attrs, node=node
    )


def read_workspace_members(ws) -> list[dict]:
    ws_id = str(getattr(ws, "id", "") or "").strip()
    path = Path(ws.dir) / "store.db"
    if not path.is_file():
        return []

    def load(_conn) -> list[dict]:
        rows = read_store_records(path, f"ws_member:{ws_id}/")
        out = []
        for row in rows:
            row = dict(row)
            row["uid"] = str(row.get("ws_member:uid") or row["entity"].rsplit("/", 1)[-1])
            row["role"] = str(row.get("ws_member:role") or "")
            row["status"] = str(row.get("ws_member:status") or "active")
            row["granted_by"] = str(row.get("ws_member:granted_by") or "")
            row["grant_sig"] = str(row.get("ws_member:grant_sig") or "")
            row["updated_at"] = str(row.get("ws_member:updated_at") or "")
            out.append(row)
        return sorted(out, key=lambda r: r["uid"])

    try:
        from .store_pool import SNAPSHOTS

        return SNAPSHOTS.get_or_load(
            path, ("workspace-members-normalized", str(ws_id)), load, timeout=0.25)
    except Exception:  # noqa: BLE001 - member projection absence/compile failure is the historical empty set
        return load(None)


def device_sync_path(host) -> Path:
    return Path(host.dir) / "device_sync.json"


def read_device_sync(host) -> dict:
    data = _read_json(device_sync_path(host))
    devices = data.get("devices") if isinstance(data.get("devices"), dict) else {}
    return {"devices": {str(k): dict(v) for k, v in devices.items() if isinstance(v, dict)}}


def device_sync_row(host, device_id: str) -> dict:
    row = dict(read_device_sync(host).get("devices", {}).get(str(device_id), {}) or {})
    row.setdefault("sync_mode", "full")
    row.setdefault("excluded_workspaces", [])
    return row


def write_device_sync_row(host, device_id: str, *, sync_mode: str = "", excluded_workspaces=None) -> dict:
    device_id = str(device_id or "").strip()
    if not device_id:
        raise ValueError("device_id is required")
    data = read_device_sync(host)
    row = dict(data["devices"].get(device_id) or {})
    mode = str(sync_mode or "").strip() or str(row.get("sync_mode") or "full")
    if mode not in ("full", "metadata-only", "excluded"):
        raise ValueError("sync_mode must be full, metadata-only, or excluded")
    if excluded_workspaces is None:
        excluded = sorted({str(ws).strip() for ws in (row.get("excluded_workspaces") or []) if str(ws).strip()})
    else:
        excluded = sorted({str(ws).strip() for ws in excluded_workspaces if str(ws).strip()})
    uid = owner_uid(host, create=False)
    machine = None
    machine_credentials: list[str] = []
    if uid:
        try:
            machine = next((m for m in list_user_machines(host, uid)
                            if str(m.get("host_id") or "") == device_id
                            or device_id in (m.get("credential_ids") or [])), None)
        except Exception:  # noqa: BLE001 - unknown machines fall through to legacy proof
            machine = None
        if machine is not None:
            machine_credentials = list(machine.get("credential_ids") or [])
    control_known = bool(uid) and any(
        row.get("device_id") == device_id
        for row in read_user_devices(host, uid))
    if device_id not in paired_host_devices(host) and not control_known and machine is None:
        raise ValueError(f"unknown owner-fleet device: {device_id}")
    row["sync_mode"] = mode
    row["excluded_workspaces"] = excluded
    row["updated_at"] = utc_now()
    config_key = device_id
    if machine is not None and machine_credentials:
        config_key = machine_credentials[0]
    data["devices"][config_key] = row
    _atomic_json_write(device_sync_path(host), data)
    if uid:
        if machine is not None:
            merge_user_machine(
                host, uid, str(machine.get("host_id") or device_id),
                sync_mode=("metadata-only" if mode == "excluded" else mode),
                excluded_workspaces=excluded)
        if device_id in machine_credentials or machine is None:
            merge_user_device(
                host, uid, device_id,
                sync_mode=mode, excluded_workspaces=excluded)
    return dict(row)


def _local_device_config_rows(host) -> dict[str, list[str]]:
    rows = read_device_sync(host).get("devices", {})
    return {
        str(device_id): list((row or {}).get("excluded_workspaces") or [])
        for device_id, row in rows.items()
        if isinstance(row, dict)
    }


def owner_link_device_ids(host) -> tuple[list[str], list[str]]:
    """(owner-marked link device ids, legacy ambiguous hub ids)."""
    try:
        from .usersync import _owner_link_device_ids

        return _owner_link_device_ids(host)
    except Exception:  # noqa: BLE001
        return [], []


def paired_host_devices(host) -> dict[str, dict]:
    """Owner-fleet transport credentials keyed by channel device id.

    Desktop loopback IPC credentials are internal to their physical machine,
    never separate replicas. They are therefore excluded here even though the
    canonical ``user_machine`` row still maps them in ``credential_ids``.
    Owner-marked outbound hub links are this host's credentials on the remote
    hub and carry the real host label — never the raw hex device id fallback
    that used to pollute fleet pickers.
    """
    out: dict[str, dict] = {}
    own_host = _own_host_id(host)
    registry = _read_transport_registry(host)
    owner_ids, _legacy = owner_link_device_ids(host)
    owner_set = set(owner_ids)
    for device_id, meta in registry.items():
        if str(meta.get("role") or "") != "host":
            continue
        did = str(device_id).strip()
        if not did:
            continue
        if _is_loopback_transport_row(host, did, meta) and did not in owner_set:
            continue
        row = dict(meta)
        row.setdefault("host_id", str(meta.get("host_id") or ""))
        if not row.get("label") or row.get("label") == did:
            row["label"] = _own_host_label(host) if row.get("host_id") == own_host else _machine_display_fallback(str(row.get("host_id") or did))
        out[did] = row
    for did in owner_ids:
        if did in out:
            out[did].setdefault("host_id", own_host)
            out[did]["label"] = _own_host_label(host)
            out[did]["owner_link"] = True
            continue
        meta = registry.get(did) or {}
        if _is_loopback_transport_row(host, did, meta):
            # The credential still authenticates this machine upstream; it is
            # simply not evidence of another machine replica.
            continue
        out.setdefault(did, {
            "label": _own_host_label(host),
            "host_id": own_host,
            "role": "host",
            "owner_link": True,
        })
    return dict(sorted(out.items()))


def _host_id_from_fleet_keys(host, device_id: str) -> str:
    """Resolve a legacy credential through any replicated fleet key directory."""
    device_id = str(device_id or "").strip()
    if not device_id:
        return ""
    try:
        for ws in host.list_workspaces():
            store = Path(ws.dir) / "store.db"
            if not store.is_file():
                continue
            try:
                rows = read_store_records(store, "fleet_key:")
            except Exception:  # noqa: BLE001 - one bad ws is no proof either way
                continue
            for row in rows:
                if str(row.get("fleet_key:device_id") or "") != device_id:
                    continue
                host_id = str(row.get("fleet_key:host_id") or "").strip()
                if host_id:
                    return host_id
    except Exception:  # noqa: BLE001
        pass
    return ""


def _resolve_legacy_device_host_id(host, device_id: str, machines: list[dict]) -> str:
    """Best fail-closed host resolution for one legacy user_device row."""
    did = str(device_id or "").strip()
    if not did:
        return ""
    for machine in machines or []:
        if did in (machine.get("credential_ids") or []):
            return str(machine.get("host_id") or "")
    own = _own_host_id(host)
    registry = _read_transport_registry(host)
    meta = registry.get(did) or {}
    host_id = str(meta.get("host_id") or "").strip()
    if host_id:
        return host_id
    if did in set(owner_link_device_ids(host)[0]):
        return own
    for _hub_id, link in _owner_link_rows(host).items():
        if str(link.get("device_id") or "") == did:
            return own
    host_id = _host_id_from_fleet_keys(host, did)
    if host_id:
        return host_id
    # Pre-host-id user_device rows were one-machine-one-credential rows.
    return did


def list_user_machines(host, uid: str, *, strict: bool = False) -> list[dict]:
    """Canonical machine directory with legacy user_device rows folded in.

    Rolling upgrades are mixed by design: an old peer may only write
    ``user_device:<uid>/<dev>``. Those rows resolve to their physical
    ``host_id`` through devices.json, owner hub links, fleet key directories,
    or the legacy one-credential-one-machine fallback — and never duplicate a
    canonical machine already carrying that credential.
    """
    machines = [dict(row) for row in read_user_machines(host, uid, strict=strict)]
    by_host = {str(row.get("host_id") or ""): row for row in machines}
    try:
        legacy_rows = read_user_devices(host, uid, strict=strict)
    except Exception:
        if strict:
            raise
        legacy_rows = []
    for legacy in legacy_rows:
        did = str(legacy.get("device_id") or "").strip()
        if not did:
            continue
        host_id = _resolve_legacy_device_host_id(host, did, machines)
        if not host_id:
            continue
        row = by_host.get(host_id)
        if row is not None:
            creds = list(row.get("credential_ids") or [])
            if did not in creds:
                creds.append(did)
                row["credential_ids"] = sorted(creds)
                if not row.get("device_id") or row.get("device_id") == row.get("host_id"):
                    row["device_id"] = did
            # Legacy credential revocation is negative evidence for that one
            # credential only. It must not condemn the physical machine or its
            # sibling credentials; explicit machine revocation uses
            # user_machine:status.
            if str(legacy.get("status") or "") == "revoked":
                revoked = list(row.get("revoked_credential_ids") or [])
                if did not in revoked:
                    revoked.append(did)
                row["revoked_credential_ids"] = sorted(revoked)
            if legacy.get("dismissed"):
                row["dismissed"] = True
                row["dismissed_at"] = str(legacy.get("dismissed_at") or row.get("dismissed_at") or "")
            continue
        label = str(legacy.get("label") or "").strip()
        if not label or label == did:
            label = _machine_display_fallback(host_id)
        row = {
            "entity": user_machine_entity(uid, host_id),
            "uid": uid,
            "host_id": host_id,
            "display_name": label,
            "label": label,
            "role": "host",
            "is_hub": False,
            "os": "",
            "pubkey": str(legacy.get("pubkey") or ""),
            "credential_ids": [did],
            "capabilities": list(legacy.get("capabilities") or []),
            "status": "active",
            "sync_mode": str(legacy.get("sync_mode") or "full"),
            "excluded_workspaces": list(legacy.get("excluded_workspaces") or []),
            "paired_at": str(legacy.get("paired_at") or ""),
            "revoked_at": "",
            "revoked_credential_ids": [did] if str(legacy.get("status") or "") == "revoked" else [],
            "dismissed": bool(legacy.get("dismissed")),
            "dismissed_at": str(legacy.get("dismissed_at") or ""),
            "updated_at": "",
            "device_id": did,
            "legacy_folded": True,
        }
        by_host[host_id] = row
        machines.append(row)
    own = _own_host_id(host)
    for row in machines:
        row["is_self"] = bool(own and row.get("host_id") == own)
    # Reset-host inference is owned by the fleet kernel so management,
    # dispatch, and admission all apply exactly one active/server-shaped rule.
    # The compatibility directory keeps the canonical self row visible and
    # hides only rows the kernel typed as execution aliases.
    machines = [
        row for row in collapse_reset_host_aliases(machines)
        if not row.get("execution_alias_of")
    ]
    return sorted(machines, key=lambda r: (
        not bool(r.get("is_self")), str(r.get("display_name") or "").lower(), str(r.get("host_id") or "")))


def reconcile_user_machine_directory(
    host=None,
    *,
    node: str = "local",
    strict: bool = False,
) -> dict:
    """Mirror transport/self evidence into canonical ``user_machine:*`` rows.

    Runs idempotently on boot, ownership reconcile, and the devices management
    surface. It self-registers hub and spoke hosts alike, folds legacy
    user_device rows, and deduplicates desktop loopback IPC credentials into
    their physical machine instead of presenting a second replica.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    uid = owner_uid(host, create=False)
    if not uid:
        return {"uid": "", "changed": False, "machines": [], "rows": []}
    now = utc_now()
    own = _own_host_id(host)
    existing_rows, raw, types = _read_user_machine_state(host, uid, strict=strict)
    existing_by_host = {str(row.get("host_id") or ""): row for row in existing_rows}
    groups = _owner_machine_credentials(host)
    if own:
        groups.setdefault(own, {})
    cfg = read_device_sync(host).get("devices", {})
    records: dict[str, dict] = {}
    merged_by_host = dict(existing_by_host)
    for host_id, credentials in sorted(groups.items()):
        if not host_id:
            continue
        existing = existing_by_host.get(host_id) or {}
        cred_rows = list((credentials or {}).values())
        credential_ids = sorted(str(row.get("device_id") or "") for row in cred_rows if str(row.get("device_id") or ""))
        # Preserve replicated credential mappings, then union local transport
        # evidence. This is what lets a rolling peer recognize older rows.
        for did in (existing.get("credential_ids") or []):
            if did and did not in credential_ids:
                credential_ids.append(did)
        credential_ids = sorted(set(credential_ids))
        labels = [str(row.get("label") or "").strip() for row in cred_rows
                  if str(row.get("label") or "").strip()
                  and str(row.get("label") or "").strip() != str(row.get("device_id") or "")]
        existing_display = str(existing.get("display_name") or "").strip()
        fallback_display = _machine_display_fallback(host_id)
        fresh_display = _own_host_label(host) if host_id == own else (labels[0] if labels else "")
        # Replicated display_name is fleet-authoritative. Local host/device
        # labels only seed a new machine or repair an auto-generated fallback;
        # they must never overwrite a fleet rename on the next reconcile.
        display = fresh_display if (not existing_display or existing_display == fallback_display) else ""
        pubkey = _local_device_did() if host_id == own else ""
        capabilities: list = []
        for row in cred_rows:
            if not pubkey:
                pubkey = str(row.get("pubkey_did") or row.get("pubkey") or "")
            caps = row.get("capabilities")
            if isinstance(caps, list):
                for cap in caps:
                    if cap not in capabilities:
                        capabilities.append(cap)
        first_cred = credential_ids[0] if credential_ids else ""
        local_cfg = cfg.get(host_id) if isinstance(cfg.get(host_id), dict) else {}
        if not local_cfg and first_cred:
            local_cfg = cfg.get(first_cred) if isinstance(cfg.get(first_cred), dict) else {}
        local_profile = None
        if host_id == own:
            try:
                from .hub_topology import detect_host_kind

                local_profile = detect_host_kind(host)
            except Exception:  # noqa: BLE001 - classification is additive
                local_profile = None
        own_serves_hub = host_id == own and _host_serves_inbound_hub(host)
        own_has_outbound_owner_hub = bool(
            host_id == own and owner_link_device_ids(host)[0]
        )
        resolved_role = (
            "hub"
            if own_serves_hub
            else (
                "host"
                if host_id == own and own_has_outbound_owner_hub and not own_serves_hub
                else str(existing.get("role") or "host")
            )
        )
        row = {
            "display_name": display,
            "role": resolved_role,
            "host_kind": (
                str((local_profile or {}).get("host_kind") or "")
                if host_id == own
                else str(existing.get("host_kind") or "")
            ),
            "advertised_url": (
                str((local_profile or {}).get("advertised_url") or "")
                or str(existing.get("advertised_url") or "")
                if host_id == own
                else str(existing.get("advertised_url") or "")
            ),
            "os": _machine_host_os() if host_id == own else str(existing.get("os") or ""),
            "pubkey": pubkey,
            "credential_ids": credential_ids,
            "capabilities": capabilities,
            "sync_mode": str(local_cfg.get("sync_mode") or existing.get("sync_mode") or "full"),
            "excluded_workspaces": list(local_cfg.get("excluded_workspaces") or existing.get("excluded_workspaces") or []),
        }
        if not row.get("host_kind"):
            row.pop("host_kind", None)
        if not row.get("advertised_url"):
            row.pop("advertised_url", None)
        if not display:
            row.pop("display_name", None)
        if not row.get("os"):
            row.pop("os", None)
        if not row.get("pubkey"):
            row.pop("pubkey", None)
        attrs = _user_machine_attrs(host_id, existing, row, now=now)
        entity = user_machine_entity(uid, host_id)
        records[entity] = attrs
        logical = {"entity": entity, **attrs}
        merged_by_host[host_id] = _normalize_user_machine_rows([logical], uid)[0]

    # Fold legacy user_device rows. Rows for same-host desktop loopback IPC
    # collapse into the self machine and therefore disappear from fleet display
    # without losing credential mapping or revocation evidence.
    try:
        legacy_rows = read_user_devices(host, uid, strict=strict)
    except Exception:
        if strict:
            raise
        legacy_rows = []
    folded_legacy = 0
    current_rows = list(merged_by_host.values())
    for legacy in legacy_rows:
        did = str(legacy.get("device_id") or "").strip()
        if not did:
            continue
        host_id = _resolve_legacy_device_host_id(host, did, current_rows)
        if not host_id:
            continue
        existing = merged_by_host.get(host_id)
        if existing is None:
            label = str(legacy.get("label") or "")
            if not label or label == did:
                label = _machine_display_fallback(host_id)
            row = {
                "display_name": label,
                "role": "host",
                "os": "",
                "pubkey": str(legacy.get("pubkey") or ""),
                "credential_ids": [did],
                "capabilities": legacy.get("capabilities") if isinstance(legacy.get("capabilities"), (list, dict)) else [],
                "status": "active",
                "sync_mode": str(legacy.get("sync_mode") or "full"),
                "excluded_workspaces": list(legacy.get("excluded_workspaces") or []),
                "paired_at": str(legacy.get("paired_at") or now),
                "revoked_at": legacy.get("revoked_at") or None,
            }
            existing = _normalize_user_machine_rows([
                {"entity": user_machine_entity(uid, host_id),
                 **_user_machine_attrs(host_id, {}, row, now=now)}
            ], uid)[0]
            merged_by_host[host_id] = existing
            current_rows.append(existing)
            folded_legacy += 1
        else:
            creds = list(existing.get("credential_ids") or [])
            changed_machine = False
            if did not in creds:
                creds.append(did)
                existing["credential_ids"] = sorted(creds)
                changed_machine = True
            if changed_machine:
                folded_legacy += 1
            # Persist the binding union into the canonical entity.
            row = dict(existing)
            attrs = _user_machine_attrs(host_id, existing, row, now=now)
            records[user_machine_entity(uid, host_id)] = attrs
            continue
        attrs = _user_machine_attrs(host_id, {}, {
            "display_name": existing.get("display_name"),
            "role": existing.get("role"),
            "os": existing.get("os"),
            "pubkey": existing.get("pubkey"),
            "credential_ids": existing.get("credential_ids"),
            "capabilities": existing.get("capabilities"),
            "status": existing.get("status"),
            "sync_mode": existing.get("sync_mode"),
            "excluded_workspaces": existing.get("excluded_workspaces"),
            "paired_at": existing.get("paired_at"),
            "revoked_at": existing.get("revoked_at"),
        }, now=now)
        records[user_machine_entity(uid, host_id)] = attrs

    write_error = ""
    try:
        changed = upsert_store_records(
            user_store_path(host, uid), records, node=node,
            write_timeout=0.5, _current=raw, _types=types)
    except Exception as exc:
        if strict:
            raise
        write_error = str(exc)
        log.warning("user %s: user_machine mirror batch failed", uid, exc_info=True)
        changed = False
    healed = apply_replicated_machine_labels(host, uid)
    rows = list_user_machines(host, uid, strict=strict)
    return {"uid": uid, "changed": bool(changed), "machines": sorted(by for by in merged_by_host),
            "rows": rows, "folded_legacy": folded_legacy,
            "store_write_error": write_error, "healed": healed}


def enforce_revoked_transport_devices(
    host=None,
    *,
    node: str = "local",
    owner_rows: list[dict] | None = None,
    strict: bool = False,
) -> dict:
    """Apply replicated owner-fleet revocations to this transport registry.

    Only the host owner's plane is transport-deletion evidence here. Foreign
    member planes are replicated for membership compilation, but they are not
    proof of ownership over this hub's credentials: a foreign plane may never
    delete another user's device by claiming its device id. Foreign revocations
    still close workspace sync/blob access through ``compile_workspace_devices``;
    direct operator revocation deletes credentials explicitly through the
    management surface.
    """
    del node  # transport deletes are registry-local; control rows already carry origins
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    revoked_ids: set[str] = set()
    uid = owner_uid(host, create=False)
    if uid:
        try:
            rows = owner_rows
            if rows is None:
                rows = read_user_devices(host, uid, strict=strict)
            revoked_ids.update(
                str(row.get("device_id") or "")
                for row in rows
                if row.get("status") == "revoked" and row.get("device_id"))
        except Exception:
            if strict:
                raise
            revoked_ids = set()
    removed: list[str] = []
    if revoked_ids:
        try:
            import agents_relay.devices as devices

            rows = devices.load_devices() or {}
            for device_id in sorted(revoked_ids & set(rows)):
                try:
                    if devices.revoke_device(device_id):
                        removed.append(device_id)
                except Exception as exc:  # noqa: BLE001 - remaining rows retry next reconcile
                    log.warning("device %s transport revoke enforcement failed: %s",
                                device_id, exc)
        except Exception as exc:  # noqa: BLE001 - control-plane rows remain closed without registry access
            log.warning("revoked transport device enforcement unavailable: %s", exc)
    return {"revoked": sorted(revoked_ids), "removed": removed, "changed": bool(removed)}


def reconcile_user_device_directory(
    host=None,
    *,
    node: str = "local",
    strict: bool = False,
) -> dict:
    """Mirror paired owner-fleet transport devices into ``user_device:*``.

    The merge is additive and batched: one query-only read, an in-memory diff,
    and at most one write connection/ingest batch for rows that actually
    changed. Unchanged fleet reads never join the agents-store schema-write
    bootstrap convoy.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    uid = owner_uid(host, create=False)
    if not uid:
        return {"uid": "", "changed": False, "devices": [], "rows": []}
    cfg = read_device_sync(host).get("devices", {})
    existing_rows, raw, types = _read_user_device_state(host, uid, strict=strict)
    existing_by_id = {str(row.get("device_id") or ""): row for row in existing_rows}
    transport = paired_host_devices(host)
    records: dict[str, dict] = {}
    merged_by_id = dict(existing_by_id)
    now = utc_now()
    for device_id, meta in transport.items():
        local_cfg = cfg.get(device_id) if isinstance(cfg.get(device_id), dict) else {}
        row = {
            "pubkey": str(meta.get("pubkey_did") or meta.get("pubkey") or ""),
            "label": str(meta.get("label") or device_id),
            "capabilities": meta.get("capabilities") if isinstance(meta.get("capabilities"), (list, dict)) else [],
            "sync_mode": str(local_cfg.get("sync_mode") or "full"),
            "excluded_workspaces": list(local_cfg.get("excluded_workspaces") or []),
        }
        existing = existing_by_id.get(device_id) or {}
        attrs = _user_device_attrs(device_id, existing, row, now=now)
        entity = user_device_entity(uid, device_id)
        records[entity] = attrs
        logical = {"entity": entity, **attrs}
        merged_by_id[device_id] = _normalize_user_device_rows([logical], uid)[0]
    write_error = ""
    try:
        changed = upsert_store_records(
            user_store_path(host, uid), records, node=node,
            write_timeout=0.5, _current=raw, _types=types)
    except Exception as exc:
        if strict:
            raise
        write_error = str(exc)
        log.warning("user %s: user_device mirror batch failed", uid, exc_info=True)
        changed = False
    enforced = enforce_revoked_transport_devices(
        host, node=node, owner_rows=existing_rows, strict=strict)
    changed = changed or bool(enforced.get("changed"))
    rows = sorted((dict(row) for row in merged_by_id.values()),
                  key=lambda row: str(row.get("device_id") or ""))
    return {"uid": uid, "changed": changed, "devices": sorted(transport),
            "rows": rows, "store_write_error": write_error,
            "transport_revoked": list(enforced.get("removed") or [])}

def revoke_user_device_everywhere(host, device_id: str, *, node: str = "local") -> dict:
    """Mark one transport-revoked device revoked in every local user plane.

    agents-relay deletes the registry row on revocation, so later reconciles
    have no negative evidence left to consume. This hookable write is the
    control-plane revocation fact itself; scanning all local user planes keeps
    owner-fleet and shared-member rows closed by the same atomic act.
    """
    device_id = str(device_id or "").strip()
    if not device_id:
        return {"changed": False, "uids": []}
    changed = False
    touched: list[str] = []
    try:
        user_dirs = sorted(Path(host.users_dir).iterdir())
    except (OSError, TypeError):
        user_dirs = []
    for path in user_dirs:
        if not path.is_dir() or not str(path.name).startswith("u_"):
            continue
        uid = str(path.name)
        try:
            rows = [row for row in read_user_devices(host, uid)
                    if row.get("device_id") == device_id]
            matched = bool(rows)
            machines = []
            try:
                machines = [m for m in list_user_machines(host, uid)
                            if device_id in (m.get("credential_ids") or [])
                            or str(m.get("host_id") or "") == device_id]
                matched = matched or bool(machines)
            except Exception as exc:  # noqa: BLE001 - credential row below is still the close fact
                log.warning("user %s: machine %s revoke lookup failed: %s",
                            uid, device_id, exc)
            if rows or machines:
                # Transport revocation is credential-granular. The canonical
                # machine and its sibling credentials stay active unless the
                # operator explicitly revokes the machine itself.
                changed = merge_user_device(
                    host, uid, device_id, status="revoked", revoked_at=utc_now(),
                    node=node) or changed
            if matched:
                touched.append(uid)
        except Exception as exc:  # noqa: BLE001 - one bad plane must not reopen the rest
            log.warning("user %s: device %s revoke projection failed: %s",
                        uid, device_id, exc)
    try:
        reconcile_user_sync_hosts(host, node=node, force=True)
    except Exception as exc:  # noqa: BLE001 - compile reads user_device rows directly
        log.warning("owner sync_hosts recompile after device %s revoke failed: %s",
                    device_id, exc)
    return {"changed": changed, "uids": sorted(touched)}


def revoke_device_transport_and_control(host, device_id: str, *, node: str = "local") -> dict:
    """Revoke one device credential and its durable uid control-plane rows.

    Both halves are attempted independently: a missing/failed transport delete
    must never leave the uid ACL open, and a missing local uid row must never
    keep a live relay credential when the registry row is present. The boolean
    fields let the management surface report each half truthfully.
    """
    device_id = str(device_id or "").strip()
    transport_revoked = False
    transport_error = ""
    try:
        import agents_relay.devices as devices

        transport_revoked = bool(devices.revoke_device(device_id))
    except Exception as exc:  # noqa: BLE001 - control-plane close still runs below
        transport_error = str(exc)
        log.warning("device %s transport revoke failed: %s", device_id, exc)
    control = revoke_user_device_everywhere(host, device_id, node=node)
    return {
        "device_id": device_id,
        "transport_revoked": transport_revoked,
        "transport_error": transport_error,
        "control_changed": bool(control.get("changed")),
        "uids": list(control.get("uids") or []),
    }


def remove_transport_credential_only(device_id: str) -> bool:
    """Drop an inbound relay transport credential without marking the machine revoked.

    Used during clean hub role-flips / hub switches where the peer remains an
    active owner-fleet machine and simply flips from inbound spoke to outbound
    hub. Calling the wrapped ``devices.revoke_device`` would wrongly write
    ``status='revoked'`` into the control plane.
    """
    did = str(device_id or "").strip()
    if not did:
        return False
    try:
        import agents_relay.devices as devices

        fn = getattr(devices, "revoke_device", None)
        original = getattr(fn, "_klanker_original_revoke", None) if callable(fn) else None
        if callable(original):
            return bool(original(did))
        if callable(fn) and not getattr(fn, "_klanker_uid_revoke_wrapped", False):
            return bool(fn(did))
    except Exception as exc:  # noqa: BLE001
        log.warning("device %s transport-only credential cleanup failed: %s", did, exc)
    return False


def revoke_owner_machine(host, uid: str, target_id: str, *, node: str = "local") -> dict:
    """Revoke one owner-fleet machine across ALL its credentials and control rows.

    Accepts canonical ``host_id``, primary ``device_id``, or any secondary
    ``credential_id`` so multi-credential and credential-less machines never
    fail with 404 or leave an active sibling credential behind.
    """
    uid = str(uid or "").strip()
    target = str(target_id or "").strip()
    if not uid or not target:
        raise KeyError(f"unknown owner-fleet device: {target_id}")

    reconcile_user_machine_directory(host, strict=False)
    reconcile_user_device_directory(host, strict=False)

    def _matches(row: Mapping[str, Any]) -> bool:
        return target in {
            str(row.get("host_id") or ""),
            str(row.get("device_id") or ""),
        } or target in [str(c) for c in (row.get("credential_ids") or [])] \
            or target in [str(c) for c in (row.get("host_id_aliases") or [])]

    machines = [m for m in list_user_machines(host, uid, strict=False) if _matches(m)]
    devices = [d for d in read_user_devices(host, uid, strict=False)
               if str(d.get("device_id") or "") == target]
    if not machines and not devices:
        raise KeyError(f"unknown owner-fleet device: {target_id}")

    cred_ids: set[str] = set()
    host_ids: set[str] = set()
    for m in machines:
        hid = str(m.get("host_id") or "").strip()
        if hid:
            host_ids.add(hid)
        for cid in (m.get("credential_ids") or []):
            cid = str(cid or "").strip()
            if cid:
                cred_ids.add(cid)
    for d in devices:
        did = str(d.get("device_id") or "").strip()
        if did:
            cred_ids.add(did)
    if not cred_ids and target:
        cred_ids.add(target)

    now = utc_now()
    transport_revoked = False
    control_changed = False
    for cid in sorted(cred_ids):
        res = revoke_device_transport_and_control(host, cid, node=node)
        transport_revoked = transport_revoked or bool(res.get("transport_revoked"))
        control_changed = control_changed or bool(res.get("control_changed"))
    for hid in sorted(host_ids):
        control_changed = merge_user_machine(
            host, uid, hid, status="revoked", revoked_at=now, node=node
        ) or control_changed
    compiled = reconcile_user_sync_hosts(host, node=node, force=True)
    _wake_user_sync()
    return {
        "ok": True,
        "device_id": sorted(cred_ids)[0] if cred_ids else target,
        "host_id": sorted(host_ids)[0] if host_ids else "",
        "credential_ids": sorted(cred_ids),
        "status": "revoked",
        "transport_revoked": transport_revoked,
        "control_changed": control_changed,
        "sync_hosts": list(compiled.get("hosts") or []),
    }


def set_user_machine_hub_role(host, uid: str, hub_host_id: str, *, node: str = "local") -> bool:
    """Set ``hub_host_id`` to ``role='hub'`` and demote other active owner machines to ``host``."""
    uid = str(uid or "").strip()
    hub_hid = str(hub_host_id or "").strip()
    if not uid or not hub_hid:
        return False
    changed = False
    for row in read_user_machines(host, uid, strict=False):
        hid = str(row.get("host_id") or "").strip()
        if not hid:
            continue
        if hid == hub_hid:
            changed = merge_user_machine(
                host, uid, hid, role="hub", status="active",
                hub_transfer=None, node=node) or changed
        elif str(row.get("role") or "") == "hub":
            changed = merge_user_machine(
                host, uid, hid, role="host", node=node) or changed
    if not any(str(r.get("host_id") or "") == hub_hid for r in read_user_machines(host, uid, strict=False)):
        changed = merge_user_machine(
            host, uid, hub_hid, role="hub", status="active", node=node) or changed
    if changed:
        _wake_user_sync()
    return changed


def request_hub_transfer(
    host,
    uid: str,
    target_host_id: str,
    *,
    from_host_id: str,
    target_url: str = "",
    node: str = "local",
) -> dict:
    """Write a signed owner-plane hub-transfer request for ``target_host_id``."""
    import uuid as _uuid

    uid = str(uid or "").strip()
    target = str(target_host_id or "").strip()
    if not uid or not target:
        raise ValueError("uid and target_host_id are required")
    req = {
        "target_host_id": target,
        "from_host_id": str(from_host_id or "").strip(),
        "target_url": str(target_url or "").strip().rstrip("/"),
        "requested_at": utc_now(),
        "nonce": _uuid.uuid4().hex[:16],
    }
    patch: dict[str, Any] = {"hub_transfer": req}
    if req["target_url"]:
        patch["advertised_url"] = req["target_url"]
    merge_user_machine(host, uid, target, node=node, **patch)
    _wake_user_sync()
    return req


def clear_hub_transfer(host, uid: str, target_host_id: str, *, node: str = "local") -> bool:
    uid = str(uid or "").strip()
    target = str(target_host_id or "").strip()
    if not uid or not target:
        return False
    changed = merge_user_machine(host, uid, target, hub_transfer=None, node=node)
    if changed:
        _wake_user_sync()
    return changed


def dismiss_revoked_device(host, uid: str, target_id: str) -> dict:
    """Dismiss one revoked machine/credential without reopening its negative ACL."""
    uid = str(uid or "").strip()
    target = str(target_id or "").strip()
    if not uid or not target:
        raise KeyError(f"unknown device: {target_id}")

    def matches_machine(row: Mapping[str, Any]) -> bool:
        return target in {
            str(row.get("host_id") or ""),
            str(row.get("device_id") or ""),
        } or target in [str(item) for item in (row.get("credential_ids") or [])] \
            or target in [str(item) for item in (row.get("host_id_aliases") or [])]

    machines = [row for row in list_user_machines(host, uid, strict=False)
                if matches_machine(row)]
    actual_machines = [row for row in read_user_machines(host, uid, strict=False)
                       if matches_machine(row)]

    related_ids: set[str] = {target}
    for row in [*machines, *actual_machines]:
        hid = str(row.get("host_id") or "").strip()
        did = str(row.get("device_id") or "").strip()
        if hid:
            related_ids.add(hid)
        if did:
            related_ids.add(did)
        for cid in (row.get("credential_ids") or []):
            cid = str(cid or "").strip()
            if cid:
                related_ids.add(cid)

    all_devices = [row for row in read_user_devices(host, uid, strict=False)
                   if str(row.get("device_id") or "") in related_ids]
    if not machines and not actual_machines and not all_devices:
        raise KeyError(f"unknown device: {target_id}")

    target_is_machine = any(
        str(row.get("host_id") or "") == target
        and str(row.get("device_id") or "") != target
        and target not in (row.get("credential_ids") or [])
        for row in [*machines, *actual_machines]
    )
    exact_devices = [row for row in all_devices
                     if str(row.get("device_id") or "") == target]
    machine_rows = machines or actual_machines
    credential_negative = any(
        str(row.get("status") or "active") == "revoked" for row in exact_devices
    ) or any(
        str(row.get("status") or "active") == "revoked"
        or target in (row.get("revoked_credential_ids") or [])
        for row in machine_rows
    )
    canonical_revoked = bool(machine_rows) and all(
        str(row.get("status") or "active") == "revoked" for row in machine_rows
    )
    if target_is_machine:
        if not canonical_revoked:
            matched = [*actual_machines, *all_devices]
            if not matched or any(str(row.get("status") or "active") != "revoked" for row in matched):
                raise ValueError("revoke device before deleting")
    elif not credential_negative:
        raise ValueError("revoke device before deleting")

    now = utc_now()
    try:
        node = str(host.host_id() or "local")
    except Exception:  # noqa: BLE001 - local projection actor fallback
        node = "local"
    changed = False

    if target_is_machine:
        for machine_row in actual_machines:
            hid = str(machine_row.get("host_id") or "").strip()
            if hid:
                changed = merge_user_machine(
                    host, uid, hid,
                    status="revoked",
                    revoked_at=str(machine_row.get("revoked_at") or now),
                    dismissed=True, dismissed_at=now, node=node) or changed
        if not actual_machines and machines:
            for synth in machines:
                hid = str(synth.get("host_id") or "").strip()
                if hid:
                    changed = merge_user_machine(
                        host, uid, hid,
                        display_name=str(synth.get("display_name") or hid),
                        credential_ids=list(synth.get("credential_ids") or []),
                        status="revoked",
                        revoked_at=str(synth.get("revoked_at") or now),
                        dismissed=True, dismissed_at=now, node=node) or changed
        devices_to_dismiss = all_devices
    else:
        # Credential deletion is credential-granular: sibling credentials and
        # the canonical machine survive. When no active sibling remains, the
        # machine is only hidden (dismissed), not retroactively revoked.
        devices_to_dismiss = exact_devices
        if not devices_to_dismiss:
            changed = merge_user_device(
                host, uid, target,
                status="revoked", revoked_at=now,
                dismissed=True, dismissed_at=now, node=node) or changed
        device_state = {
            str(row.get("device_id") or ""): row
            for row in read_user_devices(host, uid, strict=False)
        }
        for machine_row in machines:
            hid = str(machine_row.get("host_id") or "").strip()
            if not hid:
                continue
            siblings = [str(cid or "") for cid in (machine_row.get("credential_ids") or [])
                        if str(cid or "") and str(cid or "") != target]
            active_sibling = False
            for sibling in siblings:
                state = device_state.get(sibling) or {}
                if str(state.get("status") or "active") != "revoked" and not state.get("dismissed"):
                    active_sibling = True
                    break
            if not active_sibling:
                changed = merge_user_machine(
                    host, uid, hid,
                    dismissed=True, dismissed_at=now, node=node) or changed

    for device_row in devices_to_dismiss:
        did = str(device_row.get("device_id") or "").strip()
        if did:
            changed = merge_user_device(
                host, uid, did,
                status="revoked",
                revoked_at=str(device_row.get("revoked_at") or now),
                dismissed=True, dismissed_at=now, node=node) or changed
    _wake_user_sync()
    primary_host = str(
        (actual_machines[0] if actual_machines else (machines[0] if machines else {})).get("host_id") or ""
    )
    return {
        "ok": True,
        "changed": bool(changed),
        "device_id": target,
        "host_id": primary_host,
        "dismissed": True,
        "dismissed_at": now,
    }


def user_store_only_derivable_control_plane(user) -> bool:
    """True when apparent user-store content is only recomputable ownership rows.

    ``user_device:*`` and ``user_ws:*`` are projections/catalog facts derived
    from pairing plus the workspace registry. They must not make two unpaired
    fresh hosts look like two content-bearing human identities before the
    first owner-hello convergence. Real memory files or any other datom
    entity still count as content and preserve the fail-closed conflict.
    """
    try:
        memory = Path(user.memory)
        if memory.is_dir() and any(path.is_file() for path in memory.rglob("*")):
            return False
        store = Path(user.store_db)
        if not store.is_file() or store.stat().st_size == 0:
            return True
        import sqlite3

        conn = sqlite3.connect(f"file:{store}?mode=ro", uri=True)
        try:
            rows = conn.execute("SELECT e, a, v FROM datom").fetchall()
        except sqlite3.Error:
            return False
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - unreadable state is never fresh
        return False
    # chat_*: a retired copy of workspace messages.
    derivable = ("user_device:", "user_machine:", "user_ws:",
                 "chat_msg:", "chat_session:")
    # The boot migration seeds exactly one uncustomized main-client file and
    # then projects it.  Those default rows are derivable in the same sense as
    # the ownership catalog rows; created_at is only the local seed timestamp.
    # Any non-default mutable value remains genuine user content and preserves
    # the fail-closed both-content conflict.
    main_defaults = {
        "main_client:name": {"Klanker"},
        "main_client:avatar": {""},
        "main_client:default_model": {""},
        "main_client:system_prompt": {""},
        "main_client:voice_profile": {"{}"},
    }
    for entity, attr, value in rows:
        entity = str(entity or "")
        attr = str(attr or "")
        if entity.startswith(derivable):
            continue
        if entity != MAIN_CLIENT_ENTITY:
            return False
        if attr == "main_client:created_at":
            continue
        if str(value or "") not in main_defaults.get(attr, set()):
            return False
    return True


def install_owner_freshness_compat() -> None:
    """Treat recomputable ownership catalog rows as empty for owner adoption.

    The relay's freshness primitive is deliberately generic and counts every
    store row. Klanker's uid-v2 boot migration writes derivable control-plane
    rows before the first pairing hello; without this narrow compat both
    fresh sides misclassify as content-bearing and the required owner-fleet
    convergence deadlocks fail-closed.
    """
    try:
        from agents_relay import channel_client as cc
    except Exception:  # noqa: BLE001 - relay absent means no adoption path
        return
    original = getattr(cc, "_user_store_is_fresh", None)
    if not callable(original) or getattr(original, "_klanker_control_plane_wrapped", False):
        return

    def fresh(user):
        try:
            if user_store_only_derivable_control_plane(user):
                return True
        except Exception:  # noqa: BLE001 - fall through to the conservative relay read
            pass
        return bool(original(user))

    fresh._klanker_control_plane_wrapped = True  # type: ignore[attr-defined]
    cc._user_store_is_fresh = fresh


def install_device_revoke_compat() -> None:
    """Bridge relay transport revocation into the klanker uid control plane.

    The relay owns the registry/credential delete. Klanker owns the durable
    ``user_device:*`` status. The adapter imports ``revoke_device`` lazily on
    each DELETE, so wrapping the module function here is sufficient and keeps
    the integration entirely inside klanker.
    """
    try:
        import agents_relay.devices as devices
    except Exception:  # noqa: BLE001 - relay absent means no bridge to install
        return
    original = getattr(devices, "revoke_device", None)
    if not callable(original) or getattr(original, "_klanker_uid_revoke_wrapped", False):
        return

    def wrapped(device_id: str):
        revoked = original(device_id)
        if revoked:
            try:
                from agents_workspace import Host

                revoke_user_device_everywhere(
                    Host.from_env(), str(device_id), node=str(device_id))
                try:
                    from .wssync import _runtime

                    rt = _runtime()
                    if rt is not None and hasattr(rt, "notify"):
                        rt.notify()
                except Exception:  # noqa: BLE001 - next tick is still closed by store state
                    pass
            except Exception as exc:  # noqa: BLE001 - transport revoke remains truthful, next reconcile retries
                log.warning("device %s uid-control-plane revoke projection failed: %s",
                            device_id, exc)
        return revoked

    wrapped._klanker_uid_revoke_wrapped = True  # type: ignore[attr-defined]
    wrapped._klanker_original_revoke = original  # type: ignore[attr-defined]
    devices.revoke_device = wrapped


def _owner_channel_evidence(host, *, positive: bool = True) -> dict[str, dict]:
    """Flatten local transport/owner-link evidence by credential id.

    ``positive=False`` retains negative loopback facts while withdrawing local
    positive admission evidence; foreign user planes must never inherit owner
    transport authority merely because their rows replicate through this host.
    """
    out: dict[str, dict] = {}
    for host_id, credentials in _owner_machine_credentials(host).items():
        for did, meta in (credentials or {}).items():
            did = str(did or "").strip()
            if not did:
                continue
            row = dict(meta or {})
            row.setdefault("host_id", str(row.get("host_id") or host_id or ""))
            row["local_ipc"] = bool(row.get("local_ipc"))
            row["owner_link"] = bool(row.get("owner_link"))
            row["positive"] = bool(positive and not row["local_ipc"])
            out[did] = row
    return out


def project_user_fleet(
    host,
    uid: str,
    *,
    strict: bool = False,
    transport_fallback: bool | None = None,
) -> dict:
    """Compile one user's machines, execution targets, and channel credentials.

    This is the reusable management/dispatch seam. It performs no writes and
    never deletes or rewrites history. The result contract is documented in
    :mod:`klanker.fleet`: canonical ``machines`` include credentialless hubs
    and self; ``execution_targets`` are active machines; ``channel_credentials``
    are only first-class credentials admitted by user_device control rows or
    local transport/owner-link proof; ``bindings``/``blocked`` explain why
    historical aliases, local IPC, revoked rows, ambiguous rows, and bare
    host_ids are closed. Uncertainty closes only the affected credential.
    """
    uid = str(uid or "").strip()
    if transport_fallback is None:
        transport_fallback = bool(uid and uid == owner_uid(host, create=False))
    try:
        machine_rows = read_user_machines(host, uid, strict=strict)
    except Exception:
        if strict:
            raise
        machine_rows = []
    try:
        credential_rows = read_user_devices(host, uid, strict=strict)
    except Exception:
        if strict:
            raise
        credential_rows = []
    evidence = _owner_channel_evidence(host, positive=transport_fallback) if transport_fallback or uid == owner_uid(host, create=False) else {}
    return compile_fleet_projection(
        uid,
        machine_rows,
        credential_rows,
        channel_evidence=evidence,
        own_host_id=_own_host_id(host),
    )


def read_user_devices_with_machines(
    host,
    uid: str,
    *,
    strict: bool = False,
    transport_fallback: bool | None = None,
) -> list[dict]:
    """Compatibility read of channel credentials plus typed history.

    Rows with ``eligible``/``channel_eligible`` true are first-class channel
    credentials. Alias-only machine bindings are still returned as inert
    ``status == "historical"`` rows so legacy identity classification can
    recognize an owner's older computers, but they never authorize transport.
    Bare machine host_ids and credentialless execution targets are not device
    rows. Active and revoked first-class rows are both returned so downstream
    membership compilation can apply negative credential evidence without
    reopening siblings.
    """
    projection = project_user_fleet(
        host, uid, strict=strict, transport_fallback=transport_fallback
    )
    rows = list(projection.get("channel_credentials") or [])
    rows.extend(projection.get("historical_credentials") or [])
    return sorted(rows, key=lambda row: str(row.get("device_id") or ""))

def _fleet_target_aliases(machines: list[dict]) -> tuple[dict[str, str], dict[str, dict]]:
    """Map typed historical spellings to active canonical execution targets.

    Only same-user typed evidence participates: ``host_id_aliases``,
    ``binding_ids``/``credential_ids``, and eligible channel ids. A shared DID
    is never sufficient on its own; reset hub spelling additionally requires
    the credentialless server-hub shape already validated by the projection.
    """
    active = [dict(row or {}) for row in machines or []
              if _machine_active(row or {}) and str((row or {}).get("host_id") or "")]
    canonical: dict[str, str] = {}
    machine_by_target: dict[str, dict] = {}
    for row in active:
        host_id = str(row.get("host_id") or "")
        # Reset inference happened once in the fleet kernel. Re-deriving it
        # here with a looser shape would reopen stale/revoked spellings.
        target = str(row.get("execution_alias_of") or host_id)
        canonical[host_id] = target
        machine_by_target.setdefault(target, row)
    claims: dict[str, set[str]] = {}
    for row in active:
        host_id = str(row.get("host_id") or "")
        target = canonical.get(host_id, host_id)
        ids = {host_id}
        for key in ("host_id_aliases", "binding_ids", "credential_ids", "channel_ids", "eligible_channel_ids"):
            ids.update(str(item or "").strip() for item in (row.get(key) or []) if str(item or "").strip())
        for alias in ids - {""}:
            claims.setdefault(alias, set()).add(target)
    return (
        {alias: sorted(targets)[0] for alias, targets in claims.items() if len(targets) == 1},
        machine_by_target,
    )


def _workspace_session_host_ids(ws) -> set[str]:
    """Durable ``session:host`` binding spellings in one workspace store."""
    if ws is None:
        return set()
    store = ws.dir / "store.db"
    if not store.is_file():
        return set()
    conn = _connect_store_readonly(store)
    try:
        return {
            str(value or "").strip()
            for (value,) in conn.execute(
                "SELECT v FROM v_current WHERE a = 'session:host'")
            if str(value or "").strip()
        }
    finally:
        conn.close()


def _workspace_execution_tokens(ws, payload: dict) -> tuple[str, str]:
    """Owner/default execution spellings from the workspace object or payload."""
    owner = str(((getattr(ws, "execution", None) or {}) if ws is not None else {}).get("owner") or "")
    default = str(getattr(ws, "default_host", "") or "") if ws is not None else ""
    owner = owner or str(payload.get("owner") or "")
    default = default or str(payload.get("default_host") or "")
    return owner, default


def _workspace_permitted_host_ids(host, ws, payload: dict) -> tuple[set[str], set[str]]:
    """(admitted channel/member ids, execution/binding aliases) for wire scope.

    Effective workspace membership comes from the fail-closed compiler, not
    from the legacy JSON projection alone. Owner/default and durable session
    bindings are pre-existing execution spellings and may be repeated as
    aliases, but they never admit additional sibling credentials.
    """
    owner, default = _workspace_execution_tokens(ws, payload)
    bindings = {item for item in (owner, default) if item}
    bindings.update(_workspace_session_host_ids(ws))
    admitted: set[str] = set()
    if ws is not None:
        admitted.update(str(item or "").strip() for item in compile_workspace_devices(host, ws, strict=False) if str(item or "").strip())
    else:
        for key in ("sync_hosts",):
            rows = payload.get(key)
            if isinstance(rows, list):
                admitted.update(str(item or "").strip() for item in rows if str(item or "").strip())
    return admitted, bindings


def _row_ids(row: dict) -> set[str]:
    ids = {
        str(row.get("device_id") or "").strip(),
        str(row.get("host_id") or "").strip(),
    }
    for key in ("aliases",):
        value = row.get(key)
        if isinstance(value, list):
            ids.update(str(item or "").strip() for item in value if str(item or "").strip())
    return ids - {""}


def _normalize_wire_alias_row(row: dict) -> dict:
    out = dict(row)
    aliases = out.get("aliases")
    if not isinstance(aliases, list):
        # ``machine_aliases`` was the abandoned wire shape. It may be useful
        # evidence to an old producer, but it is not trustworthy disclosure
        # scope; never copy it into the canonical ``aliases`` field.
        aliases = {
            str(out.get("device_id") or "").strip(),
            str(out.get("host_id") or "").strip(),
        }
    out["aliases"] = sorted({str(item or "").strip() for item in aliases if str(item or "").strip()})
    out.pop("machine_aliases", None)
    return out


def project_workspace_host_payload(host, payload: dict, *, ws=None) -> dict:
    """Project relay workspace-host rows onto canonical execution machines.

    This presentation projection never adds a machine that was not already
    named by workspace evidence. ``aliases`` is the single wire alias field:
    it contains the canonical target id plus only effective workspace member
    ids, pre-existing owner/default/session binding aliases, or the caller's
    own self spelling. Other historical credentials remain internal typed
    fleet evidence and are never disclosed. Projection errors are loud to the
    caller; there is no raw-payload fallback that could bypass this scope.
    """
    if not isinstance(payload, dict) or not isinstance(payload.get("hosts"), list):
        return payload
    uid = owner_uid(host, create=False)
    if not uid:
        out = dict(payload)
        out["hosts"] = [_normalize_wire_alias_row(row) if isinstance(row, dict) else row
                        for row in payload.get("hosts") or []]
        return out
    if ws is None:
        ws_id = str(payload.get("workspace") or "")
        if ws_id:
            ws = host.workspace(ws_id)
    projection = project_user_fleet(host, uid, strict=True)
    machines = list(projection.get("execution_targets") or [])
    target_by_alias, machine_by_target = _fleet_target_aliases(machines)
    normalized = []
    for index, raw in enumerate(payload.get("hosts") or []):
        if isinstance(raw, dict):
            normalized.append((index, _normalize_wire_alias_row(raw)))
        else:
            normalized.append((index, raw))
    if not target_by_alias:
        out = dict(payload)
        out["hosts"] = [row for _pos, row in normalized]
        return out

    admitted, binding_tokens = _workspace_permitted_host_ids(host, ws, payload)
    grouped: dict[str, list[tuple[int, dict]]] = {}
    passthrough: list[tuple[int, dict]] = []
    for index, row in normalized:
        if not isinstance(row, dict):
            passthrough.append((index, row))
            continue
        ids = _row_ids(row)
        target = next((target_by_alias[item] for item in sorted(ids) if item in target_by_alias), "")
        if target:
            grouped.setdefault(target, []).append((index, row))
        else:
            passthrough.append((index, row))

    owner, default = _workspace_execution_tokens(ws, payload)

    out_rows: list[tuple[int, dict]] = []
    for target, items in sorted(grouped.items(), key=lambda item: min(pos for pos, _row in item[1])):
        rows = [row for _pos, row in items]
        machine = machine_by_target.get(target) or {}
        internal_aliases = {alias for alias, mapped in target_by_alias.items() if mapped == target}
        input_ids = set().union(*(_row_ids(item) for item in rows)) if rows else set()
        admitted_permitted = admitted & internal_aliases
        binding_permitted = binding_tokens & internal_aliases
        permitted = admitted_permitted | binding_permitted
        if machine.get("is_self") and target in input_ids:
            # The physical caller may be shown as an execution target even
            # though its bare host_id is not channel membership. Only the
            # kernel-computed canonical self id receives this exception; a
            # row-level self claim or reset spelling never does.
            permitted = set(permitted) | {target}
        if not permitted:
            # A canonical fleet machine that is neither an effective member
            # nor named by an existing execution binding is not selectable.
            continue

        eligible = [
            str(item or "").strip()
            for item in (machine.get("eligible_channel_ids") or machine.get("channel_ids") or [])
            if str(item or "").strip()
        ]
        eligible_permitted = sorted(item for item in eligible if item in admitted_permitted)
        if eligible_permitted:
            online_by_id = {
                str(row.get("device_id") or ""): bool(row.get("online"))
                for row in rows
                if str(row.get("device_id") or "")
            }
            selected = sorted(
                eligible_permitted,
                key=lambda item: (not online_by_id.get(item, False), item),
            )[0]
        else:
            # Without an admitted live channel the canonical execution target
            # is the row identity. Owner/default/session spellings remain
            # aliases; they are never promoted into ``device_id`` merely
            # because an old binding names them.
            selected = target

        representative = next((row for row in rows if str(row.get("device_id") or "") == selected), None)
        if representative is None:
            representative = next((row for row in rows if str(row.get("host_id") or "") == target), rows[0])
        row = dict(representative)
        row["device_id"] = selected
        row["host_id"] = target
        row["label"] = str(machine.get("display_name") or machine.get("label") or row.get("label") or selected)
        row["self"] = bool(machine.get("is_self"))
        online = any(bool(item.get("online")) for item in rows) or bool(row["self"])
        row["online"] = online
        if online:
            row["status"] = next((str(item.get("status") or "") for item in rows
                                  if bool(item.get("online")) and str(item.get("status") or "")), "online")
        elif str(row.get("status") or "") != "offline":
            row["status"] = "offline"
        try:
            row["last_seen"] = max(float(item.get("last_seen") or 0) for item in rows)
        except (TypeError, ValueError):
            pass
        if any(str(item.get("via") or "") == "channel" for item in rows):
            row["via"] = "channel"
        leases = []
        seen_leases = set()
        for item in rows:
            for lease in (item.get("leases") or []):
                if not isinstance(lease, dict):
                    continue
                key = (str(lease.get("session") or ""), str(lease.get("run_id") or ""), str(lease.get("fence") or ""))
                if key not in seen_leases:
                    seen_leases.add(key)
                    leases.append(dict(lease))
        row["leases"] = leases
        if owner and owner in internal_aliases:
            row["role"] = "owner"
        elif default and default in internal_aliases:
            row["role"] = "default"
        elif row["self"] and str(row.get("role") or "") == "member":
            row["role"] = "host"
        visible_aliases = {target, selected} | set(binding_permitted) | (set(admitted_permitted) & input_ids)
        row["aliases"] = sorted(item for item in visible_aliases if item)
        row.pop("machine_aliases", None)
        row.pop("stale", None)
        out_rows.append((min(pos for pos, _row in items), row))

    wire_scope = set(admitted) | set(binding_tokens)
    blocked_ids = {
        str(item or "").strip()
        for item in (projection.get("blocked") or {})
        if str(item or "").strip()
    }
    canonical_target_ids = set(machine_by_target)
    scoped_passthrough: list[tuple[int, dict]] = []
    for index, row in passthrough:
        if not isinstance(row, dict):
            scoped_passthrough.append((index, row))
            continue
        scoped = dict(row)
        selected_id = str(scoped.get("device_id") or "").strip()
        if selected_id in blocked_ids and selected_id not in canonical_target_ids and not scoped.get("self"):
            # Negative owner-fleet evidence is not a guest/legacy row.  The
            # route layer already fails closed; the picker must not reoffer
            # the same spelling as an independent unknown host.
            continue
        explicit = {
            str(scoped.get("device_id") or "").strip(),
            str(scoped.get("host_id") or "").strip(),
        } - {""}
        aliases = {
            str(item or "").strip()
            for item in (scoped.get("aliases") or [])
            if str(item or "").strip()
        }
        scoped["aliases"] = sorted(explicit | (aliases & wire_scope))
        scoped_passthrough.append((index, scoped))

    merged = sorted([*out_rows, *scoped_passthrough], key=lambda item: item[0])
    out = dict(payload)
    out["hosts"] = [row for _pos, row in merged]
    return out


def install_atomic_workspace_admission() -> bool:
    """Patch Workspace.allows_device onto the uid EffectiveDeviceSet seam.

    agents-workspace's legacy method reads only the one-release JSON
    projection. Pairing/replication writes the uid control plane first, so
    waiting for that projection caused a transient 403 on a freshly paired
    owner machine. This wrapper evaluates the same fail-closed compiler used
    by hub op ingest; the legacy projection remains only the compiler's
    explicit pre-control-plane compatibility input. It never widens local
    workspaces, never reopens alias-only/credentialless rows, and never
    overrides revoked/excluded rows.
    """
    try:
        from agents_workspace import Host, Workspace
    except Exception:  # noqa: BLE001 - workspace package absent in narrow unit tests
        return False
    original = Workspace.allows_device
    if getattr(original, "_klanker_atomic_admission", False):
        return True

    def allows_device(self, device_id: str) -> bool:
        device_id = str(device_id or "").strip()
        if not device_id:
            return False
        try:
            syncable = getattr(self, "is_syncable", None)
            if callable(syncable) and not syncable():
                return False
        except Exception:  # noqa: BLE001
            return False
        try:
            host = getattr(self, "host", None) or Host.from_env()
            return device_id in compile_workspace_devices(host, self, strict=False)
        except Exception:  # noqa: BLE001 - compile uncertainty is denial
            return False

    allows_device._klanker_atomic_admission = True  # type: ignore[attr-defined]
    allows_device._klanker_original = original  # type: ignore[attr-defined]
    Workspace.allows_device = allows_device
    return True


def owner_fleet_device_row(host, uid: str, device_id: str) -> dict | None:
    """One effective owner-fleet credential row, or None when unknown."""
    device_id = str(device_id or "").strip()
    if not uid or not device_id:
        return None
    rows = [row for row in read_user_devices_with_machines(host, uid)
            if str(row.get("device_id") or "") == device_id]
    return dict(rows[0]) if rows else None


def reconcile_user_sync_hosts(host=None, *, node: str = "local", force: bool = False,
                             device_rows: list[dict] | None = None) -> dict:
    """Compile ``user.json.sync_hosts`` from eligible channel credentials.

    The legacy JSON list remains a projection, never independent proof.
    Unknown operator rows are still preserved, but rows with negative fleet
    evidence — alias-only machine bindings, credentialless host ids, local IPC,
    revocation, or ambiguous machine ownership — are subtracted atomically.
    ``device_rows`` is accepted for one-release caller compatibility and no
    longer bypasses the fail-closed fleet projection.
    """
    del node, device_rows
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    uid = owner_uid(host, create=False)
    if not uid or not host.user_exists(uid):
        return {"changed": False, "hosts": [], "reason": "no-owner-user"}
    user = host.user(uid)
    existing = {str(d).strip() for d in (user.sync_hosts or ()) if str(d).strip()}
    projection = project_user_fleet(host, uid, transport_fallback=uid_v2_complete(host))
    devices = list(projection.get("channel_credentials") or [])
    if not devices and not projection.get("machines") and not existing:
        return {"changed": False, "hosts": [], "reason": "no-user-device-rows"}
    revoked = {str(r.get("device_id") or "") for r in devices if r.get("status") == "revoked"}
    active = {
        str(r.get("device_id") or "")
        for r in devices
        if r.get("status") == "active" and r.get("eligible")
    }
    blocked = {str(item) for item in (projection.get("blocked") or {}) if str(item)}
    negative = (revoked | blocked) - {""}
    if force or uid_v2_complete(host):
        desired = sorted((existing - negative) | active)
    else:
        # Pre-cutover user.json is still authority for unknown rows. Negative
        # fleet proof is stronger than that union, while unproven operator
        # state remains untouched.
        desired = sorted(existing - negative)
    if set(existing) == set(desired) and user.sync_policy == "synced":
        return {"changed": False, "hosts": desired, "reason": "already-compiled"}
    host.update_user(uid, sync_policy="synced", sync_hosts=desired)
    return {"changed": True, "hosts": desired, "reason": "compiled"}

def enroll_local_workspaces(host=None, *, node: str = "local") -> dict:
    """Additively enroll every local workspace in the owner ``user_ws`` catalog.

    Replication itself is the set-union merge: each workspace is one entity, so
    two pre-existing device catalogs converge as ``A ∪ B`` rather than either
    side overwriting the other's list.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    uid = owner_uid(host, create=False)
    if not uid:
        return {"uid": "", "enrolled": [], "changed": False}
    known_roles = {str(row.get("workspace_id") or ""): str(row.get("role") or "")
                   for row in read_user_workspaces(host, uid)}
    enrolled = []
    changed = False
    for ws in host.list_workspaces():
        try:
            member_row = next((row for row in read_workspace_members(ws)
                               if row.get("uid") == uid), None)
            role = str((member_row or {}).get("role") or "")
            if not role and _workspace_owned_by_local_user(host, ws, uid):
                role = "owner"
            if not role:
                # Not known here yet: a guess never replaces what is written.
                role = known_roles.get(str(ws.id)) or "member"
            origin_host_id = str(getattr(ws, "origin_host_id", "") or _own_host_id(host))
            ws_label = str(getattr(ws, "label", "") or "").strip()
            if upsert_user_workspace(host, uid, str(ws.id), node=node, role=role,
                                     origin_host_id=origin_host_id, label=ws_label):
                changed = True
            enrolled.append(str(ws.id))
        except Exception as exc:  # noqa: BLE001
            log.warning("user %s: user_ws enrollment failed for %s: %s", uid, ws.id, exc)
    return {"uid": uid, "enrolled": sorted(enrolled), "changed": changed}


def local_transport_device_ids(host) -> set[str]:
    own, _legacy = owner_link_device_ids(host)
    return set(own)


def local_discovery_exclusions(host) -> set[str]:
    """Workspace exclusions applying to this host's own transport identities."""
    data = read_device_sync(host).get("devices", {})
    own = local_transport_device_ids(host)
    # A pure hub has no upstream device id of its own; host-local config may
    # still carry exactly one row written through the operator API.
    candidates = set(own)
    if not candidates and len(data) == 1:
        candidates = set(data)
    out: set[str] = set()
    metadata_only = False
    replicated: dict[str, dict] = {}
    uid = owner_uid(host, create=False)
    if uid:
        replicated = {row.get("device_id"): row for row in read_user_devices(host, uid)
                      if row.get("device_id")}
    for device_id in candidates:
        row = data.get(device_id) if isinstance(data.get(device_id), dict) else {}
        out.update(str(ws) for ws in (row.get("excluded_workspaces") or []) if str(ws))
        if str(row.get("sync_mode") or "full") in ("metadata-only", "excluded"):
            metadata_only = True
        replicated_row = replicated.get(device_id) or {}
        out.update(str(ws) for ws in (replicated_row.get("excluded_workspaces") or []) if str(ws))
        if str(replicated_row.get("sync_mode") or "full") in ("metadata-only", "excluded"):
            metadata_only = True
    if metadata_only:
        out.add("*")
    return out


def catalog_workspace_ids(host, uid: str) -> frozenset[str]:
    """Auto-subscribe set from the replicated user catalog minus local opt-out."""
    from agents_workspace.membership import resolve_user_workspace_ids

    exclusions = local_discovery_exclusions(host)
    if "*" in exclusions:
        return frozenset()
    rows = read_user_workspaces(host, uid)
    return resolve_user_workspace_ids(uid, rows, exclusions)


def _workspace_owned_by_local_user(host, ws, uid: str) -> bool:
    owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
    if owner and owner != "local":
        # Computers of one person are not all paired with each other. The
        # replicated device list proves the owner device, and it counts more
        # than a catalog role that a computer wrote before it had the list.
        try:
            projection = project_user_fleet(host, uid)
            if any(row.get("device_id") == owner and row.get("status") == "active"
                   for row in projection.get("channel_credentials") or []):
                return True
            # Canonical machine identity also proves ownership. Historical
            # credential aliases are execution-owner spellings, not sync
            # channels; they may prove the workspace belongs to this user's
            # machine, but never gain transport from this branch.
            for machine in projection.get("machines") or []:
                if str(machine.get("status") or "active") != "active":
                    continue
                ids = {str(machine.get("host_id") or "")}
                ids.update(str(item or "") for item in (machine.get("credential_ids") or []))
                if owner in ids - {""}:
                    return True
        except Exception:  # noqa: BLE001 - no proof here, the checks below decide
            pass
    try:
        catalog = next((row for row in read_user_workspaces(host, uid)
                        if row.get("workspace_id") == str(ws.id)), None)
        if catalog and str(catalog.get("role") or "") in ("member", "guest"):
            return False
    except Exception:  # noqa: BLE001 - catalog uncertainty falls through to workspace proof
        pass
    if not owner or owner == "local":
        return True
    try:
        if owner == str(host.host_id() or ""):
            return True
    except Exception:  # noqa: BLE001
        pass
    fleet = set(paired_host_devices(host)) | local_transport_device_ids(host)
    return owner in fleet or owner == uid


def uid_v2_complete(host) -> bool:
    return (Path(host.dir) / ".uid-v2-complete").is_file()


def mark_uid_v2_complete(host) -> None:
    path = Path(host.dir) / ".uid-v2-complete"
    path.write_text(utc_now() + "\n", encoding="utf-8")


def _has_upstream_hub_links(host) -> bool:
    """True when this host is a spoke and another hub owns the member set."""
    try:
        rows = json.loads((Path(host.clients) / "hubs.json").read_text(encoding="utf-8"))
        return bool((rows or {}).get("hubs") or {})
    except (OSError, ValueError, TypeError):
        return False


def compile_workspace_devices(host, ws, *, strict: bool = True) -> frozenset[str]:
    """Compile one workspace's EffectiveDeviceSet.

    Before the uid migration has written any control-plane rows, the legacy
    ``sync_hosts`` projection remains the closed member set. Once uid rows
    exist, compilation is strict: membership and device ownership must both
    prove access.

    A person can have more than one user id until a new device has taken over
    the one of the hub, so every active member row counts. Rows of other
    people are revoked when an old share ends (:mod:`klanker.share_end`).
    For a workspace with several members a spoke keeps projection rows it
    does not know: its ignorance never makes the announce smaller.
    """
    from agents_workspace.membership import resolve_effective_devices

    uid = owner_uid(host, create=False)
    persisted_members = read_workspace_members(ws)
    members = [dict(row) for row in persisted_members]
    if uid and _workspace_owned_by_local_user(host, ws, uid) and not any(
        row.get("uid") == uid and row.get("role") == "owner" for row in members
    ):
        members.append({
            "uid": uid,
            "role": "owner",
            "status": "active",
        })
    uids = {str(row.get("uid") or "") for row in members if str(row.get("uid") or "")}
    fleet_by_uid = {member_uid: project_user_fleet(host, member_uid, strict=strict) for member_uid in sorted(uids)}
    devices_by_uid = {
        member_uid: list((projection or {}).get("channel_credentials") or [])
        for member_uid, projection in fleet_by_uid.items()
    }
    active_member_uids = {
        str(row.get("uid") or "")
        for row in members
        if str(row.get("uid") or "") and str(row.get("status") or "active") == "active"
    }
    claims_by_device: dict[str, set[str]] = {}
    for member_uid in sorted(active_member_uids):
        for row in devices_by_uid.get(member_uid) or []:
            device_id = str(row.get("device_id") or "")
            if device_id and row.get("eligible") and str(row.get("status") or "active") == "active":
                claims_by_device.setdefault(device_id, set()).add(member_uid)
    conflicted_device_ids = {
        device_id for device_id, claimants in claims_by_device.items() if len(claimants) > 1
    }
    if conflicted_device_ids:
        # Equal spellings in two active user planes are not a merge and not a
        # share heuristic: the credential ownership is ambiguous, so the id
        # closes everywhere in this workspace instead of guessing a claimant.
        devices_by_uid = {
            member_uid: [
                row for row in rows
                if str(row.get("device_id") or "") not in conflicted_device_ids
            ]
            for member_uid, rows in devices_by_uid.items()
        }
    # Negative evidence is uid-scoped like positive ownership. A foreign or
    # hostile member plane must never delete the owner's unknown/projection
    # rows by re-claiming the same spelling; the owner plane is authoritative
    # for owner-fleet cleanup on this host.
    blocked_channel_ids = {
        str(item)
        for item in ((fleet_by_uid.get(uid) or {}).get("blocked") or {})
        if str(item)
    } if uid else set()
    blocked_channel_ids = set(blocked_channel_ids) | set(conflicted_device_ids)
    legacy_hosts = frozenset(str(d) for d in (getattr(ws, "sync_hosts", None) or ()) if str(d))
    control_plane_present = bool(persisted_members) or any(devices_by_uid.values()) or any(
        any((projection or {}).get(key) for key in (
            "machines", "historical_credentials", "bindings", "blocked"))
        for projection in fleet_by_uid.values())
    if not control_plane_present and not uid_v2_complete(host):
        # Migration compatibility: a pre-OWN workspace has only sync_hosts.
        # Treat it as legacy until usermigrate writes uid rows. This is not an
        # open fallback — it is exactly the old closed set.
        return legacy_hosts
    effective = frozenset(resolve_effective_devices(
        str(ws.id),
        members,
        devices_by_uid,
        local_exclusions=_local_device_config_rows(host),
    ))
    policy = str(getattr(ws, "sync_policy", "") or "").strip().lower()
    if policy != "shared":
        try:
            shared_fn = getattr(ws, "is_shared", None)
            if callable(shared_fn) and shared_fn():
                policy = "shared"
        except Exception:  # noqa: BLE001 - unknown privacy shape stays strict
            policy = ""
    if policy != "shared":
        return effective

    controlled = {
        str(row.get("device_id") or "")
        for rows in devices_by_uid.values()
        for row in (rows or ())
        if str(row.get("device_id") or "")
    }
    projection_only = frozenset(
        d for d in legacy_hosts
        if d not in controlled and d not in blocked_channel_ids
    )
    if _has_upstream_hub_links(host):
        # Spokes never turn local registry ignorance into a smaller announce.
        return frozenset(effective | projection_only)
    return effective


def project_workspace_devices(host, ws, devices, *, cataloged: bool = False) -> bool:
    """Write the one-release legacy ``sync_hosts`` read projection."""
    desired = sorted(str(d) for d in (devices or ()) if str(d))
    # Callers often reuse the Workspace object they passed to the compiler.
    # host.update_workspace does not mutate that object, so idempotence must
    # be judged against the durable workspace row, not stale caller memory.
    fresh = host.workspace(str(ws.id))
    current = sorted(str(d) for d in (getattr(fresh, "sync_hosts", None) or ()) if str(d))
    policy = str(getattr(fresh, "sync_policy", "local") or "local")
    desired_policy = policy
    if cataloged and policy == "local":
        desired_policy = "synced"
    if desired == current and desired_policy == policy:
        return False
    kwargs = {"sync_hosts": desired}
    if desired_policy != policy:
        kwargs["sync_policy"] = desired_policy
    host.update_workspace(str(ws.id), **kwargs)
    return True


def _archived_rows_for_workspace(host, ws_id: str) -> list[dict]:
    try:
        rows = host.list_archived_workspaces()
    except Exception:  # noqa: BLE001 - older/broken host exposes no archive list
        return []
    return [row for row in rows if str(row.get("id") or "") == str(ws_id)]


def repair_self_stamped_origin(host, ws_id: str, authoritative_origin: str) -> bool:
    """Repair a synced workspace whose local origin was self-stamped.

    The first non-empty origin is immutable for ordinary writes.  This helper
    is the explicit reconciliation exception for the legacy race where a
    replica materialized a workspace before the authoritative catalog origin
    arrived and then stamped itself as the origin.
    """
    authoritative_origin = str(authoritative_origin or "").strip()
    own = _own_host_id(host)
    if not authoritative_origin or authoritative_origin == own:
        return False
    try:
        ws = host.workspace(str(ws_id))
    except Exception:  # noqa: BLE001 - absent/broken workspace has nothing to repair
        return False
    current = str(getattr(ws, "origin_host_id", "") or "").strip()
    policy = str(getattr(ws, "sync_policy", "local") or "local").strip().lower()
    if policy == "local" or (current and current != own):
        return False
    try:
        update = getattr(host, "update_workspace", None)
        if not callable(update):
            raise ValueError("origin_host_id is immutable")
        update(str(ws_id), origin_host_id=authoritative_origin)
    except ValueError as exc:
        if "origin_host_id is immutable" not in str(exc):
            raise
        workspace_file = getattr(ws, "workspace_file", None)
        if workspace_file is None:
            base = getattr(ws, "path", None) or getattr(ws, "dir", None)
            if callable(base):
                base = base()
            if not base:
                return False
            workspace_file = Path(base) / "workspace.json"
        meta = _read_json(Path(workspace_file))
        if not meta:
            return False
        meta["origin_host_id"] = authoritative_origin
        _atomic_json_write(Path(workspace_file), meta)
    return True


def _has_unrestored_local_tombstone(host, uid: str, ws_id: str, catalog_epoch) -> bool:
    """True when local catalog history condemns this id at/after a stale active row.

    Lifecycle epochs are the semantic ordering for deletion/restoration; HLC
    ordering alone can let an older active row arrive after a newer tombstone.
    The local append-only datom history is therefore consulted before passive
    materialization.  A tombstone blocks until reconstructed ACTIVE state with
    a strictly higher lifecycle epoch proves an explicit restore.
    """
    try:
        catalog_epoch = int(catalog_epoch or 0)
    except (TypeError, ValueError):
        catalog_epoch = 0
    path = user_store_path(host, uid)
    if not Path(path).is_file():
        return False
    entity = user_ws_entity(uid, ws_id)
    conn = _connect_store_readonly(Path(path), timeout=0.25)
    try:
        rows = conn.execute(
            "SELECT tx, a, v, added, ord FROM datom"
            " WHERE e = ? AND a IN ('user_ws:status', 'user_ws:lifecycle_epoch')"
            " ORDER BY ord, tx",
            (entity,),
        ).fetchall()
    finally:
        conn.close()

    txs: dict[tuple[str, int], dict[str, list[tuple[bool, str]]]] = {}
    for tx, attr, value, added, ord_key in rows:
        key = (str(ord_key or ""), int(tx or 0))
        txs.setdefault(key, {}).setdefault(str(attr), []).append((bool(added), str(value or "")))

    status = ""
    epoch = 0
    active_epochs: list[int] = []
    tombstone_epochs: list[int] = []
    for key in sorted(txs):
        attrs = txs[key]
        if "user_ws:status" in attrs:
            assertions = [value for added, value in attrs["user_ws:status"] if added]
            status = assertions[-1] if assertions else ""
        if "user_ws:lifecycle_epoch" in attrs:
            assertions = [value for added, value in attrs["user_ws:lifecycle_epoch"] if added]
            try:
                epoch = int(assertions[-1]) if assertions else 0
            except (TypeError, ValueError):
                epoch = 0
        if status in ("archived", "deleted"):
            tombstone_epochs.append(epoch)
        elif status == "active":
            active_epochs.append(epoch)
    return any(
        tombstone_epoch >= catalog_epoch
        and not any(active_epoch > tombstone_epoch for active_epoch in active_epochs)
        for tombstone_epoch in tombstone_epochs
    )


def _apply_user_workspace_lifecycle(host, ws_id: str, status: str) -> bool:
    """Quiesce one local copy already condemned by the user catalog.

    The catalog row is authoritative in the user plane. This pass performs only
    the physical effect and intentionally suppresses fresh lifecycle datoms:
    re-minting them here would create echo storms without adding truth.
    """
    from .ws_lifecycle import _quiesce_workspace_workers, suppress_lifecycle_writes

    changed = False
    _quiesce_workspace_workers(str(ws_id))
    with suppress_lifecycle_writes():
        if status == "deleted":
            if host.workspace_exists(ws_id):
                host.delete(ws_id, hard=True)
                changed = True
            for row in _archived_rows_for_workspace(host, ws_id):
                archive_id = str(row.get("archive_id") or "")
                if archive_id:
                    host.purge_archived_workspace(archive_id)
                    changed = True
        elif status == "archived" and host.workspace_exists(ws_id):
            host.delete(ws_id)
            changed = True
    return changed


def reconcile_user_wide_state(host=None, *, node: str = "local") -> dict:
    """One additive ownership reconcile pass used by the serve sync tick.

    Steps are deliberately ordered: mirror devices, enroll local workspaces,
    apply terminal catalog tombstones, merge/compile the user sync projection,
    materialize missing ACTIVE catalog rows, then compile every workspace's
    legacy device projection. Archived/deleted rows are never materialized.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    stats = {"uid": "", "devices": [], "cataloged": [], "created": [],
             "projected": [], "lifecycle_applied": [], "changed": False}
    uid = owner_uid(host, create=False)
    stats["uid"] = uid
    if not uid:
        return stats
    machine_stats = reconcile_user_machine_directory(host, node=node)
    stats["machines"] = list(machine_stats.get("machines") or [])
    stats["changed"] = bool(machine_stats.get("changed")) or stats["changed"]
    dev = reconcile_user_device_directory(host, node=node)
    stats["devices"] = list(dev.get("devices") or [])
    stats["changed"] = bool(dev.get("changed")) or stats["changed"]
    enrolled = enroll_local_workspaces(host, node=node)
    stats["changed"] = bool(enrolled.get("changed")) or stats["changed"]

    # Subtract before union materialization: a tombstoned catalog row must
    # never recreate the blank same-id shell that used to strand the archived
    # store behind an empty active one.
    try:
        catalog_rows = read_user_workspaces(host, uid)
    except Exception:  # noqa: BLE001 - catalog read retries next tick
        catalog_rows = []
    for row in catalog_rows:
        status = str(row.get("status") or "active")
        ws_id = str(row.get("workspace_id") or "")
        if status not in ("archived", "deleted") or not ws_id:
            continue
        try:
            if _apply_user_workspace_lifecycle(host, ws_id, status):
                stats["lifecycle_applied"].append(ws_id)
                stats["changed"] = True
        except Exception as exc:  # noqa: BLE001 - one bad ws must not stop fleet reconciliation
            log.warning("ws %s: user lifecycle apply failed: %s", ws_id, exc)

    device_rows = None if dev.get("store_write_error") else list(dev.get("rows") or [])
    sync_hosts = reconcile_user_sync_hosts(host, node=node, device_rows=device_rows)
    stats["changed"] = bool(sync_hosts.get("changed")) or stats["changed"]

    cataloged = sorted(catalog_workspace_ids(host, uid))
    catalog_by_id = {str(row.get("workspace_id") or ""): dict(row)
                     for row in catalog_rows if str(row.get("workspace_id") or "")}
    stats["cataloged"] = cataloged
    for ws_id in cataloged:
        try:
            catalog_row = catalog_by_id.get(ws_id) or {}
            catalog_origin = str(catalog_row.get("origin_host_id") or "").strip()
            catalog_label = str(catalog_row.get("label") or "").strip()
            catalog_epoch = catalog_row.get("lifecycle_epoch") or 0
            if not host.workspace_exists(ws_id):
                if _has_unrestored_local_tombstone(host, uid, ws_id, catalog_epoch):
                    continue
                create_kwargs = {
                    "label": catalog_label or ws_id,
                    "sync_policy": "synced",
                    "sync_hosts": [],
                }
                if catalog_origin:
                    create_kwargs["origin_host_id"] = catalog_origin
                host.create(ws_id, **create_kwargs)
                stats["created"].append(ws_id)
                stats["changed"] = True
            else:
                if catalog_origin and repair_self_stamped_origin(host, ws_id, catalog_origin):
                    stats["changed"] = True
                if catalog_label:
                    ws_existing = host.workspace(ws_id)
                    current_label = str(getattr(ws_existing, "label", "") or "").strip()
                    if current_label != catalog_label and (
                        current_label in ("", ws_id) or catalog_label != ws_id
                    ):
                        update_fn = getattr(host, "update_workspace", None)
                        if callable(update_fn):
                            update_fn(ws_id, label=catalog_label)
                            stats["changed"] = True
            ws = host.workspace(ws_id)
            effective = compile_workspace_devices(host, ws)
            if project_workspace_devices(host, ws, effective, cataloged=True):
                stats["projected"].append(ws_id)
                stats["changed"] = True
        except Exception as exc:  # noqa: BLE001 - one bad ws must not stop fleet reconciliation
            log.warning("ws %s: ownership reconcile failed: %s", ws_id, exc)
    from .account_merge import settle_merges

    stats["accounts_merged"] = settle_merges(host, node=node)
    stats["changed"] = bool(stats["accounts_merged"]) or stats["changed"]
    return stats


def migrate_uid_v2_control_plane(host=None, *, node: str = "local") -> dict:
    """One-shot uid-v2 authority migration for pre-OWN device member sets.

    Legacy ``sync_hosts`` device rows are not blindly carried forward as
    first-class authority. Host-role devices collapse into the owner uid's
    ``ws_member`` row (their individual devices then compile through
    ``user_device:*``); legacy guest devices only survive when the strict
    members ledger proves a uid binding. Unknown device rows close — the new
    compiler never guesses identity.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    uid = owner_uid(host, create=False)
    out = {"uid": uid, "workspaces": {}, "unknown_devices": {}, "complete": False}
    if not uid:
        out["error"] = "no-owner-user"
        return out
    reconcile_user_machine_directory(host, node=node)
    reconcile_user_device_directory(host, node=node)
    enroll_local_workspaces(host, node=node)
    reconcile_user_sync_hosts(host, node=node, force=True)

    try:
        from agents_workspace.members import member_user_id, read_members_strict
    except Exception:  # noqa: BLE001
        member_user_id = read_members_strict = None

    errors = []
    for ws in host.list_workspaces():
        ws_id = str(ws.id)
        ws_out = {"members": [], "projected": [], "unknown_devices": []}
        try:
            # Do not materialize a store merely to write the implicit owner
            # row. Post-split local workspaces legitimately have no store yet;
            # compile_workspace_devices already proves their local owner.
            if Path(ws.store_db).is_file():
                upsert_workspace_member(
                    ws, uid, role="owner", granted_by=uid, status="active", node=node)
                ws_out["members"].append(uid)
            for device_id in sorted(str(d) for d in (getattr(ws, "sync_hosts", None) or ()) if str(d)):
                bound_uid = ""
                if read_members_strict is not None:
                    try:
                        matches = [row for row in read_members_strict(ws)
                                   if str(row.get("id") or "") == device_id]
                        if len(matches) == 1:
                            bound_uid = str(member_user_id(matches[0]) or "")
                    except Exception:  # noqa: BLE001 - ambiguous/corrupt binding closes
                        bound_uid = ""
                if bound_uid and bound_uid != uid:
                    upsert_workspace_member(
                        ws, bound_uid, role="member", granted_by=uid,
                        status="active", node=node)
                    ws_out["members"].append(bound_uid)
                elif not bound_uid and device_id not in paired_host_devices(host):
                    # Host-role paired devices are already represented by the
                    # owner uid row. Anything else has no uid proof in v2.
                    ws_out["unknown_devices"].append(device_id)
            effective = compile_workspace_devices(host, ws)
            project_workspace_devices(host, ws, effective, cataloged=True)
            ws_out["projected"] = sorted(effective)
        except Exception as exc:  # noqa: BLE001 - migration remains per-ws isolated
            ws_out["error"] = str(exc)
            errors.append(ws_id)
        out["workspaces"][ws_id] = ws_out
        if ws_out["unknown_devices"]:
            out["unknown_devices"][ws_id] = list(ws_out["unknown_devices"])
    if not errors:
        mark_uid_v2_complete(host)
        out["complete"] = True
    else:
        out["errors"] = errors
    return out


MAIN_CLIENT_ENTITY = "user:main_client"


def upsert_main_client_record(host, uid: str, data: Mapping, *, node: str = "local") -> bool:
    attrs = {
        "main_client:name": str(data.get("name") or "Klanker"),
        "main_client:avatar": str(data.get("avatar") or ""),
        "main_client:default_model": str(data.get("default_model") or ""),
        "main_client:system_prompt": str(data.get("system_prompt") or ""),
        "main_client:voice_profile": dict(data.get("voice_profile") or {}),
        "main_client:created_at": str(data.get("created_at") or utc_now()),
    }
    return upsert_store_record(
        user_store_path(host, uid), MAIN_CLIENT_ENTITY, attrs, node=node)


def project_main_client_record(host, user_dir: str | Path, uid: str, *, node: str = "local") -> bool:
    path = Path(user_dir) / "main_client.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if not isinstance(data, dict):
        return False
    return upsert_main_client_record(host, uid, data, node=node)


def render_main_client_record(host, user_dir: str | Path, uid: str) -> bool:
    rows = read_store_records(Path(user_dir) / "store.db", MAIN_CLIENT_ENTITY)
    row = next((row for row in rows if row.get("entity") == MAIN_CLIENT_ENTITY), None)
    if row is None:
        return False
    data = {
        "id": "main_client",
        "name": str(row.get("main_client:name") or "Klanker"),
        "avatar": str(row.get("main_client:avatar") or ""),
        "default_model": str(row.get("main_client:default_model") or ""),
        "system_prompt": str(row.get("main_client:system_prompt") or ""),
        "voice_profile": row.get("main_client:voice_profile")
            if isinstance(row.get("main_client:voice_profile"), dict) else {},
        "created_at": str(row.get("main_client:created_at") or utc_now()),
    }
    path = Path(user_dir) / "main_client.json"
    try:
        existing = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        existing = None
    if existing == data:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)
    return True


def user_specialist_entity(uid: str, slug: str) -> str:
    return f"user_specialist:{uid}/{slug}"


def upsert_user_specialist_record(host, uid: str, slug: str, data: Mapping, *, node: str = "local") -> bool:
    """Canonical replicated metadata row for one personal specialist."""
    attrs = {
        "user_specialist:slug": str(slug),
        "user_specialist:name": str(data.get("name") or slug),
        "user_specialist:role_prompt": str(
            data.get("role_prompt") or data.get("system_prompt") or data.get("prompt") or ""),
        "user_specialist:avatar": str(data.get("avatar") or ""),
        "user_specialist:model": str(data.get("model") or data.get("default_model") or ""),
        "user_specialist:enabled": bool(data.get("enabled", True)),
    }
    path, entity = user_store_path(host, uid), user_specialist_entity(uid, slug)
    # The projection calls this on every sync tick. A fresh timestamp alone is
    # no change: it would write and replicate one op per tick, on every host.
    types, current = _read_store_raw(path, entities=[entity], strict=True)
    existing = current.get(entity) or {}
    for attr in ("user_specialist:archived", "user_specialist:archived_at"):
        if attr in existing:
            attrs[attr] = None
    if existing and not _diff_store_records({entity: attrs}, current, types):
        return False
    attrs["user_specialist:updated_at"] = utc_now()
    return upsert_store_record(path, entity, attrs, node=node)


def delete_user_specialist_record(host, uid: str, slug: str, *, node: str = "local") -> bool:
    attrs = {name: None for name in (
        "user_specialist:slug", "user_specialist:name", "user_specialist:role_prompt",
        "user_specialist:avatar", "user_specialist:model", "user_specialist:enabled",
        "user_specialist:archived", "user_specialist:archived_at",
        "user_specialist:updated_at")}
    return upsert_store_record(
        user_store_path(host, uid), user_specialist_entity(uid, slug), attrs, node=node)


def archive_user_specialist_record(host, uid: str, slug: str, data: Mapping, *, node: str = "local") -> dict:
    """Mark one personal specialist archived in the replicated user plane."""
    archived_at = utc_now()
    attrs = {
        "user_specialist:slug": str(slug),
        "user_specialist:name": str(data.get("name") or slug),
        "user_specialist:role_prompt": str(
            data.get("role_prompt") or data.get("system_prompt") or data.get("prompt") or ""),
        "user_specialist:avatar": str(data.get("avatar") or ""),
        "user_specialist:model": str(data.get("model") or data.get("default_model") or ""),
        "user_specialist:enabled": bool(data.get("enabled", True)),
        "user_specialist:archived": True,
        "user_specialist:archived_at": archived_at,
        "user_specialist:updated_at": utc_now(),
    }
    upsert_store_record(
        user_store_path(host, uid), user_specialist_entity(uid, slug), attrs, node=node)
    return {
        "archive_id": slug,
        "id": slug,
        "name": str(data.get("name") or slug),
        "role": "specialist",
        "scope": "personal",
        "archived_at": archived_at,
    }


def list_archived_user_specialist_records(host, uid: str) -> list[dict]:
    """List archived personal specialists from replicated rows, newest first."""
    rows = read_store_records(user_store_path(host, uid), f"user_specialist:{uid}/")
    archived = []
    for row in rows:
        if not bool(row.get("user_specialist:archived")):
            continue
        slug = str(row.get("user_specialist:slug") or row.get("entity", "").rsplit("/", 1)[-1])
        archived.append({
            "archive_id": slug,
            "id": slug,
            "name": str(row.get("user_specialist:name") or slug),
            "role": "specialist",
            "scope": "personal",
            "archived_at": str(row.get("user_specialist:archived_at") or ""),
        })
    archived.sort(key=lambda row: str(row.get("archived_at") or ""), reverse=True)
    return archived


def restore_user_specialist_record(host, uid: str, slug: str, *, node: str = "local") -> dict | None:
    """Restore one archived personal specialist manifest and clear its archive datoms."""
    entity = user_specialist_entity(uid, slug)
    rows = read_store_records(user_store_path(host, uid), f"user_specialist:{uid}/")
    row = next((item for item in rows if str(item.get("entity") or "") == entity), None)
    if row is None or not bool(row.get("user_specialist:archived")):
        return None
    manifest = {
        "id": slug,
        "name": str(row.get("user_specialist:name") or slug),
        "role": "specialist",
        "system_prompt": str(row.get("user_specialist:role_prompt") or ""),
        "avatar": str(row.get("user_specialist:avatar") or ""),
        "model": str(row.get("user_specialist:model") or ""),
        "enabled": bool(row.get("user_specialist:enabled", True)),
    }
    upsert_store_record(user_store_path(host, uid), entity, {
        "user_specialist:archived": None,
        "user_specialist:archived_at": None,
        "user_specialist:updated_at": utc_now(),
    }, node=node)
    from agents_workspace.userplane import write_user_specialist

    write_user_specialist(host, uid, slug, manifest)
    return manifest


def project_user_specialist_records(host, user_dir: str | Path, uid: str, *, node: str = "local") -> dict:
    """Project personal specialist manifest files into ``user_specialist:*`` rows."""
    root = Path(user_dir) / "specialists"
    stats = {"files": 0, "projected": 0}
    if not root.is_dir():
        return stats
    for path in sorted(root.glob("*.json")):
        slug = path.stem
        if slug in ("default", "main_client"):
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        stats["files"] += 1
        if upsert_user_specialist_record(host, uid, slug, data, node=node):
            stats["projected"] += 1
    return stats


def render_user_specialist_records(host, user_dir: str | Path, uid: str) -> dict:
    """Materialize current replicated ``user_specialist:*`` rows as manifests."""
    rows = read_store_records(user_store_path(host, uid), f"user_specialist:{uid}/")
    root = Path(user_dir) / "specialists"
    root.mkdir(parents=True, exist_ok=True)
    wanted: set[str] = set()
    archived_slugs: set[str] = set()
    written = 0
    for row in rows:
        slug = str(row.get("user_specialist:slug") or row.get("entity", "").rsplit("/", 1)[-1])
        if not slug or slug in ("default", "main_client"):
            continue
        if bool(row.get("user_specialist:archived")):
            archived_slugs.add(slug)
            continue
        data = {
            "id": slug,
            "name": str(row.get("user_specialist:name") or slug),
            "role": "specialist",
            "system_prompt": str(row.get("user_specialist:role_prompt") or ""),
            "avatar": str(row.get("user_specialist:avatar") or ""),
            "model": str(row.get("user_specialist:model") or ""),
            "enabled": bool(row.get("user_specialist:enabled", True)),
        }
        try:
            from agents_workspace.userplane import write_user_specialist

            write_user_specialist(host, uid, slug, data)
            wanted.add(slug)
            written += 1
        except Exception:  # noqa: BLE001 - one malformed row must not block the rest
            log.warning("user specialist materialize failed for %s", slug, exc_info=True)
    removed = 0
    # Deletes are allowed only when the replicated history proves a tombstone
    # for exactly this slug. A not-yet-projected local manifest is never
    # garbage-collected merely because it is absent from current rows.
    tombstoned: set[str] = set()
    conn = _connect_store(user_store_path(host, uid))
    try:
        for entity, in conn.execute(
                "SELECT id FROM entity WHERE id >= 'user_specialist:' AND id < 'user_specialist;'"):
            slug = str(entity).rsplit("/", 1)[-1]
            row = conn.execute(
                "SELECT added FROM datom WHERE e = ? AND a = 'user_specialist:slug'"
                " ORDER BY ord DESC LIMIT 1", (entity,)).fetchone()
            if row and int(row[0] or 0) == 0:
                tombstoned.add(slug)
    except Exception:  # noqa: BLE001 - uncertain history means no deletion
        tombstoned = set()
    finally:
        conn.close()
    for path in root.glob("*.json"):
        if (path.stem in tombstoned or path.stem in archived_slugs) and path.stem not in wanted:
            try:
                path.unlink()
                removed += 1
            except OSError:
                pass
    return {"written": written, "removed": removed}
