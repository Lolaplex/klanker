"""Owner-fleet device management CLI."""
from __future__ import annotations

import json
import sys
from argparse import Namespace


def _host():
    from agents_workspace import Host

    return Host.from_env()


def cmd_device_pair(args) -> int:
    """Mint the existing owner-fleet pairing credential."""
    from .remotes_cli import cmd_pair

    return cmd_pair(Namespace(
        remote=True,
        ttl=int(getattr(args, "ttl", 60) or 60),
        ws="",
        hub="",
    ))


def cmd_device_list(args) -> int:
    from .ownership import (
        owner_uid,
        paired_host_devices,
        read_device_sync,
        read_user_devices,
    )

    host = _host()
    uid = owner_uid(host, create=False)
    rows = read_user_devices(host, uid) if uid else []
    known = paired_host_devices(host)
    cfg = read_device_sync(host).get("devices", {})
    by_id = {row["device_id"]: row for row in rows}
    for device_id in known:
        by_id.setdefault(device_id, {
            "device_id": device_id,
            "label": str(known[device_id].get("label") or device_id),
            "status": "active",
            "sync_mode": "full",
            "excluded_workspaces": [],
            "paired_at": "",
            "revoked_at": "",
        })
    out = []
    for device_id, row in sorted(by_id.items()):
        local_cfg = cfg.get(device_id) if isinstance(cfg.get(device_id), dict) else {}
        out.append({
            "device_id": device_id,
            "label": str(row.get("label") or device_id),
            "status": str(row.get("status") or "active"),
            "sync_mode": str(local_cfg.get("sync_mode") or row.get("sync_mode") or "full"),
            "excluded_workspaces": list(local_cfg.get("excluded_workspaces")
                                        or row.get("excluded_workspaces") or []),
            "paired_at": str(row.get("paired_at") or ""),
            "revoked_at": str(row.get("revoked_at") or ""),
        })
    if getattr(args, "json", False):
        print(json.dumps({"uid": uid, "devices": out}, indent=2, sort_keys=True))
    else:
        if not out:
            print("no owner-fleet devices known")
        for row in out:
            excluded = ",".join(row["excluded_workspaces"]) or "-"
            print(f"{row['device_id']}\t{row['status']}\t{row['sync_mode']}\t"
                  f"excluded={excluded}\t{row['label']}")
    return 0


def cmd_device_revoke(args) -> int:
    from .ownership import (
        owner_uid,
        read_user_devices,
        reconcile_user_device_directory,
        reconcile_user_sync_hosts,
        revoke_device_transport_and_control,
    )

    host = _host()
    reconcile_user_device_directory(host)
    uid = owner_uid(host, create=False)
    device_id = str(getattr(args, "device_id", "") or "").strip()
    if not uid or not device_id:
        print("Error: owner user and device id are required", file=sys.stderr)
        return 2
    rows = [row for row in read_user_devices(host, uid) if row.get("device_id") == device_id]
    if not rows:
        print(f"Error: unknown owner-fleet device: {device_id}", file=sys.stderr)
        return 2
    revoked = revoke_device_transport_and_control(
        host, device_id, node=str(host.host_id()))
    compiled = reconcile_user_sync_hosts(host, node=str(host.host_id()))
    transport = "transport credential revoked" if revoked.get("transport_revoked") \
        else "no local transport credential row"
    print(f"device {device_id}: revoked ({transport}); user sync hosts: "
          f"{', '.join(compiled.get('hosts') or []) or 'none — closed'}")
    print("workspace membership recompiles on the next sync tick")
    return 0


def cmd_device_sync_config(args) -> int:
    from .ownership import write_device_sync_row

    host = _host()
    device_id = str(getattr(args, "device_id", "") or "").strip()
    excluded = []
    raw = str(getattr(args, "exclude", "") or "")
    if raw:
        excluded = [part.strip() for part in raw.split(",") if part.strip()]
    row = write_device_sync_row(
        host,
        device_id,
        sync_mode=str(getattr(args, "sync_mode", "") or "full"),
        excluded_workspaces=excluded,
    )
    print(json.dumps({"device_id": device_id, **row}, indent=2, sort_keys=True))
    return 0
