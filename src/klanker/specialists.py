"""Specialist registry (klanker MAIN-2).

A specialist is a workspace/user-pool persona whose manifest carries
``role == "specialist"``. The singular main client (user plane) is the
only equal-rank client persona and is never itself listed here — the
registry exists so delegation can resolve exactly the personas a mission
may hand scoped task briefs to.

Privacy invariant: this module reads persona manifests and synced
``persona:*`` projections only. It never touches user-plane memory.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def _persona_row_role(row: dict) -> str:
    return str(row.get("role") or "").strip()


def list_specialist_rows(ws) -> list[dict]:
    """Specialist roster rows for one workspace (role=specialist only).

    Personas without the specialist marker (legacy equal-rank client
    personas) are excluded deliberately: MAIN-1 migration marks every
    preserved persona a specialist, so anything still unmarked is either
    corrupt or an un-migrated equal-rank client and must not receive
    delegations fail-open.
    """
    try:
        from agents_relay.workspaces import list_personas

        rows = list_personas(ws)
    except Exception:  # noqa: BLE001 - registry read failure is an empty roster
        rows = _manifest_rows(ws)
    main_id = main_client_persona_id(ws)
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        if _persona_row_role(row) != "specialist" or row.get("team"):
            continue
        pid = str(row.get("id") or "").strip()
        if not pid:
            continue
        # Belt-and-braces: the singular main client is never a delegation
        # target, even if a manifest wrongly carries the specialist role.
        if pid == "main_client" or pid == main_id:
            continue
        from .staff import BUILTIN

        item = dict(row)
        item["id"] = pid
        item["builtin"] = pid in BUILTIN
        item["workspace"] = str(getattr(ws, "id", "") or "")
        item["status"] = specialist_status(ws, pid, row)
        out.append(item)
    return sorted(out, key=lambda r: str(r.get("id") or ""))


def _manifest_rows(ws) -> list[dict]:
    """Disk-only fallback roster (relay personas API unavailable)."""
    root = Path(getattr(ws, "personas", "") or "")
    rows: list[dict] = []
    if not root.is_dir():
        return rows
    for entry in sorted(root.iterdir()):
        manifest = entry / "persona.json"
        if not (entry.is_dir() and manifest.is_file()):
            continue
        try:
            data = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict):
            data.setdefault("id", entry.name)
            rows.append(data)
    return rows


def specialist_status(ws, persona_id: str, row: dict | None = None) -> str:
    """Best-effort reachability/activity status for one specialist.

    ``paused`` when the persona refuses A2A messages, ``running`` when a
    background job is active for it, else ``idle``. Status is a projection
    hint for the operator UI, never an authority gate.
    """
    row = row or {}
    if row.get("accepts_messages") is False:
        return "paused"
    try:
        from agents_relay.coding_jobs import list_jobs

        for job in list_jobs(ws, persona=persona_id):
            if str(job.get("status") or "") in ("queued", "running"):
                return "running"
    except Exception:  # noqa: BLE001 - status is best-effort, roster still reads
        pass
    # Non-terminal signed A2A claims targeted at this persona mean a run
    # is leased/running/retrying for it right now.
    try:
        from agents_store.db import connect as _connect

        from .a2a_dispatch import _claims_by_message

        conn = _connect(Path(ws.dir) / "store.db", check_same_thread=False)
        try:
            for claim in _claims_by_message(conn).values():
                if str(claim.get("persona") or "") != str(persona_id):
                    continue
                if str(claim.get("state") or "") not in ("done", "dead_letter", "invalid"):
                    return "running"
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - status is best-effort, roster still reads
        pass
    return "idle"


def get_specialist(ws, persona_id: str) -> dict | None:
    """Resolve one specialist by id, or None when absent/not a specialist."""
    pid = str(persona_id or "").strip()
    if not pid:
        return None
    for row in list_specialist_rows(ws):
        if str(row.get("id") or "") == pid:
            return row
    return None


def list_all_specialists(host, *, workspace: str = "") -> list[dict]:
    """Roster across every host workspace, or one when ``workspace`` is set."""
    out: list[dict] = []
    try:
        rows = list(host.list_workspaces())
    except Exception:  # noqa: BLE001 - host enumeration failure is an empty roster
        return out
    wanted = str(workspace or "").strip()
    for ws in rows:
        if wanted and str(ws.id) != wanted:
            continue
        out.extend(list_specialist_rows(ws))
    return sorted(out, key=lambda r: (str(r.get("workspace") or ""), str(r.get("id") or "")))


def main_client_persona_id(ws) -> str:
    """The sender persona used for scoped briefs: the singular main client.

    Workspace default personas predate the main-client plane and are
    specialists after migration. They must never impersonate the user-plane
    client, so the sender id is fixed regardless of workspace defaults.
    """
    return "main_client"
