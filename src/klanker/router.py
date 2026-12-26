"""Deterministic, unsynced workspace router block (W2).

The router renders a compact, hash-stable markdown block describing the
active workspace (purpose, skills, workspace specialists, active
missions, linked repos) for prompt injection. It is strictly read-only:
it never writes to disk or the store, never synchronizes, and reads
exclusively from the workspace surface — never the user plane.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Any

MAX_ROUTER_LINES = 60
_FALSE_TOKENS = frozenset({"0", "false", "no", "off"})

_INACTIVE_MISSION_STATUSES = frozenset({"done", "archived"})


def router_enabled() -> bool:
    return os.environ.get("KLANKER_ROUTER", "1").strip().lower() not in _FALSE_TOKENS


def _ws_meta(ws: Any) -> dict[str, Any]:
    try:
        raw = (Path(ws.dir) / "workspace.json").read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _ws_purpose(ws: Any) -> str:
    purpose = str(
        getattr(ws, "purpose", "") or getattr(ws, "description", "") or ""
    ).strip()
    if purpose:
        return purpose
    meta = _ws_meta(ws)
    for key in ("purpose", "description"):
        val = meta.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _read_ws_tree(ws: Any):
    from .surface import WORKSPACE_SURFACE, read_surface

    return read_surface(Path(ws.dir), WORKSPACE_SURFACE)


def _ws_skills(ws: Any) -> list[tuple[str, str]]:
    from .surface import (
        WORKSPACE_SURFACE,
        parse_skill_frontmatter,
        quarantined_paths,
        validate_surface,
    )

    tree = _read_ws_tree(ws)
    issues = validate_surface(tree, WORKSPACE_SURFACE)
    quarantined = set(quarantined_paths(issues))
    out: list[tuple[str, str]] = []
    for key in sorted(tree.entries):
        parts = key.split("/")
        if len(parts) < 3 or parts[0] != "skills" or parts[-1] != "SKILL.md":
            continue
        if key in quarantined:
            continue
        name = parts[-2]
        meta, _body = parse_skill_frontmatter(tree.entries[key].content)
        desc = " ".join(str(meta.get("description") or "").split())[:120]
        out.append((name, desc))
    return out


def _ws_specialists(ws: Any) -> list[tuple[str, str, str]]:
    """Workspace-scoped specialists only — never user-plane specialists."""
    try:
        from .specialists import list_specialist_rows

        rows = list_specialist_rows(ws)
    except Exception:  # noqa: BLE001 - roster read failure is an empty roster
        return []
    out: list[tuple[str, str, str]] = []
    for row in sorted(rows, key=lambda r: str(r.get("id") or "")):
        if not isinstance(row, dict):
            continue
        pid = str(row.get("id") or "").strip()
        if not pid:
            continue
        label = str(row.get("display_name") or "").strip() or pid
        desc = str(row.get("description") or row.get("summary") or "")
        short = ""
        for line in desc.splitlines():
            line = " ".join(line.split())
            if line:
                short = line[:80]
                break
        out.append((pid, label, short))
    return out


def _ws_missions_with_ids(ws: Any) -> list[tuple[str, str, str]]:
    store_path = Path(ws.dir) / "store.db"
    if not store_path.is_file():
        return []
    try:
        conn = None
        try:
            from agents_store import mission_store
            from agents_store.db import connect
            from agents_store.store import Store

            conn = connect(store_path)
            rows = mission_store.list_missions(
                Store(conn, "router-readonly"), include_archived=False)
        except Exception:  # noqa: BLE001 - unreadable store means no missions
            return []
    finally:
        if conn is not None:
            conn.close()
    keyed: list[tuple[str, str, str]] = []
    for mission in rows:
        if not isinstance(mission, dict):
            continue
        meta = mission.get("meta") or {}
        status = str(meta.get("status") or "").strip()
        title = " ".join(str(meta.get("title") or "").split())
        if not title or not status:
            continue
        if status in _INACTIVE_MISSION_STATUSES:
            continue
        keyed.append((status, title, str(mission.get("mission_id") or "")))
    keyed.sort()
    return [(mid, title, status) for status, title, mid in keyed]


def _ws_missions(ws: Any) -> list[tuple[str, str]]:
    return [(title, status) for _mid, title, status in _ws_missions_with_ids(ws)]


def _ws_repos(ws: Any) -> list[tuple[str, str]]:
    repos = getattr(ws, "repos", ()) or ()
    if not repos:
        meta = _ws_meta(ws)
        rows = meta.get("repos")
        repos = rows if isinstance(rows, list) else ()
    out: list[tuple[str, str]] = []
    for row in repos:
        if not isinstance(row, dict):
            continue
        slug = str(row.get("slug") or "").strip()
        if not slug:
            continue
        # Never leak host-local filesystem paths into the router block.
        url = str(row.get("url") or "").strip()
        out.append((slug, url))
    return sorted(out)


def _ws_staged_topics(ws: Any) -> list[Any]:
    """Active staged topic workflows under the workspace root (fail-open)."""
    try:
        from .staged_topics import inspect_staged_topics

        snaps = inspect_staged_topics(Path(ws.dir))
    except Exception:  # noqa: BLE001 - unreadable/missing topics mean no badges
        return []
    out: list[Any] = []
    for snap in snaps or []:
        if str(getattr(snap, "status", "") or "") != "done":
            out.append(snap)
    return out


def _ws_topics(ws: Any) -> list[tuple[str, str]]:
    """Merged active topics: staged workflow topics plus read-only store missions.

    Deduplicated by ``topic_id == mission_id`` — a staged topic shadows the
    store mission of the same id. Sorted deterministically by
    ``(title.lower(), badge)``.
    """
    staged = _ws_staged_topics(ws)
    missions = _ws_missions_with_ids(ws)
    entries: list[tuple[str, str]] = []
    staged_by_id: set[str] = set()
    for snap in staged:
        topic_id = str(getattr(snap, "topic_id", "") or "")
        if topic_id:
            staged_by_id.add(topic_id)
        status = str(getattr(snap, "status", "") or "")
        stage = str(getattr(snap, "current_stage", "") or "")
        reason = str(getattr(snap, "needs_you_reason", "") or "")
        if status == "needs_you" and reason:
            badge = f"stage {stage} · needs_you: {reason[:60]}"
        elif stage:
            badge = f"stage {stage} · {status}"
        else:
            badge = status
        title = str(getattr(snap, "title", "") or "") or topic_id
        display = f"{title} (topics/{topic_id})" if (topic_id and title != topic_id) else title
        entries.append((display, badge))
    for mission_id, title, status in missions:
        if mission_id and mission_id in staged_by_id:
            continue
        entries.append((title, status))
    entries.sort(key=lambda row: (row[0].lower(), row[1]))
    return entries


def render_workspace_router(ws: Any) -> str:
    """Render the deterministic router body (without wrapper tags).

    Empty when the workspace carries no router-relevant configuration.
    Body is hard-capped at ``MAX_ROUTER_LINES - 2`` lines.
    """
    if ws is None:
        return ""
    purpose = _ws_purpose(ws)
    skills = _ws_skills(ws)
    specialists = _ws_specialists(ws)
    topics = _ws_topics(ws)
    repos = _ws_repos(ws)
    if not (purpose or skills or specialists or topics or repos):
        return ""

    label = str(getattr(ws, "label", "") or "").strip()
    wid = str(getattr(ws, "id", "") or "").strip()
    lines = [f"Workspace: {label or wid}"]
    if purpose:
        lines.append(f"Purpose: {purpose}")
    if skills:
        lines.append("Skills:")
        for name, desc in skills:
            lines.append(f"- {name} — {desc}" if desc else f"- {name}")
    if specialists:
        lines.append("Specialists:")
        for pid, label_text, short in specialists:
            lines.append(f"- {label_text}: {short}" if short else f"- {label_text}")
    if topics:
        lines.append("Active topics:")
        for title, badge in topics:
            lines.append(f"- {title} [{badge}]")
    if repos:
        lines.append("Repos:")
        for slug, url in repos:
            lines.append(f"- {slug} ({url})" if url else f"- {slug}")

    budget = MAX_ROUTER_LINES - 2
    if len(lines) > budget:
        hidden = len(lines) - (budget - 1)
        lines = lines[: budget - 1] + [f"- ... (+{hidden} more)"]
    return "\n".join(lines)


def _resolve_workspace(workspace: Any) -> Any:
    if workspace is not None:
        return workspace
    try:
        from agents_workspace import Workspace

        return Workspace.from_env()
    except Exception:  # noqa: BLE001 - no resolvable workspace means no block
        return None


def router_prompt_block(workspace: Any = None) -> str:
    if not router_enabled():
        return ""
    ws = _resolve_workspace(workspace)
    if ws is None:
        return ""
    body = render_workspace_router(ws)
    if not body:
        return ""
    return f"<workspace_router>\n{body}\n</workspace_router>"


def router_cache_fingerprint(workspace: Any) -> str:
    if not router_enabled():
        return "disabled"
    from .surface import surface_hash

    digest = hashlib.sha256()
    digest.update(render_workspace_router(workspace).encode("utf-8"))
    digest.update(b"\0")
    try:
        digest.update(surface_hash(_read_ws_tree(workspace)).encode("ascii"))
    except Exception:  # noqa: BLE001 - unreadable surface hashes as empty
        digest.update(b"")
    return digest.hexdigest()


def router_payload(workspace: Any) -> dict[str, Any]:
    block = router_prompt_block(workspace)
    return {
        "workspace": str(getattr(workspace, "id", "") or ""),
        "enabled": router_enabled(),
        "hash": router_cache_fingerprint(workspace),
        "lines": len(block.splitlines()) if block else 0,
        "block": block,
    }
