"""Generalized file-collection projection: files -> ``ufile:*`` datoms.

Lane contract (board #277):

* one entity is one domain-relative file, ``ufile:<domain>/<posix-path>``;
* source directories remain the only file-edit write surface. Synced datoms
  are never written back into source files. The one narrow control-write
  exception is owner-bound one-shot schedule consumption, which mints a
  hash-pinned tombstone under a distinct ``ufile-exec`` actor after executing
  exactly that replicated version;
* live writes carry the complete content+meta facet set in one transaction
  (including ``ufile:deleted=false``), so concurrent versions resolve as one
  whole file version instead of interleaving attrs;
* file mtimes supply the write-side HLC epoch. Deletes and resurrections use
  fresh HLC keys; unchanged files are hash-suppressed and never reassert over
  newer peer state;
* deleting a source file tombstones only entities this host's file
  projection previously projected, and not entities currently owned by a
  newer peer write (``ufile:host``);
* the read overlay is generated under ``<domain>/projection``. It is
  byte-exact, read-only, and overwritten back to store truth when hand-edited
  — generated copies are rejected as write surfaces, never forked silently.

Domain set is deliberately narrow. Workspace planes sync ``rules/``,
``skills/``, ``plugins/``, ``calendars/``, and direct ``schedules/*.json`` manifests. User
planes sync ``rules/``, ``skills/``, ``plugins/``, ``calendars/``, ``persona-templates/``, and
direct ``schedules/*.json`` personal-routine manifests. A plugin that brings a
program runs only from a copy a person agreed to on that very computer
(``kernel/plugin_server.py``), and that agreement never travels. ``modules/`` is excluded:
those manifests carry executable Cordis verbs/commands, MCP/A2A wiring, and
trust-sensitive instructions, so replicating them as inert documents would be
a remote command/configuration channel rather than file sync. Schedule
runtime state (``tick-state.json``), locks, and ``routine-runs/`` evidence
stay host-local by the same rule.

Scrub interaction: tombstone scrubs gate stale file projections whose mtime
ord is at/below the scrub cutoff. A later real edit is a new post-cutoff
write. The memory user-split epoch deliberately does not suppress these
lanes; rules/skills/persona-templates were never part of the memory scrub
set. If user-split moves files out of a workspace, migration hard-scrubs the
legacy workspace copies after a host-local backup and drops their local scan
cursors; the user lane independently projects the moved files in the user
store. The planes never share transport.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import sqlite3
import time
from pathlib import Path, PurePosixPath
from typing import Any, Iterable, NamedTuple

from .linkguard import (
    is_link_or_reparse as _is_link_or_reparse,
    unlink_link_or_reparse as _unlink_link_or_reparse,
)
from agents_store.hlc import MAX_DRIFT_MS
from agents_store.ingest import ingest
from agents_sync.domains import (
    FORBIDDEN_EXTENSIONS,
    FORBIDDEN_NAMES,
    FORBIDDEN_PARTS,
)
from agents_workspace.fileoverlay import (
    PROJECTION_DIRNAME,
    PROJECTION_MANIFEST,
    PROJECTION_VERSION,
    is_projection_part,
    projection_root,
    read_projection_manifest,
    valid_overlay_rel,
)

from .msgsync import (
    _fresh_ord,
    _load_cursors,
    _node_part,
    _save_cursors,
    actor,
    local_node_id,
    next_seq,
)
from .migrate import current_rows
from .store_domains import ensure_domains

log = logging.getLogger(__name__)

UFILE_DOMAIN = "ufile:domain"
UFILE_PATH = "ufile:path"
UFILE_HOST = "ufile:host"
UFILE_CONTENT = "ufile:content"
UFILE_ENCODING = "ufile:encoding"
UFILE_SHA256 = "ufile:sha256"
UFILE_SIZE = "ufile:size"
UFILE_MTIME_MS = "ufile:mtime_ms"
UFILE_DELETED = "ufile:deleted"

_FILE_ACTOR = "ufile-file"
_EXEC_ACTOR = "ufile-exec"
_MAX_BYTES_DEFAULT = 1024 * 1024


class UfileDomain(NamedTuple):
    """Scan shape for one synchronized file collection."""

    name: str
    direct_only: bool = False
    suffixes: tuple[str, ...] = ()
    exclude_names: frozenset[str] = frozenset()
    max_depth: int | None = None


_PLUGINS = UfileDomain("plugins", exclude_names=frozenset({"state.json"}))
# One event per file. An empty one stands for a deleted event (agents_calendar.own).
_CALENDARS = UfileDomain("calendars", suffixes=(".ics",), max_depth=1)

WORKSPACE_FILE_DOMAINS = (
    UfileDomain("rules"),
    UfileDomain("skills"),
    _PLUGINS,
    _CALENDARS,
    UfileDomain("topics", suffixes=(".md",), max_depth=3),
    UfileDomain(
        "schedules",
        direct_only=True,
        suffixes=(".json",),
        exclude_names=frozenset({"tick-state.json"}),
    ),
)

USER_FILE_DOMAINS = (
    UfileDomain("rules"),
    UfileDomain("skills"),
    _PLUGINS,
    _CALENDARS,
    UfileDomain("persona-templates"),
    UfileDomain(
        "specialists",
        direct_only=True,
        suffixes=(".json",),
    ),
    UfileDomain(
        "schedules",
        direct_only=True,
        suffixes=(".json",),
        exclude_names=frozenset({"tick-state.json"}),
    ),
)


def ufile_entity(domain: str, rel: str) -> str:
    """Stable entity id for one domain-relative posix path."""

    return f"ufile:{domain}/{rel}"


def ufile_actor(node: str, entity: str, *, kind: str = _FILE_ACTOR) -> str:
    suffix = entity[len("ufile:"):] if entity.startswith("ufile:") else entity
    return actor("proj", node, f"{kind}:{suffix}")


def _max_bytes() -> int:
    raw = os.environ.get("KLANKER_UFILE_MAX_BYTES", "").strip()
    if raw:
        try:
            return max(1024, int(raw))
        except ValueError:
            pass
    return _MAX_BYTES_DEFAULT


def _sync_safe_rel(rel: str) -> bool:
    """Domain-relative path safety, mirroring agents-sync's deny rules."""

    if not valid_overlay_rel(rel):
        return False
    posix = PurePosixPath(rel)
    for part in posix.parts:
        lowered = part.lower()
        if lowered in FORBIDDEN_PARTS or lowered.startswith("."):
            return False
        if part.endswith((".", " ")):
            return False
    if posix.name.lower() in FORBIDDEN_NAMES:
        return False
    if posix.suffix.lower() in FORBIDDEN_EXTENSIONS:
        return False
    return True


def _spec_accepts(spec: UfileDomain, rel: str) -> bool:
    if not _sync_safe_rel(rel):
        return False
    posix = PurePosixPath(rel)
    if spec.direct_only and len(posix.parts) != 1:
        return False
    if spec.max_depth is not None and (len(posix.parts) - 1) > spec.max_depth:
        return False
    if spec.suffixes and posix.suffix.lower() not in spec.suffixes:
        return False
    if posix.name.lower() in spec.exclude_names:
        return False
    return True


def _scan_domain_files(root: Path, spec: UfileDomain) -> Iterable[Path]:
    """Candidate source files; the reserved generated overlay is not input."""

    root = Path(root)
    if not root.is_dir():
        return
    if _is_link_or_reparse(root):
        # A junctioned/reparse scan root means the content does not live in
        # the workspace tree at all — scanning it would project arbitrary
        # host files into replicated datoms (QA wave F1). Skip loudly.
        log.warning("skipping ufile scan of linked root: %s", root)
        return
    if spec.direct_only:
        try:
            children = sorted(root.iterdir())
        except OSError:
            return
        for path in children:
            if _is_link_or_reparse(path) or not path.is_file():
                continue
            rel = path.name
            if _spec_accepts(spec, rel):
                yield path
        return

    for dirpath, dirnames, filenames in os.walk(root):
        base = Path(dirpath)
        try:
            rel_dir = base.relative_to(root).as_posix()
        except ValueError:
            continue
        if rel_dir == ".":
            rel_dir = ""
        depth = 0 if not rel_dir else len(PurePosixPath(rel_dir).parts)
        if spec.max_depth is not None and depth >= spec.max_depth:
            dirnames[:] = []
        kept = []
        for name in dirnames:
            child = base / name
            lowered = name.lower()
            if _is_link_or_reparse(child):
                continue
            if not rel_dir and is_projection_part(name):
                continue
            if lowered in FORBIDDEN_PARTS or lowered.startswith("."):
                continue
            kept.append(name)
        dirnames[:] = kept
        for filename in sorted(filenames):
            path = base / filename
            if _is_link_or_reparse(path) or not path.is_file():
                continue
            try:
                rel = path.relative_to(root).as_posix()
            except ValueError:
                continue
            if _spec_accepts(spec, rel):
                yield path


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


def _current_attrs(conn, entity: str) -> dict[str, str]:
    return {
        str(a): str(v)
        for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'ufile:%'",
            (entity,),
        )
    }


def _file_ord(conn, entity: str, ms: int, node: str) -> str:
    """HLC key at the file write time, unique for this entity/node."""

    node_part = _node_part(node)
    ms = max(0, int(ms))
    if not ms:
        ms = int(time.time() * 1000)
    prefix = f"{ms:013d}."
    best = -1
    for (ord_key,) in conn.execute(
            "SELECT ord FROM datom WHERE e = ? AND a = ?"
            " AND substr(ord, 1, 14) = ?",
            (entity, UFILE_CONTENT, prefix)):
        parts = str(ord_key).split(".")
        if len(parts) == 3 and parts[1].isdigit() and parts[2] == node_part:
            best = max(best, int(parts[1]))
    counter = best + 1
    if counter > 99999:
        ms += 1
        counter = 0
    return f"{ms:013d}.{counter:05d}.{node_part}"


def _ingest_projection(conn, entity: str, node: str, ord_key: str,
                       datoms, *, kind: str = _FILE_ACTOR) -> int:
    if not datoms:
        return 0
    origin = ufile_actor(node, entity, kind=kind)
    res = ingest(conn, origin, next_seq(conn, origin), ord_key, datoms)
    if res.refused:
        raise RuntimeError(
            f"ufile projection refused for {entity}: {res.refused} datoms")
    return int(res.applied)


def _local_file_projection_ids(conn, node: str) -> set[str]:
    """Entities this node has projected from files (never overlay writes).

    Hard scrubs physically remove the datoms but deliberately keep the
    append-only tx ledger. Those historical actors must not resurrect as an
    ordinary post-scrub delete op: include an entity here only when this node
    has a projection tx after its scrub cutoff.
    """

    prefix = ufile_actor(node, "ufile:", kind=_FILE_ACTOR)
    try:
        scrubbed = {
            str(e): str(hlc or "")
            for e, hlc in conn.execute(
                "SELECT e, hlc FROM scrubbed WHERE e LIKE 'ufile:%'")
        }
    except sqlite3.Error:
        scrubbed = {}
    ids: set[str] = set()
    for origin, max_hlc in conn.execute(
            "SELECT origin_actor, MAX(COALESCE(hlc, '')) FROM tx"
            " WHERE origin_actor >= ? AND origin_actor < ?"
            " GROUP BY origin_actor",
            (prefix, prefix + chr(0x10FFFF))):
        if not isinstance(origin, str) or not origin.startswith(prefix):
            continue
        suffix = origin[len(prefix):]
        if not suffix:
            continue
        entity = f"ufile:{suffix}"
        cutoff = scrubbed.get(entity, "")
        if cutoff and str(max_hlc or "") <= cutoff:
            continue
        ids.add(entity)
    return ids


def _read_file_consistent(path: Path, max_bytes: int):
    """(bytes, stat-after) or None when racing/oversized/unreadable."""

    try:
        before = path.stat()
    except OSError:
        return None
    if before.st_size > max_bytes:
        return "oversized"
    try:
        data = path.read_bytes()
    except OSError:
        return None
    try:
        after = path.stat()
    except OSError:
        return None
    if before.st_mtime_ns != after.st_mtime_ns or before.st_size != after.st_size:
        return None
    return data, after


def _encode_content(data: bytes) -> tuple[str, str]:
    try:
        return data.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        return base64.b64encode(data).decode("ascii"), "base64"


def _live_datoms(entity: str, domain: str, rel: str, node: str,
                 encoded: str, encoding: str, digest: str, size: int,
                 ms: int, current: dict[str, str]) -> list[tuple[str, str, str, bool]]:
    datoms: list[tuple[str, str, str, bool]] = []
    if current.get(UFILE_DELETED) == "true":
        datoms.append((entity, UFILE_DELETED, "true", False))
    datoms.extend([
        (entity, UFILE_DOMAIN, domain, True),
        (entity, UFILE_PATH, rel, True),
        (entity, UFILE_HOST, node, True),
        (entity, UFILE_CONTENT, encoded, True),
        (entity, UFILE_ENCODING, encoding, True),
        (entity, UFILE_SHA256, digest, True),
        (entity, UFILE_SIZE, str(size), True),
        (entity, UFILE_MTIME_MS, str(ms), True),
        (entity, UFILE_DELETED, "false", True),
    ])
    return datoms


def _delete_datoms(entity: str, current: dict[str, str]) -> list[tuple[str, str, str, bool]]:
    datoms: list[tuple[str, str, str, bool]] = []
    # Retract the live content/meta facets at the tombstone ord so the
    # current view carries no stale content beside the tombstone. History
    # remains append-only; hard redaction remains scrub's job.
    for attr, value in sorted(current.items()):
        if not attr.startswith("ufile:"):
            continue
        if attr == UFILE_DELETED and value == "true":
            continue
        datoms.append((entity, attr, value, False))
    datoms.append((entity, UFILE_DELETED, "true", True))
    return datoms


def consume_replicated_schedule(conn, rel: str, *, node: str = "",
                                expected_sha256: str) -> bool:
    """Tombstone exactly the replicated schedule version an owner executed.

    One-shot consumption is a data write, not host-local runtime state.  A
    failover execution owner may have no canonical source file to delete, so
    the execution path uses this narrow control write after proving ownership
    outside this module.  The expected hash pins consumption to the exact
    bytes that were read: if a newer peer edit is already current locally,
    this returns ``False`` instead of deleting a version the executor never
    ran.  The actor kind is distinct from file projection so it never counts
    as source-file ownership for later scanner deletes.
    """

    return _tombstone(conn, "schedules", rel, node=node, expected_sha256=expected_sha256)


def _tombstone(conn, domain: str, rel: str, *, node: str = "", expected_sha256: str) -> bool:
    spec = next(spec for spec in WORKSPACE_FILE_DOMAINS if spec.name == domain)
    if not _spec_accepts(spec, rel):
        raise ValueError(f"not a replicable {domain} path: {rel!r}")
    entity = ufile_entity(domain, rel)
    node = node or local_node_id()
    ensure_domains(conn)
    own_tx = not conn.in_transaction
    if own_tx:
        # The hash check and control write must be one SQLite write-side
        # critical section. Otherwise a newer peer edit can commit between
        # the check and tombstone, making consumption delete a version the
        # executor never ran despite the hash pin.
        conn.execute("BEGIN IMMEDIATE")
    try:
        current = _current_attrs(conn, entity)
        consumed = False
        if current and current.get(UFILE_DELETED) != "true" \
                and str(current.get(UFILE_SHA256) or "") == str(expected_sha256 or ""):
            consumed = bool(_ingest_projection(
                conn, entity, node, _fresh_ord(conn, node),
                _delete_datoms(entity, current), kind=_EXEC_ACTOR))
        if own_tx:
            conn.execute("COMMIT")
        return consumed
    except BaseException:
        if own_tx:
            conn.execute("ROLLBACK")
        raise


def delete_replicated_schedule(conn, rel: str) -> bool:
    """The owner deletes a schedule here that may live on another computer."""
    return delete_replicated_file(conn, "schedules", rel)


def delete_replicated_file(conn, domain: str, rel: str) -> bool:
    """Delete a file that may have been written on another computer."""
    ensure_domains(conn)
    digest = str(_current_attrs(conn, ufile_entity(domain, rel)).get(UFILE_SHA256) or "")
    return bool(digest) and _tombstone(conn, domain, rel, expected_sha256=digest)


def project_ufiles(conn, plane_dir: Path, node: str = "",
                   domains: Iterable[UfileDomain] = WORKSPACE_FILE_DOMAINS) -> dict:
    """Incrementally project configured source-file collections into store.db."""

    ensure_domains(conn)
    node = node or local_node_id()
    plane_dir = Path(plane_dir)
    domain_specs = tuple(domains)
    stats = {
        "projected": 0,
        "deleted": 0,
        "dupes": 0,
        "skipped": 0,
        "files": 0,
        "suppressed": 0,
        "oversized": 0,
    }
    cursors = _load_cursors(plane_dir)
    old_states = cursors.get("ufile")
    states = dict(old_states) if isinstance(old_states, dict) else {}
    changed = False
    seen: set[str] = set()
    configured = {spec.name for spec in domain_specs}
    now_ms = int(time.time() * 1000)
    max_bytes = _max_bytes()

    for spec in domain_specs:
        root = plane_dir / spec.name
        for path in _scan_domain_files(root, spec):
            stats["files"] += 1
            try:
                rel = path.relative_to(root).as_posix()
            except ValueError:
                stats["skipped"] += 1
                continue
            entity = ufile_entity(spec.name, rel)
            seen.add(entity)
            read = _read_file_consistent(path, max_bytes)
            if read == "oversized":
                log.warning("ufile source over %d bytes, skipped: %s",
                            max_bytes, path)
                stats["oversized"] += 1
                continue
            if read is None:
                stats["skipped"] += 1
                continue
            data, st = read
            ms = int(st.st_mtime_ns // 1_000_000)
            if ms > now_ms + MAX_DRIFT_MS:
                log.warning("ufile source %s mtime is beyond sync clock drift", path)
                stats["skipped"] += 1
                continue
            digest = hashlib.sha256(data).hexdigest()
            encoded, encoding = _encode_content(data)
            state = _cursor_state(states.get(entity))
            current = _current_attrs(conn, entity)

            if not state["deleted"] and state["hash"] == digest \
                    and ms <= state["mtime"]:
                # Unchanged local input. Divergent current state is a newer
                # peer write/tombstone and must not be overwritten merely
                # because the file-shaped consumer cannot write it back.
                # Hash equality alone is not enough: a deliberate revert to
                # earlier bytes is still a new write when its mtime advanced.
                new_state = {
                    "mtime": ms, "hash": digest, "deleted": False, "path": rel,
                }
                if states.get(entity) != new_state:
                    states[entity] = new_state
                    changed = True
                if current.get(UFILE_SHA256) == digest \
                        and current.get(UFILE_DELETED) == "false":
                    stats["dupes"] += 1
                else:
                    stats["suppressed"] += 1
                continue

            if current.get(UFILE_SHA256) == digest \
                    and current.get(UFILE_DELETED) == "false":
                # Cursor loss/restart: the store already carries exactly this
                # file version (possibly from another host). Record the hash
                # so future stale-file suppression works without a noise op.
                new_state = {
                    "mtime": ms, "hash": digest, "deleted": False, "path": rel,
                }
                if states.get(entity) != new_state:
                    states[entity] = new_state
                    changed = True
                stats["dupes"] += 1
                continue

            ord_key = _file_ord(conn, entity, ms, node)
            if state["deleted"] or current.get(UFILE_DELETED) == "true":
                ord_key = _fresh_ord(conn, node)
            datoms = _live_datoms(
                entity, spec.name, rel, node, encoded, encoding, digest,
                len(data), ms, current)
            applied = _ingest_projection(conn, entity, node, ord_key, datoms)
            states[entity] = {
                "mtime": ms, "hash": digest, "deleted": False, "path": rel,
            }
            changed = True
            if applied:
                stats["projected"] += 1
            else:
                stats["dupes"] += 1

    # Deletes: only entities this node's file projection knows, and only when
    # the current version is still owned by this node. A peer that won the
    # same path with a newer write owns its lifecycle.
    known = {
        entity
        for entity in (set(states) | _local_file_projection_ids(conn, node))
        if _entity_domain(entity) in configured
    }
    for entity in sorted(known - seen):
        state = _cursor_state(states.get(entity))
        if state["deleted"]:
            continue
        current = _current_attrs(conn, entity)
        owner = str(current.get(UFILE_HOST) or "")
        if owner and owner != node:
            continue
        states[entity] = {
            "mtime": state["mtime"], "hash": state["hash"],
            "deleted": True, "path": state["path"],
        }
        changed = True
        if current.get(UFILE_DELETED) == "true":
            stats["dupes"] += 1
            continue
        applied = _ingest_projection(
            conn, entity, node, _fresh_ord(conn, node),
            _delete_datoms(entity, current))
        if applied:
            stats["deleted"] += 1
        else:
            stats["dupes"] += 1

    if changed:
        cursors["ufile"] = states
        _save_cursors(plane_dir, cursors)
    return stats


def _entity_domain(entity: str) -> str:
    if not entity.startswith("ufile:"):
        return ""
    return entity[len("ufile:"):].split("/", 1)[0]


def _parse_entity(entity: str, specs: dict[str, UfileDomain]) -> tuple[str, str] | None:
    """Entity -> ``(domain, rel)`` only when it satisfies that domain's shape.

    The store attr registry cannot express per-entity filename policy, so
    rendering is the fail-closed boundary for foreign or hand-written datoms
    too: ``schedules/tick-state.json``, nested schedule state, and other
    non-manifest shapes must not materialize merely because they carry
    syntactically valid ``ufile:*`` attrs.
    """
    if not entity.startswith("ufile:"):
        return None
    rest = entity[len("ufile:"):]
    domain, sep, rel = rest.partition("/")
    spec = specs.get(domain) if sep else None
    if spec is None or not _spec_accepts(spec, rel):
        return None
    return domain, rel


def project_workspace_ufiles(conn, ws_dir: Path, node: str = "") -> dict:
    return project_ufiles(conn, ws_dir, node=node, domains=WORKSPACE_FILE_DOMAINS)


def project_user_ufiles(conn, user_dir: Path, node: str = "") -> dict:
    return project_ufiles(conn, user_dir, node=node, domains=USER_FILE_DOMAINS)


# --- generated read overlay -------------------------------------------------


def _ord_ms(ord_key: str) -> int:
    head = str(ord_key or "").split(".", 1)[0]
    if head.isdigit():
        try:
            return int(head)
        except ValueError:
            return 0
    return 0


def _decode_content(attrs: dict[str, str]) -> bytes | None:
    encoded = attrs.get(UFILE_CONTENT)
    encoding = attrs.get(UFILE_ENCODING)
    if encoded is None or encoding not in ("utf-8", "base64"):
        return None
    try:
        if encoding == "utf-8":
            data = encoded.encode("utf-8")
        else:
            data = base64.b64decode(encoded.encode("ascii"), validate=True)
    except (UnicodeEncodeError, ValueError, base64.binascii.Error):
        return None
    digest = hashlib.sha256(data).hexdigest()
    return data if digest == attrs.get(UFILE_SHA256) else None


def _render_states(conn, domains: Iterable[UfileDomain]) -> dict[str, dict[str, dict[str, Any]]]:
    """Current valid ufile states, grouped ``domain -> rel -> record``."""

    specs = {spec.name: spec for spec in domains}
    attrs_by_entity: dict[str, dict[str, str]] = {}
    for e, a, v in current_rows(conn, "ufile:"):
        if not str(a).startswith("ufile:"):
            continue
        parsed = _parse_entity(str(e), specs)
        if parsed is None:
            continue
        attrs_by_entity.setdefault(str(e), {})[str(a)] = str(v)
    ords: dict[str, str] = {}
    for e, ord_key in conn.execute(
            "SELECT e, MAX(ord) FROM datom"
            " WHERE e >= 'ufile:' AND e < 'ufile;' AND a LIKE 'ufile:%' GROUP BY e"):
        if str(e) in attrs_by_entity:
            ords[str(e)] = str(ord_key or "")

    out: dict[str, dict[str, dict[str, Any]]] = {
        spec.name: {} for spec in domains
    }
    for entity, attrs in attrs_by_entity.items():
        parsed = _parse_entity(entity, specs)
        if parsed is None:
            continue
        domain, rel = parsed
        if attrs.get(UFILE_DOMAIN) not in (None, domain) \
                or attrs.get(UFILE_PATH) not in (None, rel):
            log.warning("ufile entity/attr path mismatch skipped: %s", entity)
            continue
        ord_key = ords.get(entity, "")
        row: dict[str, Any] = {
            "entity": entity,
            "rel": rel,
            "ord": ord_key,
            "ms": _ord_ms(ord_key),
            "deleted": attrs.get(UFILE_DELETED) == "true",
            "host": attrs.get(UFILE_HOST) or "",
        }
        if row["deleted"]:
            out[domain][rel] = row
            continue
        required = (
            UFILE_DOMAIN, UFILE_PATH, UFILE_HOST, UFILE_CONTENT,
            UFILE_ENCODING, UFILE_SHA256, UFILE_SIZE, UFILE_MTIME_MS,
        )
        if any(attr not in attrs for attr in required):
            log.warning("ufile incomplete live state skipped: %s", entity)
            continue
        data = _decode_content(attrs)
        if data is None:
            log.warning("ufile corrupt content state skipped: %s", entity)
            continue
        try:
            size = int(attrs.get(UFILE_SIZE) or len(data))
            mtime_ms = int(attrs.get(UFILE_MTIME_MS) or row["ms"])
        except (TypeError, ValueError):
            log.warning("ufile malformed numeric meta skipped: %s", entity)
            continue
        if size != len(data):
            log.warning("ufile size/hash meta mismatch skipped: %s", entity)
            continue
        if size > _max_bytes():
            log.warning("ufile oversized replicated state skipped: %s", entity)
            continue
        row.update({
            "data": data,
            "sha256": attrs[UFILE_SHA256],
            "encoding": attrs[UFILE_ENCODING],
            "size": size,
            "mtime_ms": mtime_ms,
        })
        out[domain][rel] = row

    # A scrub physically removes the datoms, but its replicated tombstone is
    # still overlay truth until a post-cutoff write exists.  Keeping that row
    # in the manifest hides a same-named pre-scrub source file; otherwise a
    # hard redaction would remain visible through exactly the stale-file path
    # the ingest gate refuses to resurrect.
    try:
        scrub_rows = conn.execute(
            "SELECT e, hlc FROM scrubbed WHERE e LIKE 'ufile:%'").fetchall()
    except sqlite3.Error:
        scrub_rows = []
    for entity, cutoff in scrub_rows:
        parsed = _parse_entity(str(entity), specs)
        if parsed is None:
            continue
        domain, rel = parsed
        current = out[domain].get(rel)
        cutoff_key = str(cutoff or "")
        if current is not None and str(current.get("ord") or "") > cutoff_key:
            continue
        host = ""
        if current is not None:
            host = str(current.get("host") or "")
        out[domain][rel] = {
            "entity": str(entity),
            "rel": rel,
            "ord": cutoff_key,
            "ms": _ord_ms(cutoff_key),
            "deleted": True,
            "host": host,
        }
    return out


def _chmod_writable(path: Path) -> None:
    try:
        if path.exists() or path.is_symlink():
            os.chmod(path, 0o666)
    except OSError:
        pass


def _chmod_readonly(path: Path) -> None:
    try:
        os.chmod(path, 0o444)
    except OSError:
        pass


def _atomic_write_readonly(path: Path, data: bytes, *, mtime_ms: int = 0) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    _chmod_writable(path)
    tmp = path.with_name(
        f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
        if mtime_ms > 0:
            stamp = mtime_ms / 1000.0
            os.utime(path, (stamp, stamp))
        _chmod_readonly(path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _remove_generated(path: Path) -> None:
    try:
        _chmod_writable(path)
        path.unlink()
    except FileNotFoundError:
        pass
    except OSError:
        log.warning("could not remove generated ufile overlay %s", path)


def _manifest_json(rows: dict[str, dict[str, Any]],
                   source_states: dict[str, Any] | None = None) -> bytes:
    files: dict[str, dict[str, Any]] = {}
    states = source_states if isinstance(source_states, dict) else {}
    for rel in sorted(rows):
        row = rows[rel]
        item: dict[str, Any] = {
            "ord": row["ord"],
            "ms": row["ms"],
            "deleted": bool(row["deleted"]),
            "host": row.get("host") or "",
        }
        if not row["deleted"]:
            item.update({
                "sha256": row["sha256"],
                "encoding": row["encoding"],
                "size": row["size"],
                "mtime_ms": row["mtime_ms"],
            })
            state = _cursor_state(states.get(row.get("entity")))
            if (
                not state["deleted"]
                and state["path"] == rel
                and len(state["hash"]) == 64
                and all(c in "0123456789abcdef" for c in state["hash"])
            ):
                # Tie-break evidence for the filesystem-only union reader:
                # this source mtime/hash pair has already been projected on
                # the local host. If the store winner is a same-ms peer write,
                # the source is a losing replica input, not a fresh local edit.
                item["source_sha256"] = state["hash"]
                item["source_mtime_ms"] = state["mtime"]
        files[rel] = item
    body = {"version": PROJECTION_VERSION, "files": files}
    return (json.dumps(body, ensure_ascii=False, sort_keys=True,
                       indent=2) + "\n").encode("utf-8")


def _hash_file(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return ""


def _render_domain(root: Path, rows: dict[str, dict[str, Any]], stats: dict,
                   source_states: dict[str, Any] | None = None) -> None:
    """Materialize one domain's store truth into its reserved overlay."""

    root = Path(root)
    generated = projection_root(root)
    if not rows and not generated.exists():
        return
    if _is_link_or_reparse(generated):
        # The projection root is generated state. Never follow a hand-placed
        # link into arbitrary host files; remove the link object and rebuild.
        stats["rejected_edits"] += 1
        log.warning("replacing linked generated ufile overlay root: %s", generated)
        _unlink_link_or_reparse(generated)
    generated.mkdir(parents=True, exist_ok=True)
    prior = read_projection_manifest(root)
    live = {rel: row for rel, row in rows.items() if not row["deleted"]}

    # Case-collision defense (QA wave F3): two wire-distinct rels differing
    # only by letter case are the SAME file on case-insensitive filesystems.
    # The datom truth is cross-platform, so the collision is a defect no
    # matter which host renders it — resolve it identically everywhere:
    # the lexicographically-first rel wins, losers are never written, and
    # the rejection is loud. Silent last-write-wins would let a hostile or
    # careless peer shadow another peer's rules/skills file fleet-wide.
    case_seen: dict[str, str] = {}
    for rel in sorted(live):
        folded = rel.lower()
        winner = case_seen.get(folded)
        if winner is not None and winner != rel:
            stats["rejected_edits"] += 1
            log.error(
                "ufile case collision in generated overlay: %r loses to %r "
                "(same file on case-insensitive filesystems) — not rendered",
                rel, winner)
            del live[rel]
        else:
            case_seen[folded] = rel

    # Remove stale/unexpected generated files before writing current winners.
    for dirpath, dirnames, filenames in os.walk(generated):
        base = Path(dirpath)
        kept_dirs = []
        for dirname in dirnames:
            linked = base / dirname
            if _is_link_or_reparse(linked):
                stats["rejected_edits"] += 1
                log.warning("removing linked directory in generated ufile overlay: %s", linked)
                try:
                    _unlink_link_or_reparse(linked)
                    stats["removed"] += 1
                except OSError as exc:
                    log.warning("could not remove linked generated overlay dir %s: %s", linked, exc)
                continue
            kept_dirs.append(dirname)
        dirnames[:] = kept_dirs
        for filename in filenames:
            path = base / filename
            try:
                rel = path.relative_to(generated).as_posix()
            except ValueError:
                continue
            if rel == PROJECTION_MANIFEST:
                continue
            if rel not in live:
                if rel not in rows or not rows[rel]["deleted"]:
                    stats["rejected_edits"] += 1
                    log.warning("removing unexpected file in generated ufile overlay: %s", path)
                _remove_generated(path)
                stats["removed"] += 1

    for rel in sorted(live):
        row = live[rel]
        target = generated.joinpath(*PurePosixPath(rel).parts)
        data = row["data"]
        if _is_link_or_reparse(target):
            stats["rejected_edits"] += 1
            log.warning("replacing linked file in generated ufile overlay: %s", target)
            _remove_generated(target)
        exists = target.is_file() and not _is_link_or_reparse(target)
        if exists:
            try:
                if target.stat().st_nlink > 1:
                    stats["rejected_edits"] += 1
                    log.warning("replacing hardlinked file in generated ufile overlay: %s", target)
                    _remove_generated(target)
                    exists = False
            except OSError:
                exists = False
        current_hash = _hash_file(target) if exists else ""
        if exists:
            prev_hash = str((prior.get(rel) or {}).get("sha256") or "")
            if current_hash != row["sha256"] \
                    and (not prev_hash or current_hash != prev_hash):
                stats["rejected_edits"] += 1
                log.warning(
                    "rejecting hand edit in generated ufile overlay: %s", target)
        if not exists or current_hash != row["sha256"]:
            _atomic_write_readonly(target, data, mtime_ms=int(row["ms"]))
            stats["written"] += 1
        else:
            stats["unchanged"] += 1

    manifest_target = generated / PROJECTION_MANIFEST
    manifest_bytes = _manifest_json(rows, source_states)
    if not manifest_target.is_file() or _hash_file(manifest_target) != \
            hashlib.sha256(manifest_bytes).hexdigest():
        _atomic_write_readonly(manifest_target, manifest_bytes)

    # Generated directories are implementation details; prune empty ones so
    # skill enumeration and user inspection do not fill with residue.
    for dirpath, dirnames, filenames in os.walk(generated, topdown=False):
        base = Path(dirpath)
        if base == generated:
            continue
        try:
            if not any(base.iterdir()):
                base.rmdir()
        except OSError:
            pass


def render_ufile_projection(conn, plane_dir: Path,
                            domains: Iterable[UfileDomain] = WORKSPACE_FILE_DOMAINS) -> dict:
    """Materialize current ``ufile:*`` state under ``<domain>/projection``.

    This is one-way store -> generated overlay. It never creates, modifies,
    or deletes files outside the reserved projection directory.
    """

    plane_dir = Path(plane_dir)
    specs = tuple(domains)
    grouped = _render_states(conn, specs)
    stats = {
        "written": 0,
        "removed": 0,
        "unchanged": 0,
        "rejected_edits": 0,
        "tombstones": 0,
    }
    cursor_states = _load_cursors(plane_dir).get("ufile")
    if not isinstance(cursor_states, dict):
        cursor_states = {}
    for spec in specs:
        rows = grouped.get(spec.name) or {}
        stats["tombstones"] += sum(1 for row in rows.values() if row["deleted"])
        try:
            _render_domain(
                plane_dir / spec.name, rows, stats,
                source_states=cursor_states)
        except Exception as exc:  # noqa: BLE001 - one domain cannot corrupt another
            log.warning("ufile projection render failed for %s: %s",
                        plane_dir / spec.name, exc)
            raise
    return stats


def render_workspace_ufiles(conn, ws_dir: Path) -> dict:
    return render_ufile_projection(conn, ws_dir, domains=WORKSPACE_FILE_DOMAINS)


def render_user_ufiles(conn, user_dir: Path) -> dict:
    return render_ufile_projection(conn, user_dir, domains=USER_FILE_DOMAINS)


def render_domain(conn, plane_dir: Path, name: str) -> dict:
    """Bring the generated copies of one domain up to date."""
    return render_ufile_projection(
        conn, plane_dir, domains=[spec for spec in WORKSPACE_FILE_DOMAINS if spec.name == name])


def travels(domain: str, rel: str, size: int = 0) -> bool:
    """Whether the sync would take this file along."""
    spec = next(spec for spec in WORKSPACE_FILE_DOMAINS if spec.name == domain)
    return _spec_accepts(spec, rel) and size <= _max_bytes()
