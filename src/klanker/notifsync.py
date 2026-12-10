"""Canonical notification projection between relay JSON and store datoms.

Relay owns the host-local notification center. Klanker projects every
workspace-scoped notification into ``<ws>/store.db`` so the normal op-log
sync carries it to peer hosts; incoming datoms are materialized back into
relay JSON without re-emitting sync hooks or external chat delivery.
"""
from __future__ import annotations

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


def _workspace(ref: str):
    try:
        from agents_workspace import Host, Workspace
    except Exception:  # noqa: BLE001 - agents-workspace unavailable
        return None
    try:
        ws = Workspace.resolve(ref)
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


def _desired_datoms(record: dict[str, Any], ws) -> dict[str, str]:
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


def _store_db_path(ws, *, host=None) -> Path | None:
    if ws is None:
        return None
    store_db = getattr(ws, "store_db", None)
    if store_db:
        return Path(store_db)
    ws_dir = getattr(ws, "dir", None)
    if ws_dir:
        return Path(ws_dir) / "store.db"
    if isinstance(ws, (str, os.PathLike)):
        text = str(ws)
        if host is not None:
            try:
                if host.workspace_exists(text):
                    return Path(host.workspace(text).store_db)
            except Exception:  # noqa: BLE001 - fall through to env/path resolution
                pass
        resolved = _workspace(text)
        if resolved is not None:
            return Path(resolved.store_db)
        path = Path(text)
        return path if path.suffix == ".db" else path / "store.db"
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


def _workspace_syncable(ws) -> bool:
    syncable = getattr(ws, "is_syncable", None)
    if callable(syncable):
        try:
            return bool(syncable())
        except Exception:  # noqa: BLE001 - fail closed
            return False
    return str(getattr(ws, "sync_policy", "local") or "local").strip().lower() in ("synced", "shared")


def project_notif_prefs(ws, portable_prefs: dict[str, Any], *, origin_host: str = "") -> bool:
    """Project the sanitized portable prefs snapshot into one workspace store.

    The wire shape is intentionally narrower than ``notification_prefs.json``:
    relay's ``extract_portable_prefs`` is the only allowed input transform, so
    channel master switches, targets, tokens, webhook endpoints, VAPID keys and
    host vault data have no representation here. Semantic last-writer-wins is
    guarded on the embedded ``updated_at`` rather than raw HLC arrival order.
    """
    portable = _sanitize_portable_prefs(portable_prefs)
    path = _store_db_path(ws)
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
                from .wssync import _get_runtime

                rt = _get_runtime()
                if rt:
                    rt.notify()
            except Exception:  # noqa: BLE001 - the next tick still drains
                log.debug("notif prefs sync wake failed", exc_info=True)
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


def project_notif_prefs_to_shared_workspaces(host, portable_prefs: dict[str, Any]) -> int:
    """Project one local prefs save into every sync-eligible local workspace."""
    try:
        workspaces = host.list_workspaces()
    except Exception:  # noqa: BLE001 - prefs save hooks must never crash relay
        log.debug("workspace enumeration for prefs projection failed", exc_info=True)
        return 0
    count = 0
    for ws in workspaces:
        if not _workspace_syncable(ws):
            continue
        if project_notif_prefs(ws, portable_prefs):
            count += 1
    return count


def project_current_host_notif_prefs(portable_prefs: dict[str, Any]) -> int:
    """Relay ``save_prefs`` hook entrypoint used by ``klanker serve``."""
    try:
        from agents_workspace import Host

        return project_notif_prefs_to_shared_workspaces(Host.from_env(), portable_prefs)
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


def apply_replicated_notif_prefs(ws, *, host=None) -> bool:
    """Apply the newest replicated portable prefs snapshot to the local host.

    ``merge_portable_prefs`` writes ``notification_prefs.json`` directly and
    never invokes the save hook, so inbound sync cannot echo itself. If a
    lower-timestamp replica transiently wins HLC conflict resolution, the
    newer local snapshot is re-projected once; strict timestamp LWW then
    converges without a hook loop.
    """
    path = _store_db_path(ws, host=host)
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
            project_notif_prefs(ws, local_portable, origin_host=origin)
            fanout_host = host
            if fanout_host is None:
                try:
                    from agents_workspace import Host

                    fanout_host = Host.from_env()
                except Exception:  # noqa: BLE001 - host unknown means no fan-out
                    fanout_host = None
            if fanout_host is not None:
                try:
                    source_key = os.path.normcase(str(Path(path).resolve()))
                except Exception:  # noqa: BLE001
                    source_key = os.path.normcase(str(path))
                try:
                    workspaces = fanout_host.list_workspaces()
                except Exception:  # noqa: BLE001 - fan-out is best-effort
                    workspaces = []
                for other in workspaces:
                    if not _workspace_syncable(other):
                        continue
                    other_path = _store_db_path(other, host=fanout_host)
                    if other_path is None:
                        continue
                    try:
                        other_key = os.path.normcase(str(Path(other_path).resolve()))
                    except Exception:  # noqa: BLE001
                        other_key = os.path.normcase(str(other_path))
                    if other_key == source_key:
                        continue
                    project_notif_prefs(other, local_portable, origin_host=origin)
        return True
    if (
        local_portable is not None
        and _pref_timestamp(local_portable.get("updated_at"))
        >= _pref_timestamp(portable.get("updated_at"))
    ):
        project_notif_prefs(ws, local_portable, origin_host=local_node_id())
    return False


def write_notif_datoms(record: dict[str, Any]) -> bool:
    """Project one workspace-scoped relay notification into store.db.

    Host-global notifications deliberately stay host-local: an empty
    ``workspace`` means there is no workspace op-log that may lawfully carry
    the record. All failures are quiet because notification emission must
    never crash its caller; sync is a projection, not the write source.
    """
    if not isinstance(record, dict):
        return False
    workspace = str(record.get("workspace") or "").strip()
    if not workspace:
        return False
    notif_id = str(record.get("id") or "").strip()
    if not notif_id:
        return False
    ws = _workspace(workspace)
    if ws is None:
        return False
    conn = None
    datoms: list[tuple[str, str, str, bool]] = []
    try:
        conn = _connect(Path(ws.store_db))
        ensure_domains(conn)
        node = local_node_id()
        origin_actor = actor("notif", node, notif_id)
        entity = f"notif:{notif_id}"
        desired = _desired_datoms(record, ws)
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
            try:
                from .wssync import _get_runtime

                rt = _get_runtime()
                if rt:
                    rt.notify()
            except Exception:  # noqa: BLE001 - the next tick still drains
                log.debug("notif sync wake failed", exc_info=True)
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
            upsert_from_sync(cfg, record)
            count += 1
        except Exception:  # noqa: BLE001 - one malformed entity never stalls sync
            log.debug("notification materialize failed for %s", entity, exc_info=True)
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
    try:
        cfg = RelayConfig.from_env()
        in_serve = getattr(notifs, "on_notification_change_fn", None) is not None
        if not in_serve:
            token = str(getattr(cfg, "relay_secret", "") or getattr(cfg, "web_token", "") or "").strip()
            record = _post_notification(_discover_relay_url(), payload, token)
            if record is not None:
                return record
        kwargs = dict(payload)
        kwargs.pop("type")
        return notifs.emit_notification(cfg, type=type, **kwargs)
    except Exception:  # noqa: BLE001 - notification emission is best-effort
        log.debug("unified notification emit failed", exc_info=True)
        return {}
