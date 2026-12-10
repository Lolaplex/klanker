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

Only ``mem:*`` entities are scrubbed. rules/skills/calendar have no
datom representation in the workspace store domain registry
(``store_domains.ALL_ATTRS`` carries no ``rule:``/``skill:``/``cal:``
attrs), so there is nothing outside the mem namespace to redact.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path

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


def _matches_split_path(rel: str) -> bool:
    """True when a memory-relative posix path is a migrated user-plane
    entry: exact top-level file or anything under a migrated subdir."""
    rel = rel.strip().replace("\\", "/").lstrip("/")
    if not rel or rel.startswith(".."):
        return False
    if rel in USER_SPLIT_TOP_FILES:
        return True
    first = rel.split("/", 1)[0]
    return first in USER_SPLIT_DIRS and "/" in rel


def split_mem_entities(conn) -> dict[str, dict]:
    """Live ``mem:*`` entities whose file path belongs to the user plane.

    Returns ``{entity: {"file": rel, "attrs": {attr: value}}}``. Custom
    workspace memory (anything outside the migrated entries) never
    matches. Projection artifacts are not mem sources and never match
    because ``projection/`` is not a migrated dir.
    """
    rows: dict[str, dict] = {}
    for e, a, v in conn.execute(
            "SELECT e, a, v FROM v_current WHERE e LIKE 'mem:%'"):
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
        "note": ("pre-scrub backup: full datom history of mem entities "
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
    non-empty and the store exists."""
    from agents_store import connect
    from agents_store.scrub import scrub_entity

    conn = connect(ws.store_db)
    try:
        scrubbed = 0
        removed = 0
        for e in sorted(entities):
            res = scrub_entity(conn, e, reason="user-split", node_id=node or "local")
            scrubbed += 1
            removed += res.datoms_removed
        return scrubbed, removed
    finally:
        conn.close()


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
    Never creates a store.db that does not already exist."""
    store = ws.store_db
    if not store.is_file():
        return {}
    from agents_store import connect

    conn = connect(store)
    try:
        return split_mem_entities(conn)
    except Exception:  # noqa: BLE001 - corrupt store must not kill the run
        log.warning("user-split: unreadable store %s", store, exc_info=True)
        raise
    finally:
        conn.close()


def run_auto_user_split(host=None, *, log=log, workspace: str = "",
                        dry_run: bool = False) -> dict:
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
                               dry_run=dry_run)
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


def _run_locked(host, *, log, workspace: str, dry_run: bool) -> dict:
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
    if workspace:
        targets = [ws for ws in targets if ws.id == workspace]
        if not targets:
            log.warning("user-split: unknown workspace %r", workspace)
            return {"_error": f"unknown workspace: {workspace}"}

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
            try:
                entities = _ws_store_entities(ws)
            except Exception:
                entities = {}
                entry["store_error"] = True
            plan = _plan_ws(host, ws, entities)
            entry.update({
                "files_pending": plan["files_pending"],
                "entities_pending": plan["entities_pending"],
            })
            if dry_run:
                entry["status"] = "dry-run"
                entry["entities"] = plan["entities"]
                stats[ws_id] = entry
                continue
            prev = states.get(ws_id) or {}
            if (not plan["files_pending"] and not plan["entities_pending"]
                    and prev.get("scrub") in (None, "ok")):
                stats[ws_id] = entry
                continue

            rollback_log = None
            files_moved = 0
            if plan["files_pending"]:
                moves, rollback_log = execute_user_split(host, ws_id=ws_id)
                files_moved = len([m for m in moves
                                   if m.kind in ("user", "merge")])
                entry["files_moved"] = files_moved
                log.info("user-split: %s moved %d file entries to user plane",
                         ws_id, files_moved)

            scrubbed_n = 0
            scrub_status = "ok"
            # re-read after the move: the file leg never touches store.db,
            # but a cheap re-scan keeps the scrub set exact
            try:
                entities = _ws_store_entities(ws) if not entry.get("store_error") else {}
            except Exception:
                entities = {}
                entry["store_error"] = True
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
                    entry["entities_scrubbed"] = scrubbed_n
                    entry["datoms_removed"] = removed
                    log.info("user-split: %s scrubbed %d mem entities"
                             " (%d datoms) from workspace store",
                             ws_id, scrubbed_n, removed)
                except Exception as exc:  # noqa: BLE001
                    scrub_status = "failed"
                    entry["scrub_error"] = str(exc)
                    log.error("user-split: %s scrub FAILED after files moved"
                              " — retrying next boot: %s", ws_id, exc)
            if scrub_status == "ok":
                try:
                    from agents_store import connect

                    if ws.store_db.is_file():
                        conn = connect(ws.store_db)
                        try:
                            proj = render_memory_projection(conn, ws.dir)
                            if proj.get("removed"):
                                log.info("user-split: %s dropped %d stale"
                                         " projection files", ws_id,
                                         proj["removed"])
                        finally:
                            conn.close()
                except Exception as exc:  # noqa: BLE001 - projection is cosmetic
                    log.warning("user-split: %s projection re-render failed: %s",
                                ws_id, exc)

            state = {
                "migrated_at": time.time(),
                "files_moved": files_moved or prev.get("files_moved", 0),
                "entities_scrubbed": scrubbed_n or prev.get("entities_scrubbed", 0),
                "rollback_log": str(rollback_log or prev.get("rollback_log") or ""),
                "scrub": scrub_status,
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
    return stats
