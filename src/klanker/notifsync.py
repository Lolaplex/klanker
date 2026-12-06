"""Canonical notification projection between relay JSON and store datoms.

Relay owns the host-local notification center. Klanker projects every
workspace-scoped notification into ``<ws>/store.db`` so the normal op-log
sync carries it to peer hosts; incoming datoms are materialized back into
relay JSON without re-emitting sync hooks or external chat delivery.
"""
from __future__ import annotations

import json
import logging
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
from .store_domains import NOTIF_ATTRS, ensure_domains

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
