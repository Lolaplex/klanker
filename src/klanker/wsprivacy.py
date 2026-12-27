"""Is a workspace shared with other people, or only across the owner's devices?

``shared`` closes the owner's private memory to everyone in the workspace, so
it must mean "another user takes part". Devices are not people: the hub itself,
a second computer or a replaced pairing of the same computer all belong to the
owner. The hub used to call every id missing from its pairing registry a guest,
and it is never in that registry itself, so each hub-synced workspace became
``shared`` with its owner's own devices as members.

Only positive proof lifts ``shared``. Anything unknown or unreadable keeps it.
"""
from __future__ import annotations

import logging

log = logging.getLogger("klanker")


def _registry() -> dict:
    from agents_relay.devices import load_devices

    return load_devices() or {}


def own_device_ids(host) -> frozenset[str]:
    """Every id that names one of the owner's machines, revoked ones included.

    Revoking ends a device's access; it does not turn it into another person.
    A device that was paired as anything but ``host`` is never the owner's.
    """
    from .ownership import (local_transport_device_ids, owner_uid,
                            read_user_devices_with_machines)

    uid = owner_uid(host, create=False)
    if not uid:
        return frozenset()
    ids = {str(host.host_id() or "")} | set(local_transport_device_ids(host))
    for row in read_user_devices_with_machines(host, uid, strict=True):
        ids.add(str(row.get("device_id") or ""))
        ids.add(str(row.get("host_id") or ""))
    foreign = {str(did) for did, meta in _registry().items()
               if str((meta or {}).get("role") or "") not in ("", "host")}
    return frozenset(ids - foreign - {""})


def only_own_devices(host, ws, *, sync_hosts=None) -> bool:
    """True only when every trace of participation is the owner's own."""
    try:
        from agents_workspace.members import read_members_strict

        from .ownership import (owner_uid, read_user_workspaces,
                                read_workspace_members)

        ws_id = str(ws.id)
        uid = owner_uid(host, create=False)
        own = own_device_ids(host)
        if not uid or not own:
            return False
        hosts = set(getattr(ws, "sync_hosts", None) or ()) | set(sync_hosts or ())
        if not hosts or not hosts <= own:
            return False
        owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
        if owner and owner not in own | {uid, "local"}:
            return False
        if any(str((meta or {}).get("role") or "") == "ws_member"
               and ws_id in (meta.get("allowlist") or ())
               for meta in _registry().values()):
            return False
        if any(row.get("workspace_id") == ws_id and row.get("role") != "owner"
               for row in read_user_workspaces(host, uid)):
            return False
        if any(row["uid"] != uid and row["status"] != "revoked"
               for row in read_workspace_members(ws)):
            return False
        return all(str(row["id"]) in own | {uid}
                   and str(row.get("user_id") or uid) == uid
                   for row in read_members_strict(ws))
    except Exception as exc:  # noqa: BLE001 - no proof, so the workspace stays shared
        log.warning("ws %s: cannot tell whether it is shared: %s",
                    getattr(ws, "id", "?"), exc)
        return False


def announced_policy(host, ws, policy: str, sync_hosts) -> str:
    """Policy to store for an announce: a peer's ``shared`` claim about a
    workspace that provably holds only our own devices is not taken over."""
    if policy == "shared" and only_own_devices(host, ws, sync_hosts=sync_hosts):
        return "synced"
    return policy


def settle_own_workspaces(host) -> list[str]:
    """Lift ``shared`` from workspaces that only the owner's devices use and
    drop those devices from the member list. Returns the changed ids."""
    from agents_workspace.members import read_members_strict, write_members

    changed = []
    for ws in host.list_workspaces():
        if not ws.is_shared() or not only_own_devices(host, ws):
            continue
        own = own_device_ids(host)
        rows = read_members_strict(ws)
        people = [row for row in rows if str(row["id"]) not in own]
        if people != rows:
            write_members(ws, people)
        if ws.sync_policy == "shared":
            host.update_workspace(ws.id, sync_policy="synced")
        log.info("ws %s: only the owner's own devices take part — not shared", ws.id)
        changed.append(str(ws.id))
    return changed
