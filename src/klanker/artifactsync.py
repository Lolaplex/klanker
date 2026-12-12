"""Artifact index projection: ``artifacts/index.json`` -> ``artifact:*`` datoms.

Board #278 splits artifacts at the correct boundary: the small mutable
index is workspace metadata and rides the op log; payload bytes are
content-addressed blobs and move only when a peer downloads the artifact.
This projector never writes back to ``index.json`` and never reads or
copies payload bytes.
"""
from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

from agents_store.ingest import ingest

from .msgsync import _fresh_ord, actor, local_node_id, next_seq
from .store_domains import ensure_domains

log = logging.getLogger(__name__)

ARTIFACT_ID_RE = re.compile(r"^art_[0-9a-f]{16}$")
ARTIFACT_ROW_ATTR = "artifact:row"
ARTIFACT_ID_ATTR = "artifact:id"
ARTIFACT_ROW_MAX_BYTES = 16 * 1024

# The datom lane carries the artifact index contract, never arbitrary index
# keys.  In particular a corrupt/foreign index must not smuggle an embedded
# payload into the op log under a key such as ``data`` or ``body``.
ARTIFACT_META_KEYS = frozenset({
    "id", "rel_path", "name", "mime", "kind", "size", "sha256",
    "module", "tool", "session", "run", "created_at",
})


def canonical_row(
        artifact_id: str,
        row: dict[str, Any],
        ws_dir: Path | str | None = None) -> dict[str, Any] | None:
    """One portable JSON-stable metadata row, with the id bound into it.

    Current harness rows already use workspace-relative ``rel_path``.  Older
    indexes may carry an absolute host-local ``path``; replicate only its
    portable relative form, and only when it remains inside the artifact
    root.  Host absolute paths never enter the datom log.
    """
    if not ARTIFACT_ID_RE.fullmatch(str(artifact_id or "")):
        return None
    if not isinstance(row, dict):
        return None
    rel = str(row.get("rel_path") or "").strip()
    if not rel:
        raw_path = str(row.get("path") or "").strip()
        if raw_path:
            candidate = Path(raw_path)
            try:
                if candidate.is_absolute() and ws_dir is not None:
                    wsroot = Path(ws_dir).resolve()
                    resolved = candidate.resolve()
                    if resolved.is_relative_to(wsroot):
                        rel = resolved.relative_to(wsroot).as_posix()
                elif not candidate.is_absolute():
                    rel = raw_path.replace("\\", "/")
            except (OSError, ValueError):
                rel = ""
    if not rel:
        return None
    if ws_dir is not None:
        try:
            wsroot = Path(ws_dir).resolve()
            artifact_root = (wsroot / "artifacts").resolve()
            resolved = (wsroot / rel).resolve()
            if not resolved.is_relative_to(artifact_root):
                return None
            rel = resolved.relative_to(wsroot).as_posix()
        except (OSError, ValueError):
            return None
    out = {str(k): v for k, v in row.items() if str(k) in ARTIFACT_META_KEYS}
    out.pop("rel_path", None)
    out["id"] = artifact_id
    out["rel_path"] = rel
    return out


def canonical_json(row: dict[str, Any]) -> str:
    return json.dumps(row, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"))


def _read_index(ws_dir: Path) -> dict[str, Any]:
    try:
        data = json.loads(
            (Path(ws_dir) / "artifacts" / "index.json").read_text(
                encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    rows = data.get("artifacts") if isinstance(data, dict) else None
    return rows if isinstance(rows, dict) else {}


def _current_attrs(conn, entity: str) -> dict[str, str]:
    return {
        str(a): str(v)
        for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a IN (?, ?)",
            (entity, ARTIFACT_ID_ATTR, ARTIFACT_ROW_ATTR))
    }


def _ingest_projection(conn, entity: str, node: str, datoms) -> int:
    if not datoms:
        return 0
    origin = actor("proj", node, f"artifact:{entity[len('artifact:'):]}")
    res = ingest(conn, origin, next_seq(conn, origin),
                 _fresh_ord(conn, node), datoms)
    if res.refused:
        raise RuntimeError(
            f"artifact projection refused for {entity}: {res.refused} datoms")
    return int(res.applied)


def project_artifacts(conn, ws_dir: Path | str, node: str = "") -> dict[str, int]:
    """Project the local artifact index into the syncable store.

    Re-running is idempotent.  A peer that only received the datom index has
    no local ``index.json``, so it emits nothing — there is no write-back
    path and no background byte transfer.
    """
    ensure_domains(conn)
    node = node or local_node_id()
    ws_dir = Path(ws_dir)
    stats = {"rows": 0, "projected": 0, "dupes": 0, "skipped": 0}
    for artifact_id, raw_row in sorted(_read_index(ws_dir).items()):
        row = canonical_row(str(artifact_id), raw_row, ws_dir)
        if row is None:
            stats["skipped"] += 1
            continue
        stats["rows"] += 1
        encoded = canonical_json(row)
        if len(encoded.encode("utf-8")) > ARTIFACT_ROW_MAX_BYTES:
            log.warning(
                "artifact %s index row exceeds %d bytes; not projecting",
                artifact_id, ARTIFACT_ROW_MAX_BYTES)
            stats["skipped"] += 1
            continue
        entity = f"artifact:{artifact_id}"
        current = _current_attrs(conn, entity)
        datoms: list[tuple[str, str, str, bool]] = []
        if current.get(ARTIFACT_ID_ATTR) != artifact_id:
            datoms.append((entity, ARTIFACT_ID_ATTR, artifact_id, True))
        if current.get(ARTIFACT_ROW_ATTR) != encoded:
            datoms.append((entity, ARTIFACT_ROW_ATTR, encoded, True))
        if not datoms:
            stats["dupes"] += 1
            continue
        applied = _ingest_projection(conn, entity, node, datoms)
        if applied:
            stats["projected"] += 1
        else:
            stats["dupes"] += 1
    return stats
