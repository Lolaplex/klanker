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

from .store_domains import ALL_ATTRS, ensure_domains

log = logging.getLogger(__name__)

USER_DEVICE_PREFIX = "user_device:"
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
                "sync_mode", "paired_at", "revoked_at"):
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
        out.append(row)
    return sorted(out, key=lambda r: r["device_id"])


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
    attrs = {
        "user_ws:workspace_id": workspace_id,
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
            row["role"] = str(row.get("user_ws:role") or "")
            row["status"] = str(row.get("user_ws:status") or "active")
            row["hub_url"] = str(row.get("user_ws:hub_url") or "")
            row["grant_sig"] = str(row.get("user_ws:grant_sig") or "")
            row["joined_at"] = str(row.get("user_ws:joined_at") or "")
            row["deleted_at"] = str(row.get("user_ws:deleted_at") or "")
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
    control_known = bool(uid) and any(
        row.get("device_id") == device_id
        for row in read_user_devices(host, uid))
    if device_id not in paired_host_devices(host) and not control_known:
        raise ValueError(f"unknown owner-fleet device: {device_id}")
    row["sync_mode"] = mode
    row["excluded_workspaces"] = excluded
    row["updated_at"] = utc_now()
    data["devices"][device_id] = row
    _atomic_json_write(device_sync_path(host), data)
    if uid:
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
    """Known owner-fleet transport devices, keyed by channel device id."""
    out: dict[str, dict] = {}
    try:
        from agents_relay.devices import load_devices

        for device_id, meta in (load_devices() or {}).items():
            if not isinstance(meta, dict) or str(meta.get("role") or "") != "host":
                continue
            did = str(device_id).strip()
            if did:
                out[did] = dict(meta)
    except Exception:  # noqa: BLE001
        pass
    own, _legacy = owner_link_device_ids(host)
    for did in own:
        out.setdefault(did, {"label": did})
    return dict(sorted(out.items()))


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
            if not rows:
                continue
            changed = merge_user_device(
                host, uid, device_id, status="revoked", revoked_at=utc_now(),
                node=node) or changed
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
    derivable = ("user_device:", "user_ws:")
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
    devices.revoke_device = wrapped


def reconcile_user_sync_hosts(host=None, *, node: str = "local", force: bool = False,
                             device_rows: list[dict] | None = None) -> dict:
    """Compile ``user.json.sync_hosts`` from active ``user_device:*`` rows.

    Legacy manually configured rows stay unioned. Rows proven revoked in the
    user-device directory are removed atomically; unknown rows are operator
    state and are preserved.
    """
    del node
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    uid = owner_uid(host, create=False)
    if not uid or not host.user_exists(uid):
        return {"changed": False, "hosts": [], "reason": "no-owner-user"}
    user = host.user(uid)
    existing = {str(d).strip() for d in (user.sync_hosts or ()) if str(d).strip()}
    devices = device_rows if device_rows is not None else read_user_devices(host, uid)
    if not devices:
        return {"changed": False, "hosts": sorted(existing), "reason": "no-user-device-rows"}
    revoked = {r["device_id"] for r in devices if r.get("status") == "revoked"}
    active = {r["device_id"] for r in devices if r.get("status") == "active"}
    if force or uid_v2_complete(host):
        desired = sorted((existing - revoked) | active)
    else:
        # Pre-cutover user.json is still authority. The mirror may only
        # subtract rows proven revoked; it must not resurrect devices an
        # operator removed through the legacy file.
        desired = sorted(existing - revoked)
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
    enrolled = []
    changed = False
    for ws in host.list_workspaces():
        try:
            member_row = next((row for row in read_workspace_members(ws)
                               if row.get("uid") == uid), None)
            role = str((member_row or {}).get("role") or "")
            if not role:
                role = "owner" if _workspace_owned_by_local_user(host, ws, uid) else "member"
            if upsert_user_workspace(host, uid, str(ws.id), node=node, role=role):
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
    try:
        catalog = next((row for row in read_user_workspaces(host, uid)
                        if row.get("workspace_id") == str(ws.id)), None)
        if catalog and str(catalog.get("role") or "") in ("member", "guest"):
            return False
    except Exception:  # noqa: BLE001 - catalog uncertainty falls through to workspace proof
        pass
    owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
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
    """True when this host is a spoke and another hub owns ws guest truth."""
    try:
        rows = json.loads((Path(host.clients) / "hubs.json").read_text(encoding="utf-8"))
        return bool((rows or {}).get("hubs") or {})
    except (OSError, ValueError, TypeError):
        return False


def _registry_ws_member_devices(ws_id: str) -> frozenset[str]:
    """Guest devices proven by THIS hub's paired-device registry.

    ``members.json`` alone is not sufficient for this compatibility lane:
    revocation deletes the registry row but does not rewrite historical audit
    rows.  Only a live ``ws_member`` registration whose allowlist contains the
    workspace proves guest access on the authoritative hub.
    """
    try:
        from agents_relay.devices import load_devices

        out = set()
        for device_id, meta in (load_devices() or {}).items():
            if not isinstance(meta, dict) or str(meta.get("role") or "") != "ws_member":
                continue
            if ws_id in {str(ws) for ws in (meta.get("allowlist") or []) if str(ws)}:
                out.add(str(device_id))
        return frozenset(out)
    except Exception:  # noqa: BLE001 - no registry proof means no guest compatibility row
        return frozenset()


def compile_workspace_devices(host, ws, *, strict: bool = True) -> frozenset[str]:
    """Compile one workspace's EffectiveDeviceSet.

    Before the uid migration has written any control-plane rows, the legacy
    ``sync_hosts`` projection remains the closed member set. Once uid rows
    exist, compilation is strict: membership and device ownership must both
    prove access.

    Transition compatibility for invite guests is deliberately narrow.  A
    hub-authoritative compile unions only live registry-proven ``ws_member``
    devices already present in the closed projection.  A spoke is not the
    guest registry authority: for an already ``shared`` workspace it preserves
    pre-existing non-user-controlled projection rows instead of clobbering the
    hub's newer desired state with local ignorance.  This never adds a row —
    it only avoids erasing one — and uid-owned devices are always compiled by
    the strict control plane, so revocation still closes atomically.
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
    devices_by_uid = {member_uid: read_user_devices(host, member_uid) for member_uid in sorted(uids)}
    legacy_hosts = frozenset(str(d) for d in (getattr(ws, "sync_hosts", None) or ()) if str(d))
    control_plane_present = bool(persisted_members) or any(devices_by_uid.values())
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
    projection_only = frozenset(d for d in legacy_hosts if d not in controlled)
    if _has_upstream_hub_links(host):
        # Spokes never turn local registry ignorance into a smaller announce.
        return frozenset(effective | projection_only)
    authoritative_guests = projection_only & _registry_ws_member_devices(str(ws.id))
    return frozenset(effective | authoritative_guests)


def project_workspace_devices(host, ws, devices, *, cataloged: bool = False) -> bool:
    """Write the one-release legacy ``sync_hosts`` read projection."""
    desired = sorted(str(d) for d in (devices or ()) if str(d))
    current = sorted(str(d) for d in (getattr(ws, "sync_hosts", None) or ()) if str(d))
    policy = str(getattr(ws, "sync_policy", "local") or "local")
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
    stats["cataloged"] = cataloged
    for ws_id in cataloged:
        try:
            if not host.workspace_exists(ws_id):
                host.create(ws_id, label=ws_id, sync_policy="synced", sync_hosts=[])
                stats["created"].append(ws_id)
                stats["changed"] = True
            ws = host.workspace(ws_id)
            effective = compile_workspace_devices(host, ws)
            if project_workspace_devices(host, ws, effective, cataloged=True):
                stats["projected"].append(ws_id)
                stats["changed"] = True
        except Exception as exc:  # noqa: BLE001 - one bad ws must not stop fleet reconciliation
            log.warning("ws %s: ownership reconcile failed: %s", ws_id, exc)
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
            try:
                from .msgsync import migrate_workspace_legacy_chat

                chat_stats = migrate_workspace_legacy_chat(host, ws, node=node, uid=uid)
                if chat_stats.get("messages"):
                    ws_out["legacy_chat"] = dict(chat_stats)
            except Exception as exc:  # noqa: BLE001 - chat rescue retries next migration pass
                ws_out["legacy_chat_error"] = str(exc)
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
        "user_specialist:updated_at": utc_now(),
    }
    return upsert_store_record(
        user_store_path(host, uid), user_specialist_entity(uid, slug), attrs, node=node)


def delete_user_specialist_record(host, uid: str, slug: str, *, node: str = "local") -> bool:
    attrs = {name: None for name in (
        "user_specialist:slug", "user_specialist:name", "user_specialist:role_prompt",
        "user_specialist:avatar", "user_specialist:model", "user_specialist:enabled",
        "user_specialist:updated_at")}
    return upsert_store_record(
        user_store_path(host, uid), user_specialist_entity(uid, slug), attrs, node=node)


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
    written = 0
    for row in rows:
        slug = str(row.get("user_specialist:slug") or row.get("entity", "").rsplit("/", 1)[-1])
        if not slug or slug in ("default", "main_client"):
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
                "SELECT DISTINCT e FROM datom WHERE e LIKE 'user_specialist:%'"):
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
        if path.stem in tombstoned and path.stem not in wanted:
            try:
                path.unlink()
                removed += 1
            except OSError:
                pass
    return {"written": written, "removed": removed}
