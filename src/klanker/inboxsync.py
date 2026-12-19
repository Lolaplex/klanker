"""Persona inbox/handoff projection: files -> ``inbox:*`` datoms.

Lane contract (board #275):

- one task = one mutable multi-field JSON blob on ``inbox:task``; there are
  deliberately no ``inbox:status``/``inbox:owner``/... fine-grained attrs
  for concurrent writes to interleave;
- entity ids are stable across hosts and handoffs:
  ``inbox:<origin-persona>/<task-id>``.  The persona component is the
  persona recorded on the task's create event (falling back to the first
  inbox that projected the file), not the mutable current owner;
- inbox files remain the local write surface.  Synced datoms are never
  written back into ``personas/<p>/inbox``;
- an unchanged file must not reassert over a newer datom written by a peer
  (the no-write-back rule would otherwise create a stale-file overwrite
  loop).  The cursor therefore records content hashes, not just mtimes;
- deleting a file tombstones only entities this node's file projection
  previously projected.  Direct relay writes use the distinct
  ``inbox-write:`` actor shape, so a synced-only task modified locally is
  not mistaken for a deleted local file.  ``proj@<node>`` origins are the
  existing echo-suppression contract; this lane does not re-decide the
  separate open ``relay@`` tombstone-propagation question.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
from pathlib import Path
from typing import Any

from agents_store.hlc import MAX_DRIFT_MS
from agents_store.ingest import ingest

from .linkguard import scan_blocked
from .msgsync import (
    _fresh_ord,
    _load_cursors,
    _node_part,
    _save_cursors,
    actor,
    local_node_id,
    next_seq,
)
from .store_domains import INBOX_ATTRS, ensure_domains

log = logging.getLogger(__name__)

INBOX_TASK_ATTR = "inbox:task"
INBOX_DELETED_ATTR = "inbox:deleted"

# QA wave F5: ufile caps files at 1 MiB, artifact rows at 16 KiB — the
# inbox blob gets the same treatment. A task file beyond the cap is
# skipped loudly instead of becoming a permanent multi-MB op-log entry
# replicated to every peer.
MAX_TASK_BYTES = 256 * 1024

_FILE_ACTOR = "inbox-file"
_WRITE_ACTOR = "inbox-write"  # relay-side direct writes; documented wire shape
_LEGACY_WRITE_ENV = "KLANKER_INBOX_LEGACY_WRITE"


def legacy_file_writes_enabled(override: bool | None = None) -> bool:
    """Whether legacy inbox files may still mutate ``inbox:task`` datoms.

    ``a2a_msg:*`` is the canonical inter-persona write lane. The file lane is
    therefore read-only by default; the explicit env/argument override exists
    only for one-release compatibility and for the lane's regression oracle.
    """
    if override is not None:
        return bool(override)
    return os.environ.get(_LEGACY_WRITE_ENV, "").strip().lower() in ("1", "true", "yes", "on")


def entity_for_task(task_id: str, origin_persona: str) -> str:
    """Stable sync entity for a task created in ``origin_persona``'s inbox."""
    return f"inbox:{origin_persona}/{task_id}"


def inbox_actor(node: str, entity: str, *, kind: str = _FILE_ACTOR) -> str:
    """Projection/write actor for one entity (``proj`` = syncable local origin)."""
    suffix = entity[len("inbox:"):] if entity.startswith("inbox:") else entity
    return actor("proj", node, f"{kind}:{suffix}")


def _valid_part(raw) -> str:
    try:
        from agents_workspace.workspace import _valid_id

        return _valid_id(str(raw or ""))
    except (TypeError, ValueError):
        return ""


def _create_owner(task: dict[str, Any], fallback: str) -> str:
    """Origin persona recorded by the create event, else the scanning inbox."""
    events = task.get("events")
    if isinstance(events, list):
        for event in events:
            if not isinstance(event, dict) or event.get("event") != "create":
                continue
            owner = _valid_part(event.get("owner"))
            if owner:
                return owner
    return fallback


def canonical_task(task: dict[str, Any], task_id: str, owner: str) -> dict[str, Any]:
    """Task blob with the two path-derived identity fields bound in.

    The file location is authoritative for current ownership on disk; the
    filename is authoritative for the task id.  No file is rewritten — the
    binding exists only in the projected/synced blob.
    """
    blob = dict(task)
    blob["id"] = task_id
    blob["owner"] = owner
    return blob


def canonical_json(task: dict[str, Any]) -> str:
    return json.dumps(task, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"))


def _cursor_state(value) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {"mtime": 0, "hash": "", "deleted": False, "path": ""}
    try:
        mtime = int(value.get("mtime") or 0)
    except (TypeError, ValueError):
        mtime = 0
    return {
        "mtime": mtime,
        "hash": str(value.get("hash") or ""),
        "deleted": bool(value.get("deleted")),
        "path": str(value.get("path") or ""),
    }


def _read_task(path: Path) -> dict[str, Any] | None:
    try:
        size = path.stat().st_size
    except OSError:
        return None
    if size > MAX_TASK_BYTES:
        # Same lane shape as malformed JSON: the file exists (so it never
        # looks deleted to the tombstone pass) but its content does not
        # enter the op log — an oversized task would otherwise become a
        # permanent multi-MB datom replicated to every peer (QA wave F5).
        log.error(
            "skipping oversized inbox task file (%d bytes > cap %d): %s",
            size, MAX_TASK_BYTES, path)
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _scan_inbox_files(ws_dir: Path):
    root = ws_dir / "personas"
    if not root.is_dir():
        return
    for path in sorted(root.glob("*/inbox/*.json")):
        # Junctions/reparse points are not symlinks — is_symlink() is blind
        # to them while globbing descends into them. scan_blocked covers
        # both the leaf and every ancestor down from the personas root
        # (QA wave F1).
        if scan_blocked(path, root) or not path.is_file():
            continue
        owner = _valid_part(path.parent.parent.name)
        task_id = _valid_part(path.stem)
        if owner and task_id:
            yield path, owner, task_id


def _task_entity_index(conn) -> dict[str, set[str]]:
    """task-id -> existing inbox entities, used only as a legacy-move hint."""
    index: dict[str, set[str]] = {}
    for e, v in conn.execute(
            "SELECT e, v FROM v_current WHERE a = ?", (INBOX_TASK_ATTR,)):
        try:
            blob = json.loads(v)
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(blob, dict):
            continue
        task_id = _valid_part(blob.get("id"))
        if task_id:
            index.setdefault(task_id, set()).add(str(e))
    return index


def _resolve_entity(conn_index: dict[str, set[str]], task: dict[str, Any],
                    task_id: str, owner: str) -> str:
    origin = _create_owner(task, owner)
    preferred = entity_for_task(task_id, origin)
    matches = conn_index.get(task_id) or set()
    if preferred in matches or not matches:
        return preferred
    # Hand-written legacy tasks can lack the create event.  If exactly one
    # synced entity already carries this task id, keep it stable across the
    # move instead of minting a fresh entity in the destination inbox.
    if len(matches) == 1:
        return next(iter(matches))
    return preferred


def _current_attrs(conn, entity: str) -> dict[str, str]:
    return {
        a: v
        for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a IN"
            " ('inbox:task', 'inbox:deleted')",
            (entity,))
    }


def _file_ord(conn, entity: str, ms: int, node: str) -> str:
    """HLC key at the file's own write time, unique for this entity/node.

    Millisecond ties are common on fast atomic replace sequences.  The HLC
    counter breaks same-node ties without inflating the timestamp, while the
    node suffix remains the cross-host tie-breaker.
    """
    node_part = _node_part(node)
    ms = max(0, int(ms))
    if not ms:
        ms = int(time.time() * 1000)
    prefix = f"{ms:013d}."
    best = -1
    for (ord_key,) in conn.execute(
            "SELECT ord FROM datom WHERE e = ? AND a = ?"
            " AND substr(ord, 1, 14) = ?",
            (entity, INBOX_TASK_ATTR, prefix)):
        parts = str(ord_key).split(".")
        if len(parts) == 3 and parts[1].isdigit() and parts[2] == node_part:
            best = max(best, int(parts[1]))
    counter = best + 1
    if counter > 99999:  # pathological same-ms rewrite loop; bump the epoch
        ms += 1
        counter = 0
    return f"{ms:013d}.{counter:05d}.{node_part}"


def _ingest_projection(conn, entity: str, node: str, ord_key: str,
                       datoms) -> int:
    if not datoms:
        return 0
    origin = inbox_actor(node, entity, kind=_FILE_ACTOR)
    res = ingest(conn, origin, next_seq(conn, origin), ord_key, datoms)
    if res.refused:
        raise RuntimeError(
            f"inbox projection refused for {entity}: {res.refused} datoms")
    return int(res.applied)


def _local_file_projection_ids(conn, node: str) -> set[str]:
    """Entities this node has projected from files (never direct writes)."""
    prefix = inbox_actor(node, "inbox:", kind=_FILE_ACTOR)
    ids: set[str] = set()
    for (origin,) in conn.execute(
            "SELECT DISTINCT origin_actor FROM tx"
            " WHERE origin_actor >= ? AND origin_actor < ?",
            (prefix, prefix + chr(0x10FFFF))):
        if not isinstance(origin, str) or not origin.startswith(prefix):
            continue
        suffix = origin[len(prefix):]
        if suffix:
            ids.add(f"inbox:{suffix}")
    return ids


def project_inbox(conn, ws_dir: Path, node: str = "", *, legacy_write: bool | None = None) -> dict:
    """Incrementally project ``personas/*/inbox/*.json`` into store.db.

    Re-running is idempotent.  A file whose content hash is unchanged from
    the cursor never overwrites divergent current datom state: that divergence
    is either a peer's newer write or a tombstone, and the no-write-back lane
    rule means the stale file is overlay state, not truth to reassert.

    Legacy file writes are read-only by default now that ``a2a_msg:*`` is the
    canonical write lane. Pass ``legacy_write=True`` (or set
    ``KLANKER_INBOX_LEGACY_WRITE=1``) only for the compatibility lane.
    """
    ensure_domains(conn)
    node = node or local_node_id()
    ws_dir = Path(ws_dir)
    stats = {
        "projected": 0,
        "deleted": 0,
        "dupes": 0,
        "skipped": 0,
        "files": 0,
        "suppressed": 0,
        "readonly": 0,
    }
    if not legacy_file_writes_enabled(legacy_write):
        for _path, _owner, _task_id in _scan_inbox_files(ws_dir):
            stats["files"] += 1
            stats["readonly"] += 1
        return stats
    cursors = _load_cursors(ws_dir)
    old_states = cursors.get("inbox")
    states = dict(old_states) if isinstance(old_states, dict) else {}
    changed = False
    seen: set[str] = set()
    index = _task_entity_index(conn)
    now_ms = int(time.time() * 1000)

    for path, owner, task_id in _scan_inbox_files(ws_dir):
        stats["files"] += 1
        # Existence and deletability are different questions. Even when the
        # JSON read is malformed or races an atomic replace, a file with this
        # task id is still a local file — it must not look "missing" to the
        # tombstone pass. The store index supplies the stable entity for
        # already-projected handoffs; the path shape is the first-scan guess.
        seen.add(entity_for_task(task_id, owner))
        seen.update(index.get(task_id) or set())
        try:
            before = path.stat()
        except OSError:
            stats["skipped"] += 1
            continue
        task = _read_task(path)
        if task is None:
            # Malformed JSON is a local authoring error, not a delete event.
            stats["skipped"] += 1
            continue
        try:
            after = path.stat()
        except OSError:
            stats["skipped"] += 1
            continue
        if before.st_mtime_ns != after.st_mtime_ns \
                or before.st_size != after.st_size:
            # Atomic replace raced the read. Do not bind old content to the
            # newer file's mtime; the next tick projects a consistent snapshot.
            stats["skipped"] += 1
            continue
        ms = int(after.st_mtime * 1000)
        if ms > now_ms + MAX_DRIFT_MS:
            log.warning("inbox task %s mtime is beyond sync clock drift", path)
            stats["skipped"] += 1
            continue
        entity = _resolve_entity(index, task, task_id, owner)
        seen.add(entity)
        rel = path.relative_to(ws_dir).as_posix() if path.is_relative_to(ws_dir) else str(path)
        blob = canonical_task(task, task_id, owner)
        encoded = canonical_json(blob)
        digest = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
        state = _cursor_state(states.get(entity))
        current = _current_attrs(conn, entity)

        if not state["deleted"] and state["hash"] == digest:
            # Unchanged local input.  If the store agrees this is a dupe;
            # if it diverges, a peer write/tombstone is newer overlay truth
            # and the stale file must not be reasserted (no write-back).
            states[entity] = {
                "mtime": ms, "hash": digest, "deleted": False, "path": rel,
            }
            changed = True
            if current.get(INBOX_TASK_ATTR) == encoded \
                    and current.get(INBOX_DELETED_ATTR) != "true":
                stats["dupes"] += 1
            else:
                stats["suppressed"] += 1
            continue

        datoms: list[tuple[str, str, str, bool]] = []
        if current.get(INBOX_TASK_ATTR) != encoded:
            datoms.append((entity, INBOX_TASK_ATTR, encoded, True))
        if current.get(INBOX_DELETED_ATTR) == "true":
            datoms.append((entity, INBOX_DELETED_ATTR, "true", False))

        if not datoms:
            states[entity] = {
                "mtime": ms, "hash": digest, "deleted": False, "path": rel,
            }
            changed = True
            stats["dupes"] += 1
            continue

        ord_key = _file_ord(conn, entity, ms, node)
        if state["deleted"] or current.get(INBOX_DELETED_ATTR) == "true":
            # A file that exists again after this node observed/projected a
            # tombstone is a new local write even when a copy preserved an
            # old mtime.  Its resurrection must order after the tombstone;
            # unchanged non-deleted files still use their own write time and
            # the stale-file suppression above prevents overwrite loops.
            ord_key = _fresh_ord(conn, node)
        applied = _ingest_projection(conn, entity, node, ord_key, datoms)
        states[entity] = {
            "mtime": ms, "hash": digest, "deleted": False, "path": rel,
        }
        changed = True
        if applied:
            stats["projected"] += 1
        else:
            stats["dupes"] += 1
        # A first projection can make this entity visible to later legacy
        # move resolution within the same scan.
        index.setdefault(task_id, set()).add(entity)

    # Deletes: only entities this node's FILE projection knows. Direct
    # datom writes use inbox-write actors and never create delete authority
    # over a task whose file lives on another host.
    known = set(states) | _local_file_projection_ids(conn, node)
    for entity in sorted(known - seen):
        state = _cursor_state(states.get(entity))
        if state["deleted"]:
            continue
        current = _current_attrs(conn, entity)
        datoms: list[tuple[str, str, str, bool]] = []
        if current.get(INBOX_DELETED_ATTR) != "true":
            datoms.append((entity, INBOX_DELETED_ATTR, "true", True))
        states[entity] = {
            "mtime": state["mtime"], "hash": state["hash"],
            "deleted": True, "path": state["path"],
        }
        changed = True
        if not datoms:
            stats["dupes"] += 1
            continue
        applied = _ingest_projection(
            conn, entity, node, _fresh_ord(conn, node), datoms)
        if applied:
            stats["deleted"] += 1
        else:
            stats["dupes"] += 1

    if changed:
        cursors["inbox"] = states
        _save_cursors(ws_dir, cursors)
    return stats
