"""Automatic user-plane migration orchestrator (Phase 4).

Legacy workspaces hold personal memory (USER.md, PROJECTS.md, the memory
subdirs) plus rules/skills/calendar inside the workspace tree, and their
store.db carries live ``mem:*`` datoms for that personal memory. Moving
the files alone is not enough: the op-log is append-only, so the datoms
would keep rendering into ``memory/projection/`` and keep replicating to
sync peers. This module runs once per serve boot and, per workspace:

1. files leg — ``agents_workspace.migrate.execute_user_split`` moves the
   user-plane artifacts into ``<host>/users/<uid>/`` with conflict
   quarantine and a rollback log (never overwrites);
2. scrub leg — every ``mem:*`` entity whose ``mem:file`` matches a
   migrated memory entry is physically redacted via
   ``agents_store.scrub.scrub_entity``, which writes a PII-free
   ``tx(op='scrub')`` tombstone so synced peers replay the delete and can
   never resurrect the content.

Bombproofing contract:

- Before any entity is scrubbed, its FULL datom history is dumped to
  ``<host>/logs/user-split-scrub-<stamp>.json`` (host-local, never
  synced). Even in a worst-case divergence the content survives as a
  file on this host — no data loss is possible.
- Per-workspace isolation: one workspace's failure never affects the
  others and never crashes serve.
- Cross-process concurrency: ``<host>/run/user-split.lock`` (pid-liveness
  checked, same pattern as the agents-workspace migration lock). A live
  holder means another process owns the migration — this run skips.
- Retry semantics: state is recorded per workspace in
  ``<host>/run/user-split-state.json``. A scrub failure is recorded as
  ``"scrub": "failed"`` and retried on the next boot; the files leg is
  naturally idempotent (nothing left to move -> empty plan).
- Shared workspaces (``ws.is_shared()``) are never touched.

``mem:*`` entities are not the only scrub set once the ufile lane exists:
legacy user-split moves the whole workspace ``rules/`` and ``skills/``
trees into the private user plane, so their ``ufile:rules/...`` and
``ufile:skills/...`` datom histories are scrubbed with the memory rows.
Post-cutoff writes to the same paths remain legitimate new workspace-scoped
files; the scrub tombstone blocks only pre-split history, exactly like the
store's distributed scrub contract. Calendar remains file-only and outside
the datom registry.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import threading
import time
from pathlib import Path

from .migrate import current_rows

log = logging.getLogger("klanker")

# Mirror of agents_workspace.migrate._USER_SPLIT_MEMORY_ENTRIES, split
# into top-level files and subdirs for mem:file path matching. The file
# move itself is planned by agents-workspace; this list only decides
# which mem:* datoms count as personal memory.
USER_SPLIT_TOP_FILES = (
    "USER.md", "PROJECTS.md", "scan.json", "chats-index.md", "ingest.json",
    "active_skills.json", "LAYOUT.md",
)
USER_SPLIT_DIRS = (
    "concepts", "entities", "workflows", "notes", "projects", "staging",
    "orphans", "rituals", "ingest",
)

_STATE_NAME = "user-split-state.json"
_LOCK_NAME = "user-split.lock"

_thread_lock = threading.Lock()


class _LockHeld(Exception):
    pass


def _pid_alive(pid: int) -> bool:
    import sys as _sys
    if _sys.platform == "win32":
        import subprocess
        try:
            out = subprocess.check_output(
                ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
                encoding="utf-8", errors="replace",
            )
        except Exception:
            return False
        return str(pid) in out
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _acquire_lock(host):
    """Cross-process orchestration lock. Returns (fd, path) or raises
    _LockHeld when a live process holds it."""
    host.run.mkdir(parents=True, exist_ok=True)
    lock_path = host.run / _LOCK_NAME
    for _ in range(2):
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, f"{os.getpid()}\n".encode("ascii"))
            return fd, lock_path
        except FileExistsError:
            try:
                pid = int(lock_path.read_text(encoding="utf-8").strip())
            except (OSError, ValueError):
                break
            if pid > 0 and _pid_alive(pid):
                raise _LockHeld(str(lock_path))
            try:
                lock_path.unlink()
            except OSError:
                break
    raise _LockHeld(str(lock_path))


def ensure_pre_uid_v2_backup(host) -> Path | None:
    """Snapshot migration inputs once before uid-v2 authority writes.

    Only the contract files are copied: host ``users.json`` plus each
    workspace's ``workspace.json`` and ``store.db``. The first existing
    ``pre-uid-v2-*`` backup wins forever; reruns never overwrite it.
    """
    root = Path(host.dir) / "backups"
    try:
        existing = sorted(p for p in root.glob("pre-uid-v2-*") if p.is_dir())
    except OSError:
        existing = []
    if existing:
        return existing[0]
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    dest = root / f"pre-uid-v2-{stamp}"
    suffix = 1
    while dest.exists():
        suffix += 1
        dest = root / f"pre-uid-v2-{stamp}-{suffix}"
    dest.mkdir(parents=True, exist_ok=False)
    try:
        users_json = Path(host.dir) / "users.json"
        if users_json.is_file():
            shutil.copy2(users_json, dest / "users.json")
        copied = []
        for ws in host.list_workspaces():
            wdest = dest / "workspaces" / str(ws.id)
            wdest.mkdir(parents=True, exist_ok=True)
            for name in ("workspace.json", "store.db"):
                src = Path(ws.dir) / name
                if src.is_file():
                    shutil.copy2(src, wdest / name)
                    copied.append(f"{ws.id}/{name}")
        (dest / "manifest.json").write_text(
            json.dumps({
                "kind": "pre-uid-v2",
                "created_at": time.time(),
                "files": sorted(copied),
            }, indent=2, sort_keys=True) + "\n",
            encoding="utf-8")
        return dest
    except Exception:
        shutil.rmtree(dest, ignore_errors=True)
        raise


def _persona_slug(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", str(raw or "").strip().lower()).strip("-")
    return slug or "rescued-default"


def rescue_legacy_default_personas(host, workspaces=None) -> dict:
    """Non-destructively rescue customized legacy ``default`` personas.

    A custom name or prompt means the old default was a real persona in
    disguise. It is copied to ``personas/<slug>/persona.json`` as a
    specialist with ``migrated_from='default'``; the source remains intact.
    """
    rows = list(workspaces) if workspaces is not None else host.list_workspaces()
    rescued: dict[str, str] = {}
    generic_names = {"", "default", "Klanker", "Klanker #1"}
    for ws in rows:
        source = Path(ws.dir) / "personas" / "default" / "persona.json"
        if not source.is_file():
            continue
        try:
            data = json.loads(source.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        name = str(data.get("name") or "").strip()
        prompt = "\n".join(str(data.get(key) or "")
                           for key in ("system_prompt", "system_append", "prompt")).strip()
        if name in generic_names and not prompt:
            continue
        personas_root = Path(ws.dir) / "personas"
        already = False
        for manifest in personas_root.glob("*/persona.json"):
            try:
                row = json.loads(manifest.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(row, dict) and row.get("migrated_from") == "default":
                already = True
                break
        if already:
            continue
        base = _persona_slug(name if name not in generic_names else "rescued-default")
        slug = base
        n = 2
        while (personas_root / slug / "persona.json").exists() or slug in {"default", "main_client"}:
            slug = f"{base}-{n}"
            n += 1
        target_dir = personas_root / slug
        target_dir.mkdir(parents=True, exist_ok=True)
        row = dict(data)
        row.update({
            "id": slug,
            "role": "specialist",
            "migrated_from": "default",
        })
        target = target_dir / "persona.json"
        tmp = target_dir / ".persona.json.tmp"
        tmp.write_text(json.dumps(row, indent=2, ensure_ascii=False) + "\n",
                       encoding="utf-8")
        os.replace(tmp, target)
        rescued[str(ws.id)] = slug
        log.info("user-split: %s rescued legacy default persona as specialist %s",
                 ws.id, slug)
    return rescued


def _state_path(host) -> Path:
    return host.run / _STATE_NAME


def _read_state(host) -> dict:
    try:
        data = json.loads(_state_path(host).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _write_state(host, state: dict) -> None:
    host.run.mkdir(parents=True, exist_ok=True)
    path = _state_path(host)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(state, indent=2, ensure_ascii=False) + "\n",
                   encoding="utf-8")
    os.replace(tmp, path)


_HOST_STATE_KEY = "__host__"


def _host_migration_completed_at(states: dict) -> float:
    """Best-effort host-level first-completed-scan timestamp.

    New state carries it under a reserved ``__host__`` key. Pre-fix state
    files did not have that key, so fall back to the newest per-workspace
    ``migrated_at`` — those rows only exist after a files leg completed
    (or after a files-leg-plus-failed-scrub) under the old writer.
    """
    meta = states.get(_HOST_STATE_KEY)
    if isinstance(meta, dict):
        try:
            return float(meta.get("migration_completed_at") or 0.0)
        except (TypeError, ValueError):
            return 0.0
    stamps = []
    for key, row in states.items():
        if key == _HOST_STATE_KEY or not isinstance(row, dict):
            continue
        try:
            stamps.append(float(row.get("migrated_at") or 0.0))
        except (TypeError, ValueError):
            pass
    return max(stamps, default=0.0)


def _workspace_created_at(ws) -> float:
    """workspace.json created_at as epoch seconds; 0 when unavailable."""
    try:
        data = json.loads((ws.dir / "workspace.json").read_text(encoding="utf-8"))
        raw = str(data.get("created_at") or "").strip()
        if not raw:
            return 0.0
        from datetime import datetime

        return datetime.fromisoformat(
            raw[:-1] + "+00:00" if raw.endswith("Z") else raw).timestamp()
    except Exception:  # noqa: BLE001 - absent/malformed metadata is not proof of post-split creation
        return 0.0


def _created_locally_after_host_split(host, ws, host_completed_at: float) -> bool:
    """Heuristic for post-split workspaces, deliberately conservative.

    Both halves must be true: the workspace was created after this host's
    first completed user-split scan AND its origin_host_id is this host.
    The origin check is what keeps a peer-created legacy workspace that
    merely ARRIVED after the split eligible for migration — its local
    provisioning time would otherwise look post-split.
    """
    if not host_completed_at:
        return False
    try:
        origin = str(getattr(ws, "origin_host_id", "") or "")
        local_host = str(host.host_id() or "")
    except Exception:  # noqa: BLE001
        return False
    created = _workspace_created_at(ws)
    return bool(origin and local_host and origin == local_host
                and created and created > host_completed_at)


def _norm_split_rel(rel: str) -> str:
    """Normalize a memory-relative store path for filesystem matching.

    Store paths are posix-shaped regardless of host OS. ``normcase`` is
    applied to the *text* and slashes are then restored, so Windows compares
    case-insensitively (``user.md`` is the same on-disk file as ``USER.md``)
    while case-sensitive POSIX filesystems keep distinct names distinct.
    """
    posix = str(rel or "").strip().replace("\\", "/").lstrip("/")
    return os.path.normcase(posix).replace("\\", "/")


def _matches_split_path(rel: str) -> bool:
    """True when a memory-relative posix path is a migrated user-plane
    entry: exact top-level file or anything under a migrated subdir."""
    rel = _norm_split_rel(rel)
    if not rel or rel.startswith(".."):
        return False
    top_files = {_norm_split_rel(p) for p in USER_SPLIT_TOP_FILES}
    if rel in top_files:
        return True
    split_dirs = {_norm_split_rel(p) for p in USER_SPLIT_DIRS}
    first = rel.split("/", 1)[0]
    return first in split_dirs and "/" in rel


# Folders of notes. The other split paths are personal or raw input.
_NOTE_DIRS = ("concepts", "entities", "workflows", "notes", "projects")


def project_workspace_memory(conn, host, ws, node: str = "") -> dict:
    """``project_memory`` for a workspace, with the notes in its own folders.

    Such a note belongs to the workspace unless it once moved out of it as a
    personal note, or the person has a personal note of that name.
    """
    from .migrate import (
        WORKSPACE_NOTES, project_memory, user_split_epoch_present, write_user_split_epoch,
    )

    born_after = _created_locally_after_host_split(
        host, ws, _host_migration_completed_at(_read_state(host)))
    if born_after and not ws.is_shared() and not user_split_epoch_present(conn):
        write_user_split_epoch(conn, node=node)
    uid = host.owner_user_id(create=False)
    personal = Path(host.users_dir) / uid / "memory" if uid else None

    def own_note(rel: str) -> bool:
        if _norm_split_rel(rel).split("/", 1)[0] not in _NOTE_DIRS:
            return False
        slug = rel[:-3] if rel.lower().endswith(".md") else rel
        if born_after or conn.execute(
                "SELECT 1 FROM datom WHERE e = ? LIMIT 1",
                (f"mem:{WORKSPACE_NOTES}{slug}",)).fetchone():
            return True
        moved_out = conn.execute(
            "SELECT 1 FROM scrubbed WHERE e = ?", (f"mem:{slug}",)).fetchone()
        return not moved_out and not (personal and (personal / rel).exists())

    return project_memory(conn, ws.dir, node=node, own_note=own_note)


def split_mem_entities(conn) -> dict[str, dict]:
    """Live ``mem:*`` entities whose file path belongs to the user plane.

    Returns ``{entity: {"file": rel, "attrs": {attr: value}}}``. Custom
    workspace memory (anything outside the migrated entries) never
    matches. Projection artifacts are not mem sources and never match
    because ``projection/`` is not a migrated dir.
    """
    rows: dict[str, dict] = {}
    for e, a, v in current_rows(conn, "mem:"):
        rows.setdefault(e, {})[a] = v
    out: dict[str, dict] = {}
    for e in sorted(rows):
        attrs = rows[e]
        rel = str(attrs.get("mem:file") or "").strip()
        if not rel:
            # same fallback as render_memory_projection: slug-derived path
            rel = e[len("mem:"):] + ".md"
        if _matches_split_path(rel):
            out[e] = {"file": rel, "attrs": attrs}
    return out


def split_ufile_entities(conn) -> dict[str, dict]:
    """Workspace rules/skills ufile entities with any datom history.

    The user-split files leg moves those whole trees into the private user
    plane. Unlike memory's live-row scan, this intentionally uses the
    append-only ``datom`` table: an ordinary ufile deletion tombstone still
    has the deleted content in earlier history, and privacy redaction must
    erase that history rather than merely the current row.
    """
    out: dict[str, dict] = {}
    for (entity,) in conn.execute(
            "SELECT DISTINCT e FROM datom"
            " WHERE e LIKE 'ufile:rules/%' OR e LIKE 'ufile:skills/%'"):
        entity = str(entity)
        rel = entity.split("/", 1)[1] if "/" in entity else ""
        attrs = {
            str(a): str(v) for a, v in conn.execute(
                "SELECT a, v FROM v_current WHERE e = ?", (entity,)).fetchall()
        }
        out[entity] = {"file": rel, "attrs": attrs}
    return out


def _dump_scrub_backup(host, ws_id: str, conn, entities: dict) -> Path:
    """Preserve the FULL datom history of every entity about to be
    scrubbed in a host-local JSON log. This is the no-data-loss guarantee:
    even if the tombstone replays everywhere, the content survives as a
    file on this host."""
    host.logs.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path = host.logs / f"user-split-scrub-{ws_id}-{stamp}.json"
    rows = {}
    for e in sorted(entities):
        datoms = [
            {"a": a, "v": v, "added": bool(added), "ord": ord_}
            for a, v, added, ord_ in conn.execute(
                "SELECT a, v, added, ord FROM datom WHERE e = ? ORDER BY rowid",
                (e,)).fetchall()
        ]
        rows[e] = {"file": entities[e]["file"], "datoms": datoms}
    payload = {
        "workspace": ws_id,
        "ts": time.time(),
        "entities": rows,
        "note": ("pre-scrub backup: full datom history of memory/ufile entities "
                 "redacted by the user-split migration; host-local, never synced"),
    }
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
                   encoding="utf-8")
    os.replace(tmp, path)
    return path


def _scrub_ws_store(ws, entities: dict, *, node: str) -> tuple[int, int]:
    """Scrub the given entities from the workspace store. Returns
    (entities_scrubbed, datoms_removed). Caller guarantees entities is
    non-empty and the store exists.

    The entity purges and the durable migration epoch commit atomically:
    peers never see a scrubbed memory set without the resurrection
    boundary that tells updated scanners which stray files are pre-split.
    """
    from agents_store import connect
    from agents_store.scrub import scrub_entity

    from .migrate import write_user_split_epoch
    from .store_domains import ensure_domains

    conn = connect(ws.store_db)
    try:
        ensure_domains(conn)
        conn.execute("BEGIN IMMEDIATE")
        try:
            scrubbed = 0
            removed = 0
            for e in sorted(entities):
                res = scrub_entity(conn, e, reason="user-split", node_id=node or "local")
                scrubbed += 1
                removed += res.datoms_removed
            write_user_split_epoch(conn, node=node)
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        return scrubbed, removed
    finally:
        conn.close()


def _ensure_user_split_epoch(ws, *, node: str,
                             create: bool = False) -> tuple[str, bool]:
    """Write the epoch in a ws store even when no mem entities needed
    scrubbing. Scanning never creates store.db, but a completed pre-split
    files leg may: without the marker there is no distributed resurrection
    boundary at all. Brand-new post-split workspaces pass create=False and
    keep their no-epoch behavior unchanged."""
    if not ws.store_db.is_file() and not create:
        return "", False
    from agents_store import connect

    from .migrate import write_user_split_epoch
    from .store_domains import ensure_domains

    conn = connect(ws.store_db)
    try:
        ensure_domains(conn)
        return write_user_split_epoch(conn, node=node)
    finally:
        conn.close()


def _drop_ufile_cursor_states(ws, entities: dict) -> None:
    """Forget scrubbed ufile file-projection cursor rows on this host.

    Without this, the next workspace scan would treat the moved-away source
    as an ordinary local delete and mint a redundant deletion op on top of
    the stronger scrub tombstone. The cursor is local scanner state, never
    sync truth; dropping exact scrubbed entities cannot hide peer data.
    """
    wanted = {str(e) for e in entities if str(e).startswith("ufile:")}
    if not wanted:
        return
    from .msgsync import _load_cursors, _save_cursors

    cursors = _load_cursors(ws.dir)
    states = cursors.get("ufile")
    if not isinstance(states, dict):
        return
    kept = {e: row for e, row in states.items() if str(e) not in wanted}
    if len(kept) != len(states):
        cursors["ufile"] = kept
        _save_cursors(ws.dir, cursors)


def _ordered_workspaces(host) -> list:
    """Entry/default workspace first (its personal memory is most likely
    canonical; later conflicts quarantine instead of overwriting), then
    the rest sorted by id."""
    try:
        entry = host.resolve_entry_workspace()
        entry_id = entry.id
    except Exception:  # noqa: BLE001 - fall back to plain ordering
        entry_id = ""
    rest = sorted(host.list_workspaces(), key=lambda w: w.id)
    out = []
    if entry_id:
        for ws in rest:
            if ws.id == entry_id:
                out.append(ws)
                rest.remove(ws)
                break
    return out + rest


def _plan_ws(host, ws, conn_entities) -> dict:
    """Cheap per-workspace assessment shared by dry-run and execution."""
    from agents_workspace.migrate import plan_user_split

    moves = plan_user_split(host, ws_id=ws.id)
    return {
        "files_pending": len(moves),
        "entities_pending": len(conn_entities),
        "entities": sorted(conn_entities),
    }


def _ws_store_entities(ws) -> dict:
    """Matching mem entities in the ws store, or {} when no store exists.

    Kept as the small public seam the pre-epoch implementation exposed:
    tests/operator tooling can patch this one function and the migration
    scanner below observes the same failure rather than bypassing the seam.
    """
    store = ws.store_db
    if not store.is_file():
        return {}
    from agents_store import connect

    conn = connect(store)
    try:
        return split_mem_entities(conn)
    finally:
        conn.close()


def _ws_store_ufile_entities(ws) -> dict:
    """Rules/skills ufile scrub candidates in an existing ws store."""
    store = ws.store_db
    if not store.is_file():
        return {}
    from agents_store import connect

    conn = connect(store)
    try:
        return split_ufile_entities(conn)
    finally:
        conn.close()


def _ws_store_scan(ws) -> tuple[dict, bool]:
    """(scrub candidates, epoch-present) in an existing ws store.
    Never creates a store.db that does not already exist."""
    store = ws.store_db
    if not store.is_file():
        return {}, False
    try:
        entities = dict(_ws_store_entities(ws))
        entities.update(_ws_store_ufile_entities(ws))
        from agents_store import connect

        from .migrate import user_split_epoch_present

        conn = connect(store)
        try:
            epoch_present = user_split_epoch_present(conn)
        finally:
            conn.close()
        return entities, epoch_present
    except Exception:  # noqa: BLE001 - corrupt store must not kill the run
        log.warning("user-split: unreadable store %s", store, exc_info=True)
        raise


def wait_for_user_split_lock(host=None, *, timeout_sec: float = 60.0,
                             interval_sec: float = 0.2) -> bool:
    """Wait until no user-split migration holds the inter-process lock.

    This is observational rather than acquire/release: taking the lock just
    to drop it can unlink a competitor's lock in a close/unlink race. A
    missing or dead-pid lock is clear because ``run_auto_user_split`` itself
    knows how to steal crash-stale lock files.
    """
    host = host or Host.from_env()
    lock_path = host.run / _LOCK_NAME
    deadline = time.monotonic() + max(0.0, float(timeout_sec))
    while True:
        try:
            raw = lock_path.read_text(encoding="utf-8")
        except OSError:
            return True
        try:
            pid = int((raw.splitlines() or ["0"])[0].strip() or "0")
        except ValueError:
            pid = 0
        if pid <= 0 or not _pid_alive(pid):
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(max(0.02, float(interval_sec)))


def run_auto_user_split(host=None, *, log=log, workspace: str = "",
                        dry_run: bool = False, force: bool = False) -> dict:
    """Run the automatic user-plane split across the host's workspaces.

    Returns stats keyed by workspace id; each value carries at least a
    ``status`` (``migrated`` | ``skipped-clean`` | ``skipped-shared`` |
    ``partial`` | ``failed`` | ``dry-run``). Returns
    ``{"_locked": true, ...meta...}``-free empty dict plus a
    ``"_locked"`` key when another process holds the migration lock.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    if not _thread_lock.acquire(blocking=False):
        log.info("user-split: another in-process run is active, skipping")
        return {"_locked": "thread"}
    fd = lock_path = None
    try:
        try:
            fd, lock_path = _acquire_lock(host)
        except _LockHeld as exc:
            log.info("user-split: migration lock held by another process"
                     " (%s), skipping", exc)
            return {"_locked": "process"}
        try:
            return _run_locked(host, log=log, workspace=workspace,
                               dry_run=dry_run, force=force)
        finally:
            if fd is not None:
                os.close(fd)
            if lock_path is not None:
                try:
                    lock_path.unlink(missing_ok=True)
                except OSError:
                    pass
    finally:
        _thread_lock.release()


def _run_locked(host, *, log, workspace: str, dry_run: bool,
                force: bool = False) -> dict:
    from agents_workspace.migrate import execute_user_split

    from .migrate import render_memory_projection
    from .msgsync import local_node_id

    node = ""
    try:
        node = local_node_id()
    except Exception:  # noqa: BLE001 - node id is best-effort for scrub ords
        node = "local"

    states = _read_state(host)
    stats: dict = {}
    targets = _ordered_workspaces(host)
    if not dry_run:
        try:
            backup = ensure_pre_uid_v2_backup(host)
            stats["_uid_v2_backup"] = {"path": str(backup or "")}
        except Exception as exc:  # noqa: BLE001 - no backup means no migration mutation
            log.error("user-split: pre-uid-v2 backup failed; migration refused: %s", exc)
            return {"_error": f"pre-uid-v2 backup failed: {exc}"}
        try:
            rescued = rescue_legacy_default_personas(host, targets)
            if rescued:
                stats["_persona_rescue"] = dict(rescued)
        except Exception as exc:  # noqa: BLE001 - rescue is non-destructive and retries next boot
            log.warning("user-split: legacy default persona rescue failed: %s", exc)
    if workspace:
        targets = [ws for ws in targets if ws.id == workspace]
        if not targets:
            log.warning("user-split: unknown workspace %r", workspace)
            return {"_error": f"unknown workspace: {workspace}"}

    host_completed_at = _host_migration_completed_at(states)
    for ws in targets:
        ws_id = ws.id
        entry: dict = {"status": "skipped-clean", "files_moved": 0,
                       "entities_scrubbed": 0}
        try:
            if ws.is_shared():
                entry["status"] = "skipped-shared"
                log.info("user-split: %s skipped (shared workspace)", ws_id)
                stats[ws_id] = entry
                continue
            prev = states.get(ws_id) or {}
            try:
                entities, epoch_present = _ws_store_scan(ws)
            except Exception:
                entities = {}
                epoch_present = False
                entry["store_error"] = True
            plan = _plan_ws(host, ws, entities)
            entry.update({
                "files_pending": plan["files_pending"],
                "entities_pending": plan["entities_pending"],
            })

            # Terminal files-leg semantics. Pre-fix state did not carry
            # files_terminal, but any migrated_at row was written only
            # after the old files leg had completed (including the
            # files-moved/scrub-failed case), so it is terminal evidence
            # too. A replicated epoch means another host already crossed
            # the boundary. Otherwise only a workspace BOTH created after
            # this host's first completed scan AND originated by this host
            # is post-split by construction; peer-originated workspaces are
            # never classed terminal merely because they arrived late.
            created_post_split = _created_locally_after_host_split(
                host, ws, host_completed_at)
            files_terminal = bool(
                prev.get("files_terminal") or prev.get("migrated_at")
                or epoch_present or created_post_split)
            entry["files_terminal"] = files_terminal
            if dry_run:
                entry["status"] = "dry-run"
                entry["entities"] = plan["entities"]
                if files_terminal and plan["files_pending"] and not force:
                    entry["files_deferred_terminal"] = plan["files_pending"]
                stats[ws_id] = entry
                continue

            rollback_log = None
            files_moved = 0
            run_files_leg = bool(plan["files_pending"]) and (force or not files_terminal)
            prev_post_split_terminal = bool(prev.get("post_split_terminal"))
            post_split_terminal = bool(
                (created_post_split or prev_post_split_terminal)
                and not run_files_leg and not epoch_present)
            if files_terminal and plan["files_pending"] and not force:
                entry["files_deferred_terminal"] = plan["files_pending"]
                log.info("user-split: %s files terminal — leaving %d "
                         "split-shaped entries in the workspace",
                         ws_id, plan["files_pending"])
            if run_files_leg:
                moves, rollback_log = execute_user_split(host, ws_id=ws_id)
                files_moved = len([m for m in moves
                                   if m.kind in ("user", "merge")])
                entry["files_moved"] = files_moved
                log.info("user-split: %s moved %d file entries to user plane%s",
                         ws_id, files_moved, " (forced)" if force else "")
                # execute_user_split either completes atomically enough to
                # write its rollback log or raises; reaching this line means
                # the files leg completed successfully.
                files_terminal = True
            elif not plan["files_pending"]:
                # A clean scan is also a completed files-leg assessment.
                files_terminal = True
            entry["files_terminal"] = files_terminal

            scrubbed_n = 0
            scrub_status = "failed" if entry.get("store_error") else "ok"
            if entry.get("store_error"):
                entry["scrub_error"] = "workspace store unreadable"
                log.error("user-split: %s store unreadable — scrub failed "
                          "closed and will retry next boot", ws_id)
            # re-read after the move: the file leg never touches store.db,
            # but a cheap re-scan keeps the scrub set exact. Resurrection
            # defense is intentional even after files_terminal: split-shaped
            # mem entities can still arrive from an unmigrated peer and must
            # be scrubbed whenever found.
            try:
                if entry.get("store_error"):
                    entities, epoch_present = {}, False
                else:
                    entities, epoch_present = _ws_store_scan(ws)
            except Exception:
                entities = {}
                epoch_present = False
                entry["store_error"] = True
                scrub_status = "failed"
                entry["scrub_error"] = "workspace store unreadable"
            if entities and not entry.get("store_error"):
                conn = None
                try:
                    from agents_store import connect

                    conn = connect(ws.store_db)
                    backup = _dump_scrub_backup(host, ws_id, conn, entities)
                    entry["scrub_backup"] = str(backup)
                finally:
                    if conn is not None:
                        conn.close()
                try:
                    scrubbed_n, removed = _scrub_ws_store(ws, entities, node=node)
                    _drop_ufile_cursor_states(ws, entities)
                    entry["entities_scrubbed"] = scrubbed_n
                    entry["datoms_removed"] = removed
                    log.info("user-split: %s scrubbed %d memory/ufile entities"
                             " (%d datoms) from workspace store",
                             ws_id, scrubbed_n, removed)
                except Exception as exc:  # noqa: BLE001
                    scrub_status = "failed"
                    entry["scrub_error"] = str(exc)
                    log.error("user-split: %s scrub FAILED after files moved"
                              " — retrying next boot: %s", ws_id, exc)
            if scrub_status == "ok":
                try:
                    # A pre-fix migrated_at row means the old files leg
                    # completed before the epoch existed. Backfill the marker
                    # even when that legacy workspace never had store.db.
                    # post_split_terminal rows are the opposite shape: they
                    # were born after the boundary and must keep no epoch.
                    create_epoch = bool(
                        run_files_leg
                        or (prev.get("migrated_at")
                            and not prev_post_split_terminal))
                    _ensure_user_split_epoch(ws, node=node,
                                             create=create_epoch)
                    if ws.store_db.is_file():
                        epoch_present = True
                except Exception as exc:  # noqa: BLE001 - missing epoch reopens resurrection
                    scrub_status = "failed"
                    entry["scrub_error"] = f"epoch write failed: {exc}"
                    log.error("user-split: %s epoch write FAILED — retrying "
                              "next boot: %s", ws_id, exc)
            if scrub_status == "ok":
                try:
                    from agents_store import connect

                    if ws.store_db.is_file():
                        conn = connect(ws.store_db)
                        try:
                            proj = render_memory_projection(conn, ws.dir)
                            if proj.get("removed"):
                                log.info("user-split: %s dropped %d stale"
                                         " memory projection files", ws_id,
                                         proj["removed"])
                            from .ufilesync import render_workspace_ufiles

                            uproj = render_workspace_ufiles(conn, ws.dir)
                            if uproj.get("removed"):
                                log.info("user-split: %s dropped %d stale"
                                         " ufile projection files", ws_id,
                                         uproj["removed"])
                        finally:
                            conn.close()
                except Exception as exc:  # noqa: BLE001 - projection is cosmetic
                    log.warning("user-split: %s projection re-render failed: %s",
                                ws_id, exc)

            now = time.time()
            def _count(row, key):
                try:
                    return int(row.get(key) or 0)
                except (TypeError, ValueError):
                    return 0

            try:
                migrated_at = float(prev.get("migrated_at") or now)
            except (TypeError, ValueError):
                migrated_at = now
            state = {
                # First completion time is stable; last_run_at is the only
                # field meant to advance on every scan.
                "migrated_at": migrated_at,
                "last_run_at": now,
                # Counts accumulate per actual operation and never regress
                # on terminal/no-op retries.
                "files_moved": _count(prev, "files_moved") + files_moved,
                "entities_scrubbed": (_count(prev, "entities_scrubbed")
                                      + scrubbed_n),
                "rollback_log": str(rollback_log or prev.get("rollback_log") or ""),
                "scrub": scrub_status,
                "files_terminal": bool(files_terminal or prev.get("files_terminal")),
                "post_split_terminal": post_split_terminal,
                "epoch": bool(epoch_present),
            }
            states[ws_id] = state
            _write_state(host, states)
            entry["scrub"] = scrub_status
            if scrub_status == "failed":
                entry["status"] = "partial"
            else:
                entry["status"] = ("migrated" if (files_moved or scrubbed_n)
                                   else "skipped-clean")
        except Exception as exc:  # noqa: BLE001 - per-workspace isolation
            entry["status"] = "failed"
            entry["error"] = str(exc)
            log.exception("user-split: %s migration failed: %s", ws_id, exc)
        stats[ws_id] = entry
    if not dry_run:
        meta = states.get(_HOST_STATE_KEY)
        if not isinstance(meta, dict):
            meta = {}
        # First completion is the epoch heuristic input and therefore must
        # be stable. Advancing it on every boot would reclassify a workspace
        # created after that first scan — but missed by a crash/partial run —
        # as pre-split on a later boot. last_run_at on each workspace row is
        # the field that advances; this host watermark does not.
        try:
            first_completed = float(meta.get("migration_completed_at") or 0.0)
        except (TypeError, ValueError):
            first_completed = 0.0
        if not first_completed:
            meta["migration_completed_at"] = host_completed_at or time.time()
        states[_HOST_STATE_KEY] = meta
        try:
            _write_state(host, states)
        except OSError as exc:
            log.warning("user-split: host completion state write failed: %s", exc)
        try:
            blocked = any(
                isinstance(row, dict)
                and str(row.get("status") or "") in {"partial", "failed"}
                for key, row in stats.items() if not str(key).startswith("_"))
            if blocked:
                stats["_uid_v2"] = {"complete": False, "reason": "workspace migration incomplete"}
            else:
                from .ownership import migrate_uid_v2_control_plane

                stats["_uid_v2"] = migrate_uid_v2_control_plane(host, node=node)
                if stats["_uid_v2"].get("complete"):
                    log.info("uid-v2 ownership migration complete")
                elif stats["_uid_v2"].get("error") != "no-owner-user":
                    log.warning("uid-v2 ownership migration incomplete: %s",
                                stats["_uid_v2"].get("error") or stats["_uid_v2"].get("errors"))
        except Exception as exc:  # noqa: BLE001 - authority migration retries next boot
            stats["_uid_v2"] = {"complete": False, "error": str(exc)}
            log.warning("uid-v2 ownership migration failed: %s", exc)
    return stats
