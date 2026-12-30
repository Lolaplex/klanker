"""One-shot end of legacy multi-person workspace sharing.

Legacy ``shared`` workspaces were replicated through member devices.  The
replacement model shares with a person's user id through ``peers.py``; this
module converts the old transport shape once, locally, before sync starts.
It never deletes workspace content: the copy stays intact and the old member
receives the ordinary freeze revoke on its next contact.
"""
from __future__ import annotations

import json
import logging
import os
import tempfile
import time
from pathlib import Path

from .notifsync import emit_klanker_notification

log = logging.getLogger("klanker")


def _atomic_workspace_meta(ws, meta: dict) -> None:
    path = Path(ws.dir) / "workspace.json"
    fd, tmp = tempfile.mkstemp(prefix=".workspace.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(meta, fh, indent=2, sort_keys=True)
            fh.write("\n")
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _owner_rows(host) -> tuple[str, list[dict]]:
    from .ownership import owner_uid, read_user_devices_with_machines

    uid = owner_uid(host, create=False)
    if not uid:
        return "", []
    try:
        return uid, read_user_devices_with_machines(host, uid, strict=False)
    except Exception as exc:  # noqa: BLE001 - no proof means no own fleet
        log.warning("owner device rows unreadable during share end: %s", exc)
        return uid, []


def _active_own_devices(host) -> tuple[frozenset[str], frozenset[str]]:
    """(active own ids, active own ids on other machines)."""
    uid, rows = _owner_rows(host)
    if not uid:
        return frozenset(), frozenset()
    try:
        local_host = str(host.host_id() or "")
    except Exception:  # noqa: BLE001
        local_host = ""
    try:
        from .ownership import local_transport_device_ids

        local_transport = set(local_transport_device_ids(host))
    except Exception:  # noqa: BLE001
        local_transport = set()
    active: set[str] = set()
    other: set[str] = set()
    for row in rows:
        if str(row.get("status") or "active") != "active" or row.get("dismissed"):
            continue
        did = str(row.get("device_id") or "").strip()
        hid = str(row.get("host_id") or "").strip()
        if not did:
            continue
        active.add(did)
        is_this_machine = bool(
            (hid and hid == local_host) or did in local_transport
        )
        if not is_this_machine:
            other.add(did)
    return frozenset(active), frozenset(other)


def _foreign_transport_ids(host, ws, own_all: frozenset[str]) -> list[str]:
    ids = {
        str(device) for device in (getattr(ws, "sync_hosts", None) or ())
        if str(device) and str(device) not in own_all
    }
    try:
        from agents_relay.devices import load_devices

        for device, meta in (load_devices() or {}).items():
            if not isinstance(meta, dict):
                continue
            if str(meta.get("role") or "") == "ws_member" and str(ws.id) in {
                    str(item) for item in (meta.get("allowlist") or []) if str(item)}:
                ids.add(str(device))
    except Exception:  # noqa: BLE001 - sync_hosts still names the legacy members
        pass
    return sorted(ids)


def _rewrite_members_json(ws, own_all: frozenset[str]) -> None:
    from agents_workspace.members import read_members_strict, write_members

    rows = read_members_strict(ws)
    # The list names people. Own devices are not people, and with more than one
    # row the workspace would go on counting as shared.
    devices = own_all | {str(device) for device in (getattr(ws, "sync_hosts", None) or ())}
    keep = [row for row in rows if str(row.get("id") or "") not in devices]
    if keep != rows:
        write_members(ws, keep)


def _revoke_foreign_member_rows(ws, owner_uid: str, *, node: str) -> None:
    from .ownership import read_workspace_members, upsert_workspace_member

    for row in read_workspace_members(ws):
        uid = str(row.get("uid") or "")
        if not uid or uid == owner_uid:
            continue
        if str(row.get("status") or "active") == "revoked":
            continue
        upsert_workspace_member(
            ws, uid, node=node,
            role=str(row.get("role") or "member"),
            granted_by=str(row.get("granted_by") or ""),
            status="revoked")


def _write_ended_workspace(host, ws, *, policy: str, hosts: list[str],
                           execution: dict) -> None:
    """Replace the legacy share tuple in one workspace.json write."""
    path = Path(ws.dir) / "workspace.json"
    meta = json.loads(path.read_text(encoding="utf-8"))
    if policy == "local":
        meta.pop("sync_policy", None)
        meta.pop("sync_hosts", None)
    else:
        meta["sync_policy"] = policy
        if hosts:
            meta["sync_hosts"] = sorted(dict.fromkeys(str(x) for x in hosts if str(x)))
        else:
            meta.pop("sync_hosts", None)
    clean_exec = {
        key: value for key, value in dict(execution or {}).items()
        if key in {"owner", "failover", "lease_sec", "allow_host_git",
                   "container_net", "container_pids_limit", "container_memory",
                   "container_cpus"}
    }
    if clean_exec:
        meta["execution"] = clean_exec
    else:
        meta.pop("execution", None)
    _atomic_workspace_meta(ws, meta)


def end_legacy_workspace_shares(host=None, *, send_revoke=None) -> dict:
    """End every legacy ``shared`` workspace once; return conversion stats.

    ``send_revoke(device, ws)`` is the delivery hook supplied by serve boot.
    It is expected to queue the existing durable ``ws:revoke`` lane rather
    than require the foreign device to be online.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    from . import wsprivacy
    from .ownership import owner_uid

    owner = owner_uid(host, create=False)
    own_all = wsprivacy.own_device_ids(host)
    active_own, other_own = _active_own_devices(host)
    try:
        node = str(host.host_id() or "local")
    except Exception:  # noqa: BLE001
        node = "local"
    ended: list[str] = []
    errors: dict[str, str] = {}
    for ws in host.list_workspaces():
        if str(getattr(ws, "sync_policy", "local") or "local") != "shared":
            continue
        ws_id = str(ws.id)
        try:
            foreign = _foreign_transport_ids(host, ws, own_all)
            desired_hosts = sorted(active_own)
            policy = "synced" if other_own else "local"
            if not other_own:
                desired_hosts = []
            exec_prev = dict(getattr(ws, "execution", None) or {})
            execution = dict(exec_prev)
            owner_id = str(execution.get("owner") or "")
            if owner_id and owner_id not in active_own:
                execution.pop("owner", None)
            if policy == "synced" and not execution.get("owner"):
                execution["owner"] = desired_hosts[0] if desired_hosts else ""
            if send_revoke is not None:
                for device in foreign:
                    try:
                        send_revoke(device, ws_id)
                    except Exception as exc:  # noqa: BLE001 - local conversion still happens
                        log.warning("ws %s: revoke queue for %s failed: %s", ws_id, device, exc)
            _revoke_foreign_member_rows(ws, owner, node=node)
            _rewrite_members_json(ws, own_all)
            _write_ended_workspace(
                host, ws, policy=policy, hosts=desired_hosts, execution=execution)
            label = str(getattr(ws, "label", "") or ws_id)
            emit_klanker_notification(
                type="sharing-ended",
                title=(
                    f"Sharing {label} has ended. Both sides keep their copy. "
                    "You can share it again with a person's user id."),
                body="",
                workspace=ws_id,
                scope="user",
                source="share-end",
                ref_id=ws_id,
                dedupe_key=f"share-end:{ws_id}")
            log.info("ws %s: legacy sharing ended; policy=%s members=%s",
                     ws_id, policy, desired_hosts)
            ended.append(ws_id)
        except Exception as exc:  # noqa: BLE001 - one bad ws must not block serve
            log.warning("ws %s: share-end migration failed: %s", ws_id, exc)
            errors[ws_id] = str(exc)
    return {"ended": ended, "errors": errors, "at": int(time.time())}
