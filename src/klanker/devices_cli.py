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
    from .mgmt import _canonical_machine_rows
    from .ownership import (
        owner_uid,
        paired_host_devices,
        read_device_sync,
        reconcile_user_device_directory,
        reconcile_user_machine_directory,
    )

    host = _host()
    uid = owner_uid(host, create=False)
    if uid:
        reconcile_user_machine_directory(host, strict=False)
        reconcile_user_device_directory(host, strict=False)
        out = []
        for row in _canonical_machine_rows(host, uid, strict=True):
            out.append({
                "device_id": row["device_id"],
                "host_id": row["host_id"],
                "label": row["label"],
                "status": row["status"],
                "sync_mode": row["sync_mode"],
                "excluded_workspaces": list(row.get("excluded_workspaces") or []),
                "paired_at": row.get("paired_at") or "",
                "revoked_at": row.get("revoked_at") or "",
                "machine_host_id": row["host_id"],
                "binding_ids": list(row.get("binding_ids") or []),
                "host_id_aliases": list(row.get("host_id_aliases") or []),
                "eligible_channel_ids": list(row.get("eligible_channel_ids") or []),
                "eligible": bool(row.get("eligible_channel_ids")),
                "is_self": bool(row.get("is_self")),
                "online": bool(row.get("online")),
            })
    else:
        # Legacy pre-owner-plane install: transport rows are all the truth
        # this host has. They are display evidence only, not fleet projection.
        known = paired_host_devices(host)
        cfg = read_device_sync(host).get("devices", {})
        out = []
        for device_id in sorted(known):
            row = known[device_id]
            local_cfg = cfg.get(device_id) if isinstance(cfg.get(device_id), dict) else {}
            out.append({
                "device_id": device_id,
                "host_id": str(row.get("host_id") or ""),
                "label": str(row.get("label") or device_id),
                "status": "active",
                "sync_mode": str(local_cfg.get("sync_mode") or "full"),
                "excluded_workspaces": list(local_cfg.get("excluded_workspaces") or []),
                "paired_at": "",
                "revoked_at": "",
                "machine_host_id": str(row.get("host_id") or ""),
                "binding_ids": [device_id],
                "host_id_aliases": [],
                "eligible_channel_ids": [device_id],
                "eligible": True,
                "is_self": False,
                "online": False,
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
