"""Workshop aggregate, presence derivation, and ``map:*`` datom helpers.

Wave A5 (docs/plans/klanker-workshop.md): the workbench's workshop —
one bounded workspace+host+presence aggregate — has no bespoke storage.
State lives in the existing seams:

- presence derives from the in-memory seams the kernel already owns
  (``agents_relay.channel`` links + presence table, ``agents_relay.devices``
  paired registry, ``agents_relay.leases.hub_leases``, the kernel's
  reverse-RPC device registry) plus the host's own row — rows carry
  provenance (``self``/``channel``/``registry``/``host-rpc``) and
  ``stale`` is first-class rather than an age-out threshold.
- ``map:*`` placement datoms live in ``<ws>/store.db`` and travel through
  the same ``ingest`` op-log path as ``msg:``/``session:`` — never a side
  file.  Unplace asserts ``map:archived=true`` (restorable tombstone).

The aggregate itself is per-request derived and bounded: a caller-visible
``workspace_limit`` caps the workspace scan, ``map_limit`` caps each
workspace's object list, and truncation is reported honestly.
"""
from __future__ import annotations

import json
import time
from typing import Any

from agents_store.db import connect as store_connect
from agents_store import ingest as store_ingest

from . import mgmt
from . import store_domains
from .msgsync import _fresh_ord, actor, local_node_id, next_seq

WORKSHOP_WORKSPACE_LIMIT = 64
WORKSHOP_MAP_LIMIT = 256
WORKSHOP_STATE_WORKSPACE_LIMIT = 256

MAP_ENTITY_PREFIX = "map:"


# ----------------------------------------------------------------------
# presence derivation


def _leases_by_holder() -> dict[str, list[dict[str, Any]]]:
    """Live hub lease book rows keyed by holder device id."""
    out: dict[str, list[dict[str, Any]]] = {}
    try:
        from agents_relay import leases as relay_leases

        for row in relay_leases.hub_leases().snapshot():
            out.setdefault(str(row.get("holder") or ""), []).append(dict(row))
    except Exception:  # noqa: BLE001 - lease book absent: no lease rows
        return {}
    return out


def _registry_rows() -> dict[str, dict[str, Any]]:
    """Paired-device registry rows keyed by device id."""
    try:
        from agents_relay import devices as relay_devices

        return {str(r["id"]): dict(r) for r in relay_devices.list_public() if r.get("id")}
    except Exception:  # noqa: BLE001 - no device registry yet
        return {}


def device_row(
    device_id: str,
    *,
    ch,
    registry_row: dict[str, Any] | None,
    self_id: str,
    self_label: str,
    leases: list[dict[str, Any]],
    rpc_row: dict[str, Any] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """One presence row with provenance.

    ``stale`` is first-class: a device that left a presence/registry trace
    but holds no live link stays visible as ``stale`` + ``offline`` rather
    than vanishing — a dropped device with a live lease is the exact row a
    session plan needs to see.
    """
    pres = ch.presence(device_id) if ch is not None else {}
    connected = bool(pres.get("connected"))
    is_self = bool(self_id) and device_id == self_id
    online = connected or is_self
    reg = registry_row or {}
    last_seen = float(pres.get("ts") or reg.get("last_seen") or 0.0)
    if is_self:
        # the local caller's own row is serving this request right now
        last_seen = now if now is not None else time.time()
    if rpc_row is not None:
        hb = rpc_row.get("last_heartbeat")
        if hb:
            last_seen = max(last_seen, float(hb))
        online = online or bool(rpc_row.get("connected"))
        connected = connected or bool(rpc_row.get("connected"))
    if is_self:
        provenance = "self"
    elif rpc_row is not None:
        provenance = "host-rpc"
    elif connected or pres.get("ts"):
        provenance = "channel"
    elif reg:
        provenance = "registry"
    else:
        provenance = "lease"
    status = str(pres.get("status") or "online") if online else "offline"
    row = {
        "device_id": device_id,
        "host_id": str(reg.get("host_id") or (self_id if is_self else "")),
        "label": str(reg.get("label") or (self_label if is_self else "") or device_id),
        "role": ("host" if (is_self or reg.get("role") == "host") else str(reg.get("role") or "member")),
        "self": is_self,
        "online": online,
        "via": ("local" if is_self else "channel" if online else "none"),
        "last_seen": last_seen,
        "presence_age_sec": (round((now or time.time()) - last_seen, 3) if last_seen else None),
        "status": status,
        "stale": bool(last_seen) and not online,
        "leases": [dict(r) for r in leases],
        "provenance": provenance,
    }
    if rpc_row is not None:
        row["rpc_status"] = str(rpc_row.get("status") or "")
    return row


def presence_map(
    host=None,
    *,
    rpc_devices: list[dict[str, Any]] | None = None,
    now: float | None = None,
) -> dict[str, dict[str, Any]]:
    """device_id -> presence row across every in-memory seam."""
    from agents_relay import channel

    ch = channel.hub()
    self_id = ""
    self_label = ""
    if host is not None:
        try:
            self_id = str(host.host_id() or "")
            self_label = str(host.host_label() or "").strip()
        except Exception:  # noqa: BLE001 - self row id is best-effort
            self_id = ""
    registry = _registry_rows()
    leases = _leases_by_holder()
    rpc_rows = {str(r.get("device_id") or ""): r for r in (rpc_devices or []) if r.get("device_id")}
    members = (
        set(ch.connected_devices())
        # the presence table has no public enumeration — a disconnected
        # device's stale row must still surface, so read it guarded
        | set(getattr(ch, "_presence", {}) or {})
        | set(registry)
        | set(rpc_rows)
        | {h for h in leases if h}
        | ({self_id} if self_id else set())
    )
    return {
        did: device_row(
            did,
            ch=ch,
            registry_row=registry.get(did),
            self_id=self_id,
            self_label=self_label,
            leases=leases.get(did) or [],
            rpc_row=rpc_rows.get(did),
            now=now,
        )
        for did in sorted(members)
    }


def hub_offline(ch=None) -> bool:
    """True only when this process is spoke-configured and its hub link is dead.

    A hub serving devices is not offline; a local-only host with no
    hubs.json is not offline — the flag marks a configured-but-dead uplink.
    """
    if ch is None:
        try:
            from agents_relay import channel

            ch = channel.hub()
        except Exception:  # noqa: BLE001
            ch = None
    if ch is not None and ch.connected_devices():
        return False
    try:
        links = mgmt.hub_links().get("links") or []
    except Exception:  # noqa: BLE001 - hubs.json unreadable: not offline
        return False
    if not links:
        return False
    return not any(bool(link.get("connected")) for link in links)


def presence_state(host=None, *, rpc_devices=None) -> dict[str, Any]:
    """Full ``presence`` stream-topic projection (baseline + derive)."""
    try:
        from agents_relay import channel

        ch = channel.hub()
    except Exception:  # noqa: BLE001
        ch = None
    self_id = ""
    if host is not None:
        try:
            self_id = str(host.host_id() or "")
        except Exception:  # noqa: BLE001
            self_id = ""
    return {
        "devices": presence_map(host, rpc_devices=rpc_devices),
        "self_device_id": self_id,
        "hub_offline": hub_offline(ch),
        "as_of": round(time.time(), 3),
    }


# ----------------------------------------------------------------------
# workshop aggregate


def _read_map(ws_dir, ws_id: str, *, limit: int) -> tuple[dict[str, Any], bool, bool, str | None]:
    """map:<id> object rows + the board:project pin from the workspace store.

    ``(objects, truncated, error, board_project)`` — a store.db that exists
    but cannot be read is an honest ``map_error`` on the row, never a
    silent empty map."""
    db = ws_dir / "store.db"
    if not db.is_file():
        return {}, False, False, None
    conn = None
    try:
        from . import board as _board

        conn = store_connect(db)
        objects, truncated = map_objects_map(conn, limit=limit)
        return objects, truncated, False, _board.read_pin(conn, ws_id)
    except Exception:  # noqa: BLE001 - unreadable store: flagged on the row
        return {}, False, True, None
    finally:
        if conn is not None:
            conn.close()


def workspace_row(ws, devices: dict[str, dict[str, Any]], *, map_limit: int) -> dict[str, Any]:
    """One bounded workshop workspace row — members annotated from the
    shared presence map, never per-member network calls."""
    member_ids = {str(d) for d in (getattr(ws, "sync_hosts", None) or ())}
    execution = getattr(ws, "execution", None) or {}
    owner = str(execution.get("owner") or "")
    default = str(getattr(ws, "default_host", "") or "")
    for extra in (owner, default):
        if extra:
            member_ids.add(extra)
    for did, row in devices.items():
        for lease in row.get("leases") or []:
            if lease.get("ws") == ws.id:
                member_ids.add(did)
    members = [devices[did] for did in sorted(member_ids) if did in devices]
    member_ids -= set(devices)
    for did in sorted(member_ids):
        # a member with no presence trace at all still gets an honest row
        members.append(
            {
                "device_id": did,
                "host_id": "",
                "label": did,
                "role": "member",
                "self": False,
                "online": False,
                "via": "none",
                "last_seen": 0.0,
                "presence_age_sec": None,
                "status": "offline",
                "stale": False,
                "leases": [],
                "provenance": "member",
            }
        )
    ws_leases = [dict(r) for m in members for r in (m.get("leases") or []) if r.get("ws") == ws.id]
    map_rows, map_truncated, map_error, board_project = _read_map(ws.dir, ws.id, limit=map_limit)
    row = {
        "workspace_id": ws.id,
        "label": str(getattr(ws, "label", "") or ""),
        "sync_policy": str(getattr(ws, "sync_policy", "") or ""),
        "sync_hosts": sorted(str(d) for d in (getattr(ws, "sync_hosts", None) or ())),
        "default_host": default,
        "execution_owner": owner,
        "members": members,
        "leases": ws_leases,
        "map": map_rows,
        "map_truncated": map_truncated,
        "map_error": map_error,
        "board_project": board_project,
        "offline_hosts": sorted(m["device_id"] for m in members if not m.get("online")),
        "busy_hosts": sorted(m["device_id"] for m in members if m.get("status") == "busy"),
    }
    return row


def workshop_state(
    host,
    *,
    workspace_limit: int = WORKSHOP_WORKSPACE_LIMIT,
    map_limit: int = WORKSHOP_MAP_LIMIT,
    rpc_devices=None,
) -> dict[str, Any]:
    """The bounded workspace+host+presence aggregate.

    Everything here is derived at call time — no invented storage layer —
    and every bound is caller-visible: the workspace scan caps at
    ``workspace_limit`` and reports ``truncated`` rather than silently
    dropping rows.
    """
    devices = presence_map(host, rpc_devices=rpc_devices)
    workspaces = host.list_workspaces() if host is not None else []
    truncated = len(workspaces) > workspace_limit
    rows = {}
    for ws in workspaces[:workspace_limit]:
        rows[ws.id] = workspace_row(ws, devices, map_limit=map_limit)
    self_id = ""
    if host is not None:
        try:
            self_id = str(host.host_id() or "")
        except Exception:  # noqa: BLE001
            self_id = ""
    return {
        "workspaces": rows,
        "devices": devices,
        "self_device_id": self_id,
        "hub_offline": hub_offline(),
        "workspace_limit": workspace_limit,
        "truncated": truncated,
        "as_of": round(time.time(), 3),
    }


def hosts_payload(ws, self_id: str, spoke_hosts_fn=None) -> dict[str, Any]:
    """The ``/v1/workspaces/<ws>/hosts`` shape for one workspace.

    Delegates to the agents-relay derivation — ``online`` = live channel
    link, presence from the last inbound frame, leases from the hub lease
    book; on a spoke with no inbound links the hub's own map is relayed
    through ``spoke_hosts_fn`` (``klanker.mgmt.spoke_hosts``), which is a
    single bounded call with internal request timeouts.  Unreachable rows
    carry ``hub_offline``/``offline`` status rather than blocking.
    """
    from agents_relay import http_adapter

    return http_adapter._ws_hosts_payload(
        ws,
        {"device_id": self_id},
        spoke_hosts_fn=spoke_hosts_fn or mgmt.spoke_hosts,
    )


# ----------------------------------------------------------------------
# map:* datoms


def map_objects_map(conn, *, limit: int = WORKSHOP_MAP_LIMIT) -> tuple[dict[str, Any], bool]:
    """``{object_id: row}`` for ``map:*`` entities in the current view.

    Rows decode under their attr's value_type (``map:x``/``map:y`` are
    json numbers, ``map:archived`` a bool); archived objects stay visible
    with ``archived: true`` — the restorable trace, not a delete.
    """
    objects: dict[str, dict[str, Any]] = {}
    truncated = False
    for entity, attr, value in conn.execute(
        "SELECT e, a, v FROM v_current WHERE a LIKE 'map:%' ORDER BY e, a"
    ):
        if not str(entity).startswith(MAP_ENTITY_PREFIX):
            continue
        object_id = str(entity)[len(MAP_ENTITY_PREFIX):]
        if object_id not in objects:
            if len(objects) >= limit:
                truncated = True
                break
            objects[object_id] = {"id": object_id, "kind": "", "ref": "", "dock": "", "archived": False}
        row = objects[object_id]
        key = str(attr)[len(MAP_ENTITY_PREFIX):]
        if key == "id":
            row["id"] = str(value)
        elif key in ("kind", "ref", "dock"):
            row[key] = str(value)
        elif key in ("x", "y"):
            try:
                row[key] = json.loads(value)
            except (TypeError, ValueError):
                row[key] = value
        elif key == "archived":
            row["archived"] = value == "true"
        else:
            row.setdefault("extra", {})[key] = value
    return objects, truncated


def map_objects(conn, *, limit: int = WORKSHOP_MAP_LIMIT) -> list[dict[str, Any]]:
    objects, _ = map_objects_map(conn, limit=limit)
    return [objects[k] for k in sorted(objects)]


def _map_datoms(object_id: str, fields: dict[str, Any]) -> list[tuple]:
    """Build the (e, a, v, added) datom list for one placement update."""
    entity = f"{MAP_ENTITY_PREFIX}{object_id}"
    datoms: list[tuple] = [(entity, "map:id", object_id, True)]
    if "kind" in fields and fields["kind"] is not None:
        datoms.append((entity, "map:kind", str(fields["kind"]), True))
    if "ref" in fields and fields["ref"] is not None:
        datoms.append((entity, "map:ref", str(fields["ref"]), True))
    for key in ("x", "y"):
        if key in fields and fields[key] is not None:
            datoms.append((entity, f"map:{key}", json.dumps(fields[key]), True))
    if "dock" in fields and fields["dock"] is not None:
        datoms.append((entity, "map:dock", str(fields["dock"]), True))
    if "archived" in fields and fields["archived"] is not None:
        datoms.append((entity, "map:archived", "true" if fields["archived"] else "false", True))
    return datoms


def map_place(conn, *, object_id: str, node: str | None = None, **fields) -> dict[str, Any]:
    """Assert one ``map:<id>`` placement as a local-origin op.

    Same ``ingest`` op-log path as ``msg:``/``session:`` writes — the op
    lands in ``op`` with a local ``map`` actor, so the wssync drain ships
    it to every share peer verbatim.  Returns the ingested object row.
    """
    store_domains.ensure_domains(conn)
    node = node or local_node_id()
    origin = actor("map", node, object_id)
    datoms = _map_datoms(object_id, fields)
    result = store_ingest.ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), datoms)
    if result.refused:
        raise ValueError(f"map:{object_id} datoms refused by ingest: {result.refused} row(s)")
    objects, _ = map_objects_map(conn, limit=WORKSHOP_MAP_LIMIT)
    return {"object": objects.get(object_id) or {"id": object_id}, "applied": result.applied}


def map_remove(conn, *, object_id: str, node: str | None = None) -> dict[str, Any]:
    """Unplace = ``map:archived=true`` tombstone, never a physical delete."""
    return map_place(conn, object_id=object_id, node=node, archived=True)
