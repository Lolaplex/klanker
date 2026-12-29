"""Workspace archive lifecycle datoms (klanker#268).

The lifecycle record lives in the workspace's own synced store on entity
``ws:<id>``.  Archive writes happen before the directory moves into
``.trash``; restore writes happen before it moves back, so the same op log
carries the transition in both directions.  This module owns its attr
registration helper deliberately — no edit to ``store_domains.py`` is
needed while parallel phases touch that registry.
"""

from __future__ import annotations

import functools
from datetime import datetime, timezone
import json
import logging
from pathlib import Path
import threading
import time

log = logging.getLogger("klanker.ws_lifecycle")

_LOCAL = threading.local()


def lifecycle_writes_suppressed() -> bool:
    return bool(getattr(_LOCAL, "suppress", False))


class suppress_lifecycle_writes:
    """Re-entrant process-local guard for sync-applied physical transitions."""

    def __enter__(self):
        self.prior = lifecycle_writes_suppressed()
        _LOCAL.suppress = True
        return self

    def __exit__(self, exc_type, exc, tb):
        _LOCAL.suppress = self.prior
        return False

WS_LIFECYCLE_ATTRS = {
    "ws_meta:id": ("text", "one"),
    "ws_meta:label": ("text", "one"),
    "ws_meta:archived": ("bool", "one"),
    "ws_meta:archived_at": ("text", "one"),
    "ws_meta:deleted": ("bool", "one"),
    "ws_meta:deleted_at": ("text", "one"),
    "ws_meta:lifecycle_state": ("text", "one"),
    "ws_meta:lifecycle_epoch": ("int", "one"),
    "ws_meta:lifecycle_host": ("text", "one"),
}


def ensure_ws_lifecycle_domains(conn) -> None:
    """Idempotently register workspace lifecycle attrs on one store conn."""
    for name, (vt, card) in WS_LIFECYCLE_ATTRS.items():
        conn.execute(
            "INSERT OR IGNORE INTO attr (name, value_type, cardinality, doc)"
            " VALUES (?, ?, ?, ?)",
            (name, vt, card, "klanker workspace lifecycle"))


def lifecycle_entity(ws_id: str) -> str:
    return f"ws:{ws_id}"


def _next_seq(conn, origin: str) -> int:
    from agents_wire.hlc import next_seq

    return next_seq(conn, origin)


def _fresh_ord(conn, node: str) -> str:
    from agents_wire.hlc import fresh_ord

    return fresh_ord(conn, node)


def _node(host=None) -> str:
    try:
        if host is not None:
            hid = str(host.host_id() or "").strip()
            if hid:
                return hid
    except Exception:  # noqa: BLE001
        pass
    try:
        from agents_workspace import Host

        return str(Host.from_env().host_id() or "local")
    except Exception:  # noqa: BLE001
        return "local"


def write_workspace_lifecycle(
    ws_dir: str | Path,
    ws_id: str,
    *,
    label: str = "",
    archived: bool,
    archived_at: str = "",
    deleted: bool = False,
    deleted_at: str = "",
    lifecycle_state: str = "",
    lifecycle_epoch=None,
    node: str = "",
) -> bool:
    """Write one syncable lifecycle state, or raise the store/ingest error.

    The state machine is ``active | archived | deleted``. Legacy callers can
    still pass only ``archived``; deletion is terminal for passive sync and
    carries both a timestamp and a monotonic per-row lifecycle epoch.
    """
    from agents_store import connect
    from agents_store.ingest import ingest

    state = str(lifecycle_state or "").strip().lower()
    if state and state not in ("active", "archived", "deleted"):
        raise ValueError("workspace lifecycle_state must be active, archived, or deleted")
    deleted = bool(deleted) or state == "deleted"
    if not state:
        state = "deleted" if deleted else ("archived" if archived else "active")
    if state == "archived":
        archived = True
    elif state == "active":
        archived = False
        deleted = False

    ws_dir = Path(ws_dir)
    conn = connect(ws_dir / "store.db", check_same_thread=False)
    try:
        ensure_ws_lifecycle_domains(conn)
        node = node or _node()
        origin = f"proj@{node}:ws:{ws_id}"
        entity = lifecycle_entity(ws_id)
        now = datetime.now(timezone.utc).isoformat()
        stamp = archived_at or (now if archived else "")
        deleted_stamp = deleted_at or (now if deleted else "")
        try:
            prior = conn.execute(
                "SELECT v FROM v_current WHERE e = ? AND a = 'ws_meta:lifecycle_epoch'",
                (entity,)).fetchone()
            prior_epoch = int(str(prior[0] or 0)) if prior else 0
        except Exception:  # noqa: BLE001 - absent/unreadable epoch starts at zero
            prior_epoch = 0
        try:
            epoch = int(lifecycle_epoch if lifecycle_epoch is not None else time.time_ns())
        except (TypeError, ValueError):
            epoch = int(time.time_ns())
        epoch = max(epoch, prior_epoch + 1)
        datoms = [
            (entity, "ws_meta:id", str(ws_id), True),
            (entity, "ws_meta:label", str(label or ws_id), True),
            (entity, "ws_meta:archived", "true" if archived else "false", True),
            (entity, "ws_meta:archived_at", stamp, True),
            (entity, "ws_meta:deleted", "true" if deleted else "false", True),
            (entity, "ws_meta:deleted_at", deleted_stamp, True),
            (entity, "ws_meta:lifecycle_state", state, True),
            (entity, "ws_meta:lifecycle_epoch", str(epoch), True),
            (entity, "ws_meta:lifecycle_host", node, True),
        ]
        res = ingest(conn, origin, _next_seq(conn, origin), _fresh_ord(conn, node), datoms)
        refused = int(getattr(res, "refused", 0) or 0)
        if refused:
            raise ValueError(f"workspace lifecycle write refused {refused} datoms")
        return bool(getattr(res, "applied", 0) or getattr(res, "dupes", 0))
    finally:
        conn.close()


def read_workspace_lifecycle(conn, ws_id: str) -> dict:
    """Current lifecycle projection for ``ws_id`` (empty when absent)."""
    entity = lifecycle_entity(ws_id)
    try:
        cur = conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'ws_meta:%'",
            (entity,))
        out = {}
        for a, v in cur.fetchall():
            key = a.split(":", 1)[1]
            out[key] = v
        if out and not out.get("lifecycle_state"):
            if str(out.get("deleted") or "").lower() == "true":
                out["lifecycle_state"] = "deleted"
            elif str(out.get("archived") or "").lower() == "true":
                out["lifecycle_state"] = "archived"
            else:
                out["lifecycle_state"] = "active"
        return out
    except Exception:  # noqa: BLE001 - older stores/projections read as absent
        return {}


def workspace_lifecycle_ord(conn, ws_id: str) -> str:
    """Newest lifecycle datom ord for conflict resolution across copies."""
    entity = lifecycle_entity(ws_id)
    try:
        row = conn.execute(
            "SELECT MAX(ord) FROM datom WHERE e = ? AND a LIKE 'ws_meta:%'",
            (entity,)).fetchone()
        return str(row[0] or "") if row else ""
    except Exception:  # noqa: BLE001
        return ""


def read_workspace_lifecycle_file(ws_dir: str | Path, ws_id: str) -> tuple[dict, str]:
    """Read ``(state, ord)`` from one workspace dir without mutating it."""
    store = Path(ws_dir) / "store.db"
    if not store.is_file():
        return {}, ""
    from agents_store import connect

    conn = connect(store, check_same_thread=False)
    try:
        state = read_workspace_lifecycle(conn, ws_id)
        return state, workspace_lifecycle_ord(conn, ws_id)
    finally:
        conn.close()


def _read_meta(ws_dir: Path) -> dict:
    try:
        row = json.loads((ws_dir / "workspace.json").read_text(encoding="utf-8"))
        return row if isinstance(row, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


_QUIESCE_JOIN_TIMEOUT_SEC = 0.2


def _let_go(folder: Path, ws_id: str) -> None:
    """Close everything Klanker itself holds open in a folder that will move:
    pooled read connections, resting turn processes and sync workers."""
    _quiesce_workspace_workers(ws_id)
    try:
        from .warm_worker import POOL

        POOL.close_workspace(ws_id)
    except Exception:  # noqa: BLE001 - the move itself decides
        log.debug("resting workers of %s not closed", ws_id, exc_info=True)
    try:
        from .store_pool import close_under

        close_under(folder)
    except Exception:  # noqa: BLE001 - the move itself decides
        log.debug("read handles of %s not closed", ws_id, exc_info=True)


def _quiesce_workspace_workers(ws_id: str) -> None:
    """Close live sync workers for one workspace before its directory moves.

    Windows cannot move a directory whose store.db is held open. Closing the
    workers is safe because sync desired-state reconciliation recreates them
    at the active or archived path on the next tick. Worker close can wait on
    a drain already holding the worker DB lock, so the close signal runs on a
    daemon thread and the lifecycle path waits only briefly for it.
    """
    try:
        from .wssync import _runtime

        rt = _runtime()
        retire = getattr(rt, "retire_workspace_workers", None) if rt is not None else None
        if not callable(retire):
            return
    except Exception:  # noqa: BLE001 - physical lifecycle stays authoritative
        log.debug("workspace lifecycle worker quiesce skipped", exc_info=True)
        return

    def _retire() -> None:
        try:
            retire(str(ws_id))
        except Exception:  # noqa: BLE001 - physical lifecycle stays authoritative
            log.debug("workspace lifecycle worker retire failed", exc_info=True)

    try:
        thread = threading.Thread(
            target=_retire,
            name=f"klanker-lifecycle-quiesce-{ws_id}",
            daemon=True,
        )
        thread.start()
    except Exception:  # noqa: BLE001 - thread creation must never block lifecycle
        log.debug("workspace lifecycle worker quiesce could not start", exc_info=True)
        return
    thread.join(_QUIESCE_JOIN_TIMEOUT_SEC)
    if thread.is_alive():
        log.debug("ws %s: worker quiesce still closing after bounded wait", ws_id)


def _drain_workspace_workers(ws_id: str) -> None:
    """Best-effort immediate drain after a lifecycle write.

    The periodic sync tick remains the correctness backstop; this merely
    closes the archive/move race in the common serve process.
    """
    try:
        from .wssync import _runtime, _try_drain

        rt = _runtime()
        if rt is None:
            return
        hub_workers = getattr(rt, "_hub_workers", {}) or {}
        client_workers = getattr(rt, "_client_workers", {}) or {}
        lock = getattr(rt, "_lock", None)

        def _snapshot():
            workers = []
            workers.extend(
                w for key, w in list(hub_workers.items())
                if isinstance(key, tuple) and key and key[0] == ws_id)
            for rows in list(client_workers.values()):
                workers.extend(w for w in list(rows or ()) if getattr(w, "ws_id", None) == ws_id)
            return workers

        if lock is not None:
            with lock:  # runtime-internal drain hook; no frame mutation
                workers = _snapshot()
        else:
            workers = _snapshot()
        for worker in workers:
            _try_drain(worker)
    except Exception:  # noqa: BLE001 - lifecycle write already landed
        log.debug("workspace lifecycle drain skipped", exc_info=True)


def _schedule_drain_workspace_workers(ws_id: str):
    """Start the best-effort lifecycle drain without blocking HTTP lifecycle hooks."""
    try:
        thread = threading.Thread(
            target=_drain_workspace_workers,
            args=(ws_id,),
            name=f"klanker-lifecycle-drain-{ws_id}",
            daemon=True,
        )
        thread.start()
        return thread
    except Exception:  # noqa: BLE001 - lifecycle write already landed
        log.debug("workspace lifecycle drain could not start", exc_info=True)
        return None


def _synced_or_shared(meta: dict) -> bool:
    return str((meta or {}).get("sync_policy") or "local") in ("synced", "shared")


def _write_user_catalog_state(host, ws_id: str, status: str, *, node: str) -> None:
    """Persist the owner user-plane catalog lifecycle row for this transition."""
    from .ownership import restore_user_workspace, tombstone_user_workspace

    user = host.ensure_owner_user()
    if status == "active":
        restore_user_workspace(host, user.id, ws_id, node=node)
    else:
        tombstone_user_workspace(host, user.id, ws_id, status=status, node=node)


def _write_transition_truth(host, root: Path, ws_id: str, meta: dict, *,
                            state: str, archived: bool, deleted: bool) -> None:
    """Write both durable lifecycle planes before the physical mutation."""
    node = _node(host)
    write_workspace_lifecycle(
        root,
        ws_id,
        label=str(meta.get("label") or ws_id),
        archived=archived,
        deleted=deleted,
        lifecycle_state=state,
        node=node,
    )
    _write_user_catalog_state(host, ws_id, state, node=node)
    _schedule_drain_workspace_workers(ws_id)


def _write_transition_best_effort(host, root: Path, ws_id: str, meta: dict, *,
                                  state: str, archived: bool, deleted: bool,
                                  action: str) -> None:
    try:
        _write_transition_truth(
            host, root, ws_id, meta,
            state=state, archived=archived, deleted=deleted)
    except Exception:
        if _synced_or_shared(meta):
            raise  # never mutate a synced/shared workspace without convergence truth
        log.warning("ws %s: lifecycle %s truth failed", ws_id, action, exc_info=True)


# Archive, delete and restore write the new state first and move the folder
# second. The sync timer applies that same state, so it has to wait until the
# move is done, or the folder is gone in the middle of the operation.
LIFECYCLE_LOCK = threading.RLock()


def _one_at_a_time(fn):
    @functools.wraps(fn)
    def locked(*args, **kwargs):
        with LIFECYCLE_LOCK:
            return fn(*args, **kwargs)
    return locked


def install_workspace_lifecycle_hooks() -> bool:
    """Wrap Host delete/purge/restore in this serve process.

    agents-workspace owns the physical move; klanker owns the syncable truth.
    Soft archive, hard delete, archive purge, and restore all write the
    workspace-store lifecycle row plus the owner user-catalog row before the
    directory mutation. Synced/shared workspaces fail closed when either
    durable truth write fails.
    """
    try:
        from agents_workspace import Host
    except ImportError:
        return False
    original_delete = Host.delete
    original_restore = getattr(Host, "restore_workspace", None)
    original_purge = getattr(Host, "purge_archived_workspace", None)

    if not getattr(Host.delete, "_klanker_ws_lifecycle", False):
        @_one_at_a_time
        def delete_with_lifecycle(self, ws_id: str, *, hard: bool = False, env=None):
            if not lifecycle_writes_suppressed():
                root = self._workspaces_dir(env) / ws_id  # suite path contract
                meta = _read_meta(root)
                state = "deleted" if hard else "archived"
                _write_transition_best_effort(
                    self, root, ws_id, meta,
                    state=state,
                    archived=not hard,
                    deleted=hard,
                    action="delete" if hard else "archive")
            _let_go(self._workspaces_dir(env) / ws_id, ws_id)
            return original_delete(self, ws_id, hard=hard, env=env)

        delete_with_lifecycle._klanker_ws_lifecycle = True  # type: ignore[attr-defined]
        Host.delete = delete_with_lifecycle

    if callable(original_restore) and not getattr(original_restore, "_klanker_ws_lifecycle", False):
        @_one_at_a_time
        def restore_with_lifecycle(self, archive_id: str, *, env=None):
            target = self._archive_target(archive_id, env=env)
            meta = _read_meta(target)
            ws_id = str(meta.get("id") or archive_id.rsplit("-", 1)[0])
            if not lifecycle_writes_suppressed():
                _write_transition_best_effort(
                    self, target, ws_id, meta,
                    state="active", archived=False, deleted=False,
                    action="restore")
            _let_go(target, ws_id)
            return original_restore(self, archive_id, env=env)

        restore_with_lifecycle._klanker_ws_lifecycle = True  # type: ignore[attr-defined]
        Host.restore_workspace = restore_with_lifecycle

    if callable(original_purge) and not getattr(original_purge, "_klanker_ws_lifecycle", False):
        @_one_at_a_time
        def purge_with_lifecycle(self, archive_id: str, *, env=None):
            target = self._archive_target(archive_id, env=env)
            meta = _read_meta(target)
            ws_id = str(meta.get("id") or archive_id.rsplit("-", 1)[0])
            if not lifecycle_writes_suppressed():
                _write_transition_best_effort(
                    self, target, ws_id, meta,
                    state="deleted", archived=True, deleted=True,
                    action="purge")
            _let_go(target, ws_id)
            return original_purge(self, archive_id, env=env)

        purge_with_lifecycle._klanker_ws_lifecycle = True  # type: ignore[attr-defined]
        Host.purge_archived_workspace = purge_with_lifecycle
    return True
