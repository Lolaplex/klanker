"""Canonical notification projection between relay JSON and store datoms.

Relay owns the host-local notification center. Klanker projects every
workspace-scoped notification into ``<ws>/store.db`` so the normal op-log
sync carries it to peer hosts; incoming datoms are materialized back into
relay JSON without re-emitting sync hooks or external chat delivery.
"""
from __future__ import annotations

import functools
import inspect
import json
import logging
import math
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from agents_store.db import connect
from agents_store.ingest import ingest

from .msgsync import _redact_local_paths, actor, local_node_id, next_seq
from .store_domains import NOTIF_ATTRS, NOTIF_PREF_ATTRS, ensure_domains

log = logging.getLogger("klanker.notifsync")

_CLOCKS: dict[str, object] = {}
_WRITE_LOCK = threading.RLock()
_LOCAL = threading.local()
_SCOPE_FILE = "notif_scopes.json"
_VALID_SCOPES = {"user", "workspace"}


def _clean_scope(value: Any) -> str:
    scope = str(value or "").strip().lower()
    return scope if scope in _VALID_SCOPES else ""


def _scope_sidecar_path() -> Path | None:
    try:
        from agents_workspace import Host

        return Path(Host.from_env().run) / _SCOPE_FILE
    except Exception:  # noqa: BLE001 - no host means no durable marker
        return None


def _read_scope_sidecar() -> dict[str, str]:
    path = _scope_sidecar_path()
    if path is None:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    rows = data.get("scopes") if isinstance(data, dict) else None
    if not isinstance(rows, dict):
        return {}
    return {
        str(key): scope
        for key, value in rows.items()
        if (scope := _clean_scope(value))
    }


def remember_notification_scope(notif_id: str, scope: str) -> None:
    """Persist host-local scope truth for relay rows that predate scope.

    agents-relay's canonical JSON intentionally stays additive/compatible and
    older builds drop unknown record keys. The op-log attr is the replicated
    truth; this sidecar only lets later local read/dismiss mutations find the
    same plane again after a process restart.
    """
    ident = str(notif_id or "").strip()
    scope = _clean_scope(scope)
    path = _scope_sidecar_path()
    if not ident or not scope or path is None:
        return
    with _WRITE_LOCK:
        rows = _read_scope_sidecar()
        if rows.get(ident) == scope:
            return
        rows[ident] = scope
        if len(rows) > 5000:
            rows = dict(list(rows.items())[-5000:])
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"scopes": rows}, sort_keys=True), encoding="utf-8")
            tmp.replace(path)
        except OSError:
            log.debug("notification scope sidecar write failed", exc_info=True)


def _pending_scope() -> str:
    return _clean_scope(getattr(_LOCAL, "scope", ""))


def infer_notification_scope(record: dict[str, Any]) -> str:
    """Resolve the plane for one canonical notification, fail-closed.

    Explicit scope wins. Without it, only a proven multi-party workspace is a
    workspace notification; owner/personal alerts default to the user plane
    even when they reference a solo workspace. This ordering is deliberate:
    a personal notification must never fall into a shared workspace store
    because of a guess.
    """
    explicit = _clean_scope((record or {}).get("scope"))
    if explicit:
        return explicit
    pending = _pending_scope()
    if pending:
        return pending
    ident = str((record or {}).get("id") or "").strip()
    if ident and ident in _read_scope_sidecar():
        return _read_scope_sidecar()[ident]
    ws_ref = str((record or {}).get("workspace") or "").strip()
    ws = _workspace(ws_ref) if ws_ref else None
    if ws is not None:
        try:
            if bool(ws.is_shared()):
                return "workspace"
        except Exception:  # noqa: BLE001 - unproven sharing state stays owner-private
            return "user"
    return "user"


def _workspace(ref: str):
    try:
        from agents_workspace import Host, Workspace
    except Exception:  # noqa: BLE001 - agents-workspace unavailable
        return None
    try:
        host = Host.from_env()
        ws = host.workspace(ref) if host.workspace_exists(ref) else None
    except Exception:  # noqa: BLE001 - resolver must never break emit
        ws = None
    if ws is not None:
        return ws
    try:
        host = Host.from_env()
        if host.workspace_exists(ref):
            return host.workspace(ref)
    except Exception:  # noqa: BLE001 - unknown workspace stays local
        pass
    return None


def _connect(path: Path):
    try:
        return connect(path, check_same_thread=False)
    except TypeError:
        return connect(path)


def _clock(conn, node: str):
    from agents_store.hlc import Hlc, HLC_GLOB

    clock = _CLOCKS.get(node)
    if clock is None:
        clock = Hlc(node)
        _CLOCKS[node] = clock
    row = conn.execute(
        "SELECT MAX(ord) FROM datom WHERE ord GLOB ?",
        (HLC_GLOB,),
    ).fetchone()
    if row and row[0]:
        clock.observe(row[0])
    return clock


def _bool(value: Any) -> str:
    return "true" if bool(value) else "false"


def _text(value: Any) -> str:
    return str(value or "")


def _epoch_text(value: Any) -> str:
    try:
        return str(float(value if value not in (None, "") else time.time()))
    except (TypeError, ValueError):
        return str(time.time())


def _desired_datoms(record: dict[str, Any], ws=None, *, scope: str = "") -> dict[str, str]:
    notif_id = str(record.get("id") or "").strip()
    ws_dir = getattr(ws, "dir", None)
    title = _redact_local_paths(_text(record.get("title")), ws_dir)
    body = _redact_local_paths(_text(record.get("body")), ws_dir)
    node = local_node_id()
    desired = {
        "notif:id": notif_id,
        "notif:type": _text(record.get("type")),
        "notif:severity": _text(record.get("severity")),
        "notif:title": title,
        "notif:body": body,
        "notif:url": _text(record.get("url")),
        "notif:workspace": _text(record.get("workspace")),
        "notif:scope": _clean_scope(scope) or infer_notification_scope(record),
        "notif:persona": _text(record.get("persona")),
        "notif:session": _text(record.get("session")),
        "notif:source": _text(record.get("source")),
        "notif:ref_id": _text(record.get("ref_id")),
        "notif:dedupe_key": _text(record.get("dedupe_key")),
        "notif:ts": _epoch_text(record.get("ts")),
        "notif:created_at": _text(record.get("created_at")),
        "notif:read": _bool(record.get("read")),
        "notif:dismissed": _bool(record.get("dismissed")),
        "notif:origin_host": _text(record.get("origin_host")) or node,
    }
    for key in ("read_at", "dismissed_at", "resolved_at"):
        value = _text(record.get(key))
        if value:
            desired[f"notif:{key}"] = value
    return desired


NOTIF_PREF_ENTITY = "notif_pref:user_prefs"
NOTIF_PREF_KEY = "user_prefs"
_PORTABLE_PREF_KEYS = {"categories", "quiet_hours", "updated_at"}


def _pref_timestamp(value: Any) -> float:
    try:
        ts = float(value)
    except (TypeError, ValueError):
        return 0.0
    return ts if math.isfinite(ts) and ts >= 0 else 0.0


NOTIF_PREF_MAX_FUTURE_SKEW_SEC = 300.0


def _pref_timestamp_within_skew(value: Any, *, now: float | None = None) -> bool:
    """True for portable pref timestamps that can win cross-host LWW.

    Millisecond epochs and malicious far-future values must never become an
    unreachable semantic high-water mark. A small positive skew is tolerated
    for unsynchronized host clocks; anything beyond it is ignored as input.
    """
    ts = _pref_timestamp(value)
    current = time.time() if now is None else float(now)
    return ts <= current + NOTIF_PREF_MAX_FUTURE_SKEW_SEC


def _canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def _owner_user(host, *, create: bool = True):
    if host is None:
        try:
            from agents_workspace import Host

            host = Host.from_env()
        except Exception:  # noqa: BLE001
            return None
    try:
        if create:
            return host.ensure_owner_user()
        uid = host.owner_user_id(create=False)
        return host.user(uid) if uid and host.user_exists(uid) else None
    except Exception:  # noqa: BLE001
        return None


def _store_db_path(ref, *, host=None) -> Path | None:
    """Resolve a user-plane store path for preference projection.

    User objects and explicit user dirs/db paths are honored directly.  A
    workspace object/id is a legacy caller shape and intentionally resolves
    to the host owner's user store — never to the workspace store.
    """
    if ref is None:
        user = _owner_user(host)
        return Path(user.store_db) if user is not None else None
    # agents-workspace User has user.json + memory domains; Workspace does not.
    if getattr(ref, "user_file", None) is not None:
        store_db = getattr(ref, "store_db", None)
        return Path(store_db) if store_db else None
    if isinstance(ref, (str, os.PathLike)):
        path = Path(ref)
        text = str(ref)
        if path.suffix == ".db":
            return path
        if (path / "user.json").is_file() or path.parent.name == "users":
            return path / "store.db"
        # Legacy workspace-id caller shape: fold to the owner user plane.
        if host is not None:
            try:
                if host.workspace_exists(text):
                    user = _owner_user(host)
                    return Path(user.store_db) if user is not None else None
            except Exception:  # noqa: BLE001
                pass
        # A plain existing directory is accepted as an explicit user dir in
        # tests/fixtures even before user.json appears.
        if path.is_dir() and not (path / "workspace.json").is_file():
            return path / "store.db"
        user = _owner_user(host)
        return Path(user.store_db) if user is not None else None
    if getattr(ref, "dir", None) is not None:
        user = _owner_user(host or getattr(ref, "host", None))
        return Path(user.store_db) if user is not None else None
    return None


def _sanitize_portable_prefs(portable_prefs: dict[str, Any]) -> dict[str, Any] | None:
    """Fail closed through relay's allowlist — never project host-local state."""
    if not isinstance(portable_prefs, dict):
        return None
    try:
        from agents_relay.notifications import extract_portable_prefs
    except Exception:  # noqa: BLE001 - older relay has no portable prefs
        return None
    try:
        clean = extract_portable_prefs(portable_prefs)
    except Exception:  # noqa: BLE001 - malformed input never enters store.db
        return None
    if not isinstance(clean, dict) or set(clean) != _PORTABLE_PREF_KEYS:
        return None
    if not _pref_timestamp_within_skew(clean.get("updated_at")):
        return None
    return clean


def _portable_row_timestamp(row: tuple[dict[str, Any], str] | None) -> float:
    if row is None:
        return 0.0
    return _pref_timestamp((row[0] or {}).get("updated_at"))


def adopt_legacy_notif_prefs(*, host=None, user_id: str = "") -> bool:
    """Adopt the newest legacy workspace/host prefs replica into the user store.

    Pre-user-plane installs fanned the same portable snapshot through every
    syncable workspace store.  The user store is canonical now; this helper
    copies the newest legacy snapshot once when the user store has no prefs
    row.  Existing legacy rows are left untouched as inert history.
    """
    try:
        from agents_workspace import Host

        host = host or Host.from_env()
        user = host.resolve_user(user_id, create=True) if user_id else host.ensure_owner_user()
    except Exception:  # noqa: BLE001 - no user plane means no adoption target
        return False
    target_path = Path(user.store_db)
    conn = None
    try:
        conn = _connect(target_path)
        ensure_domains(conn)
        if _portable_pref_row_from_store(conn) is not None:
            return False
    except Exception:  # noqa: BLE001
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass

    candidates: list[tuple[dict[str, Any], str]] = []
    paths = [Path(host.dir) / "store.db"]
    try:
        paths.extend(Path(ws.store_db) for ws in host.list_workspaces())
    except Exception:  # noqa: BLE001 - partial scans are still useful
        pass
    for path in paths:
        if not path.is_file():
            continue
        conn = None
        try:
            conn = _connect(path)
            row = _portable_pref_row_from_store(conn)
            if row is not None:
                candidates.append(row)
        except Exception:  # noqa: BLE001 - one corrupt legacy store is not fatal
            continue
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    if not candidates:
        return False
    portable, origin = max(candidates, key=_portable_row_timestamp)
    return project_notif_prefs(user, portable, origin_host=origin)


def project_notif_prefs(user, portable_prefs: dict[str, Any], *, origin_host: str = "") -> bool:
    """Project the sanitized portable prefs snapshot into the user-plane store.

    The wire shape is intentionally narrower than ``notification_prefs.json``:
    relay's ``extract_portable_prefs`` is the only allowed input transform, so
    channel master switches, targets, tokens, webhook endpoints, VAPID keys and
    host vault data have no representation here. Semantic last-writer-wins is
    guarded on the embedded ``updated_at`` rather than raw HLC arrival order.
    Legacy workspace-shaped callers are folded to the owner user store; no
    workspace store is ever written for preferences.
    """
    portable = _sanitize_portable_prefs(portable_prefs)
    path = _store_db_path(user)
    if portable is None or path is None:
        return False
    conn = None
    datoms: list[tuple[str, str, str, bool]] = []
    try:
        conn = _connect(path)
        ensure_domains(conn)
        node = local_node_id()
        updated_at = _pref_timestamp(portable.get("updated_at"))
        desired = {
            "notif_pref:key": NOTIF_PREF_KEY,
            "notif_pref:categories_json": _canonical_json(portable["categories"]),
            "notif_pref:quiet_hours_json": _canonical_json(portable["quiet_hours"]),
            "notif_pref:updated_at": str(updated_at),
            "notif_pref:origin_host": str(origin_host or node)[:200],
        }
        with _WRITE_LOCK:
            current = {
                a: v for a, v in conn.execute(
                    "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'notif_pref:%'",
                    (NOTIF_PREF_ENTITY,),
                )
            }
            current_ts = _pref_timestamp(current.get("notif_pref:updated_at"))
            if current_ts and not _pref_timestamp_within_skew(current_ts):
                current = {}
                current_ts = 0.0
            if current.get("notif_pref:key") == NOTIF_PREF_KEY and current_ts > updated_at:
                return True
            if current.get("notif_pref:key") == NOTIF_PREF_KEY and current_ts == updated_at:
                return True
            changed = any(
                current.get(attr) != wanted
                for attr, wanted in desired.items()
            )
            if changed:
                # Preference snapshots are small and must be self-contained:
                # conflict resolution may hide the HLC-losing row in
                # v_current, but the op log still has to carry one complete
                # semantic LWW candidate per transaction.
                datoms = [
                    (NOTIF_PREF_ENTITY, attr, desired[attr], True)
                    for attr in NOTIF_PREF_ATTRS
                ]
            if datoms:
                origin_actor = actor("notif", node, "prefs:user_prefs")
                seq = next_seq(conn, origin_actor)
                hlc = _clock(conn, node).tick()
                ingest(conn, origin_actor, seq, hlc, datoms)
        if datoms:
            try:
                from .usersync import _get_runtime as _get_user_runtime

                rt = _get_user_runtime()
                if rt:
                    rt.notify()
            except Exception:  # noqa: BLE001 - the next tick still drains
                log.debug("notif prefs user-sync wake failed", exc_info=True)
        return True
    except Exception:  # noqa: BLE001 - projection is best-effort by contract
        log.debug("notification prefs projection failed", exc_info=True)
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def project_current_host_notif_prefs(portable_prefs: dict[str, Any]) -> int:
    """Relay ``save_prefs`` hook: project once into the owner user store."""
    try:
        from agents_workspace import Host

        host = Host.from_env()
        user = host.ensure_owner_user()
        adopt_legacy_notif_prefs(host=host, user_id=str(user.id))
        return 1 if project_notif_prefs(user, portable_prefs) else 0
    except Exception:  # noqa: BLE001 - relay catches hook errors, this is belt-and-braces
        log.debug("current-host prefs projection failed", exc_info=True)
        return 0


def _portable_pref_row_from_store(conn) -> tuple[dict[str, Any], str] | None:
    rows = conn.execute(
        "SELECT tx, a, v FROM datom"
        " WHERE e = ? AND a LIKE 'notif_pref:%' AND added = 1"
        " ORDER BY tx, rowid",
        (NOTIF_PREF_ENTITY,),
    ).fetchall()
    snapshots: dict[int, dict[str, str]] = {}
    for tx, attr, value in rows:
        snapshots.setdefault(int(tx), {})[str(attr)] = str(value)

    best: tuple[float, int, dict[str, Any], str] | None = None
    for tx, attrs in snapshots.items():
        if attrs.get("notif_pref:key") != NOTIF_PREF_KEY:
            continue
        try:
            categories = json.loads(str(attrs.get("notif_pref:categories_json") or ""))
            quiet_hours = json.loads(str(attrs.get("notif_pref:quiet_hours_json") or ""))
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(categories, dict) or not isinstance(quiet_hours, dict):
            continue
        portable = _sanitize_portable_prefs({
            "categories": categories,
            "quiet_hours": quiet_hours,
            "updated_at": _pref_timestamp(attrs.get("notif_pref:updated_at")),
        })
        if portable is None:
            continue
        updated_at = _pref_timestamp(portable.get("updated_at"))
        origin = str(attrs.get("notif_pref:origin_host") or "")
        if best is None or (updated_at, tx) > (best[0], best[1]):
            best = (updated_at, tx, portable, origin)
    if best is None:
        return None
    return best[2], best[3]


def _host_dir(host) -> Path | None:
    if host is None:
        return None
    return Path(getattr(host, "dir", host))


def apply_replicated_notif_prefs(user, *, host=None) -> bool:
    """Apply the newest replicated portable prefs snapshot to the local host.

    ``merge_portable_prefs`` writes ``notification_prefs.json`` directly and
    never invokes the save hook, so inbound sync cannot echo itself. If a
    lower-timestamp replica transiently wins HLC conflict resolution, the
    newer local snapshot is re-projected once into the same user store;
    strict timestamp LWW then converges without a hook loop.  There is no
    workspace fan-out on this path.
    """
    path = _store_db_path(user, host=host)
    if path is None:
        return False
    conn = None
    try:
        conn = _connect(path)
        replica = _portable_pref_row_from_store(conn)
    except Exception:  # noqa: BLE001 - malformed replica never stalls sync
        log.debug("notification prefs replica read failed", exc_info=True)
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
    if replica is None:
        return False
    portable, replica_origin = replica
    try:
        from agents_relay.notifications import merge_portable_prefs
    except Exception:  # noqa: BLE001 - older relay has no portable prefs
        return False
    try:
        merged, changed = merge_portable_prefs(portable, host_dir=_host_dir(host))
    except Exception:  # noqa: BLE001 - bad replica never writes local prefs
        log.debug("notification prefs replica apply failed", exc_info=True)
        return False
    local_portable = _sanitize_portable_prefs(merged)
    if changed:
        if local_portable is not None:
            origin = replica_origin or local_node_id()
            project_notif_prefs(user, local_portable, origin_host=origin)
        return True
    if (
        local_portable is not None
        and _pref_timestamp(local_portable.get("updated_at"))
        >= _pref_timestamp(portable.get("updated_at"))
    ):
        project_notif_prefs(user, local_portable, origin_host=local_node_id())
    return False


def _owner_user_plane(create: bool = True):
    return _owner_user(None, create=create)


def _notify_store_runtime(*, user_plane: bool) -> None:
    try:
        if user_plane:
            from .usersync import _get_runtime
        else:
            from .wssync import _get_runtime
        rt = _get_runtime()
        if rt:
            rt.notify()
    except Exception:  # noqa: BLE001 - the next tick still drains
        log.debug("notif sync wake failed", exc_info=True)


def write_notif_datoms(record: dict[str, Any]) -> bool:
    """Project one relay notification into exactly one lawful plane.

    ``scope=user`` rows live in the owner user-plane store and replicate only
    to that owner's paired devices. ``scope=workspace`` rows live in the
    workspace op log. The split is fail-closed: a user row is never written
    into a workspace store, even when it mentions that workspace.
    """
    if not isinstance(record, dict):
        return False
    notif_id = str(record.get("id") or "").strip()
    if not notif_id:
        return False
    scope = infer_notification_scope(record)
    remember_notification_scope(notif_id, scope)

    if scope == "user":
        user = _owner_user_plane(create=True)
        if user is None or not getattr(user, "store_db", None):
            return False
        target_path = Path(user.store_db)
        ws = None
    else:
        workspace = str(record.get("workspace") or "").strip()
        if not workspace:
            return False
        ws = _workspace(workspace)
        if ws is None:
            return False
        target_path = Path(ws.store_db)

    conn = None
    datoms: list[tuple[str, str, str, bool]] = []
    try:
        conn = _connect(target_path)
        ensure_domains(conn)
        node = local_node_id()
        origin_actor = actor("notif", node, notif_id)
        entity = f"notif:{notif_id}"
        desired = _desired_datoms(record, ws, scope=scope)
        with _WRITE_LOCK:
            current = {
                a: v for a, v in conn.execute(
                    "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'notif:%'",
                    (entity,),
                )
            }
            for attr in NOTIF_ATTRS:
                wanted = desired.get(attr)
                have = current.get(attr)
                if wanted is not None:
                    if have != wanted:
                        datoms.append((entity, attr, wanted, True))
                elif have is not None:
                    datoms.append((entity, attr, have, False))
            if datoms:
                seq = next_seq(conn, origin_actor)
                hlc = _clock(conn, node).tick()
                ingest(conn, origin_actor, seq, hlc, datoms)
        if datoms:
            _notify_store_runtime(user_plane=(scope == "user"))
        return True
    except Exception:  # noqa: BLE001 - projection is best-effort by contract
        log.debug("notification projection failed", exc_info=True)
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def _entities(envelopes: list[dict]) -> list[str]:
    found: set[str] = set()
    for env in envelopes or []:
        if not isinstance(env, dict):
            continue
        datoms = env.get("datoms")
        if not isinstance(datoms, list):
            continue
        for datom in datoms:
            if not isinstance(datom, dict):
                continue
            entity = str(datom.get("e") or "")
            if entity.startswith("notif:"):
                found.add(entity)
    return sorted(found)


def _bool_from_store(value: Any) -> bool:
    return str(value or "").strip().lower() in ("true", "1")


def _record_from_store(conn, entity: str) -> dict[str, Any]:
    attrs = {
        a: v for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'notif:%'",
            (entity,),
        )
    }
    notif_id = str(attrs.get("notif:id") or entity.split(":", 1)[1])
    return {
        "id": notif_id,
        "ts": float(attrs.get("notif:ts") or 0.0),
        "created_at": str(attrs.get("notif:created_at") or ""),
        "type": str(attrs.get("notif:type") or ""),
        "severity": str(attrs.get("notif:severity") or ""),
        "title": str(attrs.get("notif:title") or ""),
        "body": str(attrs.get("notif:body") or ""),
        "url": str(attrs.get("notif:url") or ""),
        "workspace": str(attrs.get("notif:workspace") or ""),
        "scope": _clean_scope(attrs.get("notif:scope")) or "workspace",
        "persona": str(attrs.get("notif:persona") or ""),
        "session": str(attrs.get("notif:session") or ""),
        "source": str(attrs.get("notif:source") or ""),
        "ref_id": str(attrs.get("notif:ref_id") or ""),
        "dedupe_key": str(attrs.get("notif:dedupe_key") or ""),
        "read": _bool_from_store(attrs.get("notif:read")),
        "read_at": attrs.get("notif:read_at") or None,
        "dismissed": _bool_from_store(attrs.get("notif:dismissed")),
        "dismissed_at": attrs.get("notif:dismissed_at") or None,
        "resolved_at": attrs.get("notif:resolved_at") or None,
        "origin_host": str(attrs.get("notif:origin_host") or ""),
    }


def materialize_from_envelopes(ws_id: str, conn, envelopes: list[dict]) -> int:
    """Materialize incoming ``notif:*`` entities into relay's local JSON.

    ``upsert_from_sync`` deliberately does not call the projection hook, so
    hub -> spoke materialization never mints a fresh datom and never echoes.
    """
    del ws_id  # conn is already the workspace store; the id aids logging callers.
    count = 0
    try:
        from agents_relay.config import RelayConfig
        from agents_relay.notifications import upsert_from_sync
    except Exception:  # noqa: BLE001 - relay is absent in bare-store tests
        log.debug("relay notification materializer unavailable", exc_info=True)
        return 0
    cfg = RelayConfig.from_env()
    for entity in _entities(envelopes):
        try:
            record = _record_from_store(conn, entity)
            if str(record.get("scope") or "workspace") != "workspace":
                continue  # plane boundary: user datoms never enter ws materialization
            upsert_from_sync(cfg, record)
            count += 1
        except Exception:  # noqa: BLE001 - one malformed entity never stalls sync
            log.debug("notification materialize failed for %s", entity, exc_info=True)
    return count


def materialize_user_from_envelopes(conn, envelopes: list[dict]) -> int:
    """Materialize incoming user-plane ``notif:*`` entities into relay JSON.

    ``upsert_from_sync`` suppresses sync hooks but still runs relay's normal
    web-push delivery for a newly created unread row, with its existing
    notif-id delivery ledger preventing duplicate pushes on re-ingest.
    """
    count = 0
    try:
        from agents_relay.config import RelayConfig
        from agents_relay.notifications import upsert_from_sync
    except Exception:  # noqa: BLE001 - relay is absent in bare-store tests
        log.debug("relay notification materializer unavailable", exc_info=True)
        return 0
    cfg = RelayConfig.from_env()
    for entity in _entities(envelopes):
        try:
            record = _record_from_store(conn, entity)
            if str(record.get("scope") or "") != "user":
                continue  # workspace rows have no lawful user-plane materialization
            remember_notification_scope(str(record.get("id") or ""), "user")
            upsert_from_sync(cfg, record)
            count += 1
        except Exception:  # noqa: BLE001 - one malformed entity never stalls sync
            log.debug("user notification materialize failed for %s", entity, exc_info=True)
    return count


def _discover_relay_url() -> str:
    env_url = str(os.environ.get("AGENTS_RELAY_URL") or "").strip().rstrip("/")
    if env_url:
        return env_url
    try:
        from agents_workspace import Host

        row = json.loads((Host.from_env().run / "serve.json").read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 - no live serve marker
        return ""
    url = str(row.get("url") or row.get("relay_url") or "").strip().rstrip("/")
    if url:
        return url
    try:
        port = int(row.get("port") or 0)
    except (TypeError, ValueError):
        port = 0
    host = str(row.get("host") or "127.0.0.1").strip() or "127.0.0.1"
    return f"http://{host}:{port}" if port else ""


def _post_notification(url: str, payload: dict[str, Any], token: str) -> dict[str, Any] | None:
    if not url:
        return None
    req = urllib.request.Request(
        url.rstrip("/") + "/v1/notifications",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Relay-Secret": token,
            "Authorization": f"Bearer {token}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            if not (200 <= int(resp.status) < 300):
                return None
            data = json.loads(resp.read().decode("utf-8") or "{}")
    except (OSError, ValueError, urllib.error.URLError):
        return None
    record = data.get("notification")
    return dict(record) if isinstance(record, dict) else None


def install_relay_scope_bridge() -> bool:
    """Make relay-internal omitted scopes obey klanker's plane inference.

    Current relay builds materialize a compatibility default into every
    canonical row, so the projection hook cannot distinguish "caller explicit"
    from "relay inferred" after the fact. This tiny in-process wrapper sees the
    caller's kwargs before that normalization. Explicit scope still wins; only
    an omitted scope is resolved with the shared-workspace-only rule.
    """
    try:
        from agents_relay import notifications as notifs
    except Exception:  # noqa: BLE001
        return False
    original = getattr(notifs, "_klanker_scope_unwrapped_emit", None)
    if original is None:
        original = notifs.emit_notification
        setattr(notifs, "_klanker_scope_unwrapped_emit", original)
    if getattr(notifs.emit_notification, "_klanker_scope_bridge", False):
        return True

    @functools.wraps(original)
    def scoped_emit(config, *args, **kwargs):
        if not _clean_scope(kwargs.get("scope")):
            kwargs["scope"] = infer_notification_scope({"workspace": kwargs.get("workspace")})
        return original(config, *args, **kwargs)

    setattr(scoped_emit, "_klanker_scope_bridge", True)
    notifs.emit_notification = scoped_emit
    return True


def emit_klanker_notification(
    *,
    type: str,
    title: str,
    body: str = "",
    severity: str = "",
    url: str = "",
    workspace: str = "",
    persona: str = "",
    session: str = "",
    source: str = "",
    ref_id: str = "",
    dedupe_key: str = "",
    target: str = "",
    deliver_spec: str = "",
    skip_channels: set[str] | tuple[str, ...] = (),
    emit_external: bool = True,
    scope: str = "",
    _force_local: bool = False,
) -> dict[str, Any]:
    """Emit through the live relay when possible, else directly in-process.

    Child CLI processes (``bg`` jobs, scheduled verbs) must wake the running
    serve immediately so SSE and SyncRuntime fire in the same process that
    owns them. When no relay answers, the direct write is the safe fallback:
    the canonical host-local store is still written and sync/project code
    remains best-effort.
    """
    try:
        from agents_relay import notifications as notifs
        from agents_relay.config import RelayConfig
    except Exception:  # noqa: BLE001 - relay unavailable
        return {}

    payload: dict[str, Any] = {
        "type": type,
        "title": title,
        "body": body,
        "severity": severity,
        "url": url,
        "workspace": workspace,
        "persona": persona,
        "session": session,
        "source": source,
        "ref_id": ref_id,
        "dedupe_key": dedupe_key,
        "target": target,
        "deliver_spec": deliver_spec,
        "skip_channels": list(skip_channels or ()),
        "emit_external": emit_external,
    }
    scope = _clean_scope(scope)
    if not scope:
        # Klanker is stricter than relay's legacy wire default: a mere solo
        # workspace reference is metadata, not evidence that a personal alert
        # may enter a workspace op log. Compute the plane before relay fills
        # its compatibility default so the hook cannot mistake it for caller
        # intent.
        scope = infer_notification_scope({"workspace": workspace})
    if scope:
        payload["scope"] = scope
    try:
        cfg = RelayConfig.from_env()
        in_serve = getattr(notifs, "on_notification_change_fn", None) is not None
        if not in_serve and not _force_local:
            token = str(getattr(cfg, "relay_secret", "") or getattr(cfg, "web_token", "") or "").strip()
            record = _post_notification(_discover_relay_url(), payload, token)
            if record is not None:
                return record
        kwargs = dict(payload)
        kwargs.pop("type")
        try:
            if "scope" not in inspect.signature(notifs.emit_notification).parameters:
                kwargs.pop("scope", None)  # pre-scope agents-relay compatibility
        except (TypeError, ValueError):
            kwargs.pop("scope", None)
        previous_scope = getattr(_LOCAL, "scope", "")
        if scope:
            _LOCAL.scope = scope
        try:
            record = notifs.emit_notification(cfg, type=type, **kwargs)
        finally:
            if scope:
                _LOCAL.scope = previous_scope
        if isinstance(record, dict) and record.get("id"):
            # The hook normally ran synchronously above. This second write is
            # deliberately idempotent and covers older hook wiring while
            # carrying the caller's explicit scope through relay's additive
            # compatibility boundary.
            scoped = dict(record)
            if scope:
                scoped["scope"] = scope
            write_notif_datoms(scoped)
        return record if isinstance(record, dict) else {}
    except Exception:  # noqa: BLE001 - notification emission is best-effort
        log.debug("unified notification emit failed", exc_info=True)
        return {}
