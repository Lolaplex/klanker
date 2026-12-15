"""Workspace archive lifecycle datoms (klanker#268).

The lifecycle record lives in the workspace's own synced store on entity
``ws:<id>``.  Archive writes happen before the directory moves into
``.trash``; restore writes happen before it moves back, so the same op log
carries the transition in both directions.  This module owns its attr
registration helper deliberately — no edit to ``store_domains.py`` is
needed while parallel phases touch that registry.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import logging
from pathlib import Path
import threading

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
    node: str = "",
) -> bool:
    """Write one syncable lifecycle state, or raise the store/ingest error.

    ``archived_at`` is meaningful only for archive transitions; restore keeps
    the field empty rather than inventing a second timestamp facet.
    """
    from agents_store import connect
    from agents_store.ingest import ingest

    ws_dir = Path(ws_dir)
    conn = connect(ws_dir / "store.db", check_same_thread=False)
    try:
        ensure_ws_lifecycle_domains(conn)
        node = node or _node()
        origin = f"proj@{node}:ws:{ws_id}"
        entity = lifecycle_entity(ws_id)
        stamp = archived_at or (datetime.now(timezone.utc).isoformat() if archived else "")
        datoms = [
            (entity, "ws_meta:id", str(ws_id), True),
            (entity, "ws_meta:label", str(label or ws_id), True),
            (entity, "ws_meta:archived", "true" if archived else "false", True),
            (entity, "ws_meta:archived_at", stamp, True),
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
        return out
    except Exception:  # noqa: BLE001 - older stores/projections read as absent
        return {}


def _read_meta(ws_dir: Path) -> dict:
    try:
        row = json.loads((ws_dir / "workspace.json").read_text(encoding="utf-8"))
        return row if isinstance(row, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _quiesce_workspace_workers(ws_id: str) -> None:
    """Close live sync workers for one workspace before its directory moves.

    Windows cannot move a directory whose store.db is held open. Closing the
    workers is safe because sync desired-state reconciliation recreates them
    at the active or archived path on the next tick.
    """
    try:
        from .wssync import _runtime

        rt = _runtime()
        if rt is not None:
            rt.retire_workspace_workers(ws_id)
    except Exception:  # noqa: BLE001 - physical lifecycle stays authoritative
        log.debug("workspace lifecycle worker quiesce skipped", exc_info=True)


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
        workers = []
        with rt._lock:  # runtime-internal drain hook; no frame mutation
            workers.extend(w for key, w in rt._hub_workers.items() if key[0] == ws_id)
            for rows in rt._client_workers.values():
                workers.extend(w for w in rows if w.ws_id == ws_id)
        for worker in workers:
            _try_drain(worker)
    except Exception:  # noqa: BLE001 - lifecycle write already landed
        log.debug("workspace lifecycle drain skipped", exc_info=True)


def install_workspace_lifecycle_hooks() -> bool:
    """Wrap Host delete/restore in this serve process.

    agents-workspace owns the physical move; klanker owns the syncable truth.
    The wrapper never suppresses the original error and never blocks a hard
    delete — only the default archive/restore lifecycle gains datoms.
    """
    try:
        from agents_workspace import Host
    except ImportError:
        return False
    if getattr(Host.delete, "_klanker_ws_lifecycle", False):
        return True
    original_delete = Host.delete
    original_restore = getattr(Host, "restore_workspace", None)

    def delete_with_lifecycle(self, ws_id: str, *, hard: bool = False, env=None):
        if not hard and not lifecycle_writes_suppressed():
            root = self._workspaces_dir(env) / ws_id  # suite path contract
            meta = _read_meta(root)
            try:
                write_workspace_lifecycle(
                    root,
                    ws_id,
                    label=str(meta.get("label") or ws_id),
                    archived=True,
                    node=_node(self),
                )
                _drain_workspace_workers(ws_id)
            except Exception:
                if str(meta.get("sync_policy") or "local") in ("synced", "shared"):
                    raise  # never archive a synced workspace without its convergence truth
                log.warning("ws %s: lifecycle archive datom failed", ws_id, exc_info=True)
        if not hard:
            _quiesce_workspace_workers(ws_id)
        return original_delete(self, ws_id, hard=hard, env=env)

    delete_with_lifecycle._klanker_ws_lifecycle = True  # type: ignore[attr-defined]
    Host.delete = delete_with_lifecycle

    if callable(original_restore) and not getattr(original_restore, "_klanker_ws_lifecycle", False):
        def restore_with_lifecycle(self, archive_id: str, *, env=None):
            target = self._archive_target(archive_id, env=env)
            meta = _read_meta(target)
            ws_id = str(meta.get("id") or archive_id.rsplit("-", 1)[0])
            if not lifecycle_writes_suppressed():
                try:
                    write_workspace_lifecycle(
                        target,
                        ws_id,
                        label=str(meta.get("label") or ws_id),
                        archived=False,
                        archived_at="",
                        node=_node(self),
                    )
                    _drain_workspace_workers(ws_id)
                except Exception:
                    if str(meta.get("sync_policy") or "local") in ("synced", "shared"):
                        raise  # restore of a synced workspace must carry convergence truth
                    log.warning("ws %s: lifecycle restore datom failed", ws_id, exc_info=True)
            _quiesce_workspace_workers(ws_id)
            return original_restore(self, archive_id, env=env)

        restore_with_lifecycle._klanker_ws_lifecycle = True  # type: ignore[attr-defined]
        Host.restore_workspace = restore_with_lifecycle
    return True
