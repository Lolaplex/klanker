"""abi/v1 workspace state storage — file-backed local lanes + store.db datoms.

``local-ui`` state is a workspace-local JSON projection under the never-synced
``<ws>/.local/`` dir (any dotted path part fails ``agents_sync.is_path_safe``;
the dir also sits outside the registered sync-domain allowlist).  ``host-only``
state is a small control-plane KV under the host run domain.  Both file lanes
use atomic rename writes.  ``synced-store`` state is a ``state:<scope>/<key>``
datom projection in ``<ws>/store.db`` — the same ingest op-log lane as
``map:*``/``session:*`` — so per-user chrome travels to every share peer under
``workspace.json`` ``sync_policy`` and merges last-writer-wins on the datom
ord (the stored ``state:rev`` int is a per-key optimistic-concurrency cursor,
not a global clock).

Chrome-state taxonomy (maintainer ruling): the **key prefix** declares the
distribution class.  ``dev:*`` keys are bound to ``local-ui`` — physical
layout (window/panel geometry, widths, overlay bounds) is per-device because
monitors differ; declaring ``dev:*`` on any other class is ``invalid_request``.
Every other key prefix keeps the caller-declared class; the shell writes its
per-user rows (selections, drafts, read-cursors, prefs, coachmarks) on
``synced-store`` so they follow the user across devices.

Storage-class enforcement consults ``agents_workspace.domain_storage_class``
for namespace → class.  A ``<ns>:<rest>`` state key names a namespace; when
that namespace is a known workspace/host domain its bound class is
authoritative — ``ui:*``/``plugins:*`` are ``synced-store``, ``blobs:*`` is
``local-ui``, and every unlisted domain namespace fails closed to
``host-only``.  Declaring a different class for a bound namespace is an
``invalid_request`` — synced content can never be relabeled local and
host-only namespaces can never be laundered into a wire/sync-eligible lane.
Namespaces that are not domain names (``map:``, ``board:``, …) are state-level
prefixes and keep the declared class — except the ``dev:`` prefix binding
above.

The ``<ws>/ui/`` collision: ``domain_storage_class("ui")`` binds the ``ui``
domain to ``synced-store``, so the local-ui JSON pile moved out of it —
``ui/workspace-state.json`` → ``.local/workspace-state.json`` and
``plugins/<id>/state.json`` → ``.local/plugins/<id>/state.json``.  Reads
lazily rename a legacy file forward on first access; nothing ever writes the
legacy paths again.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from agents_workspace import DIR_DOMAINS, FILE_DOMAINS, domain_storage_class

from .errors import VerbError
from .events import deepcopy_json

_STORAGE_CLASSES = {"local-ui", "synced-store", "host-only"}
_PLUGIN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")

# State-level key prefixes with a bound class (not workspace domains — those
# bind through ``domain_storage_class`` below).  ``dev:`` is the per-device
# lane of the chrome-state taxonomy: physical-layout keys stay on the local
# pile and can never be labeled into a wire/sync-eligible lane.
_PREFIX_BOUND_CLASSES = {"dev": "local-ui"}

# ``<ws>/.local/`` — the never-synced workspace-local state dir.  A dotted
# first path part fails ``agents_sync.domains.is_path_safe`` outright, and it
# is outside the registered file-sync domain allowlist, so the pile is
# per-device by construction, not by convention.
LOCAL_DIR_NAME = ".local"

# synced-store datom projection: entity ``state:<scope>/<key>`` with attrs
# registered in ``klanker.store_domains.STATE_ATTRS``.  ``scope`` is
# ``"workspace"`` or a plugin id; the ``/`` separator is safe because plugin
# ids may not contain it and the entity name is never parsed back — reads go
# through the ``state:scope``/``state:key`` attrs.
SYNCED_ENTITY_PREFIX = "state:"
SYNCED_WORKSPACE_SCOPE = "workspace"

# Namespaces that name real workspace/host domains and therefore have a bound
# storage class.  Unlisted entries resolve to ``host-only`` through the
# fail-closed ``domain_storage_class`` seam; namespaces outside this set are
# state-level prefixes (``map:``, ``board:``…) that keep the declared class.
_DOMAIN_NAMESPACES = frozenset(
    set(DIR_DOMAINS)
    | set(FILE_DOMAINS)
    | {
        # host infra names that can legitimately appear as a state namespace
        "keys",
        "secrets",
        "run",
        "cache",
        "logs",
        "clients",
        "providers",
        "agents",
        "users",
        "host_paths",
        "identity",
        "vault",
        "pairing",
        "hubs",
    }
)


def state_key_namespace(key: str) -> str | None:
    """The ``<ns>:`` prefix of a state key, or ``None`` for unnamespaced keys."""
    return key.split(":", 1)[0] if ":" in key else None


def namespace_bound_class(namespace: str) -> str | None:
    """The storage class a domain namespace is bound to, else ``None``.

    Consults ``agents_workspace.domain_storage_class`` so klanker never
    duplicates the table.  Domain namespaces bind through it; the ``dev:``
    state-level prefix binds ``local-ui`` via ``_PREFIX_BOUND_CLASSES``;
    every other state-level prefix returns ``None`` and follows the
    caller-declared class.
    """
    if namespace in _PREFIX_BOUND_CLASSES:
        return _PREFIX_BOUND_CLASSES[namespace]
    if namespace is None or namespace not in _DOMAIN_NAMESPACES:
        return None
    return domain_storage_class(namespace)


def check_namespace_class(storage_class: str, key: str) -> None:
    """Reject a declared class that contradicts the key's bound namespace."""
    namespace = state_key_namespace(key)
    bound = namespace_bound_class(namespace)
    if bound is not None and bound != storage_class:
        raise VerbError(
            "invalid_request",
            f"state namespace {namespace!r} is bound to storage class {bound!r}",
            {"namespace": namespace, "bound_storage_class": bound, "declared_storage_class": storage_class},
        )


def _atomic_write_json(path: Path, obj: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}-{threading.get_ident()}")
    data = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _read_json_object(path: Path) -> dict[str, Any]:
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"keys": {}}
    except (OSError, json.JSONDecodeError) as exc:
        raise VerbError("internal", f"state file is unreadable: {path}", {"path": str(path)}) from exc
    if not isinstance(obj, dict) or not isinstance(obj.get("keys"), dict):
        raise VerbError("internal", f"state file has invalid shape: {path}", {"path": str(path)})
    return obj


@contextmanager
def _exclusive_file_lock(path: Path, timeout: float = 5.0) -> Iterator[None]:
    """Small create-exclusive cross-process lock for read/revision/write cycles."""
    lock_path = path.with_name(path.name + ".lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + timeout
    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, str(os.getpid()).encode("ascii"))
            finally:
                os.close(fd)
            break
        except FileExistsError:
            try:
                age = time.time() - lock_path.stat().st_mtime
            except OSError:
                age = 0.0
            if age > 30.0:
                try:
                    lock_path.unlink()
                except OSError:
                    pass
                continue
            if time.monotonic() >= deadline:
                raise TimeoutError(f"state lock busy: {lock_path.name}")
            time.sleep(0.05)
    try:
        yield
    finally:
        try:
            lock_path.unlink()
        except OSError:
            pass


def synced_entity(scope: str, key: str) -> str:
    """The ``state:<scope>/<key>`` entity id for one synced-store row."""
    return f"{SYNCED_ENTITY_PREFIX}{scope}/{key}"


def _synced_scope(plugin_id: str | None) -> str:
    return plugin_id or SYNCED_WORKSPACE_SCOPE


def synced_entity_row(conn: sqlite3.Connection, entity: str) -> dict[str, Any] | None:
    """Read one ``state:<scope>/<key>`` entity's current row, or ``None``.

    Returns ``{scope, key, rev, value}`` plus ``deleted: True`` when the
    tombstone attr is current — tombstoned entities stay readable so a
    ``state.del`` projection can propagate removals, while ``state.get``
    treats them as absent.
    """
    rows = {
        str(a): v
        for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'state:%'",
            (entity,),
        )
    }
    if not rows:
        return None
    key = rows.get("state:key")
    scope = rows.get("state:scope")
    if not isinstance(key, str) or not isinstance(scope, str):
        return None
    deleted = rows.get("state:deleted") == "true"
    row: dict[str, Any] = {
        "scope": scope,
        "key": key,
        "rev": int(rows.get("state:rev") or 0),
        "value": None,
        "deleted": deleted,
    }
    if not deleted:
        raw = rows.get("state:value")
        try:
            row["value"] = json.loads(raw) if raw is not None else None
        except (TypeError, ValueError):
            row["value"] = raw
    return row


def synced_scope_rows(conn: sqlite3.Connection) -> dict[str, dict[str, dict[str, Any]]]:
    """All live synced-store rows grouped ``{scope: {key: {rev, value}}}``.

    Tombstoned entities are skipped — the baseline carries live truth; a
    removal surfaces through the delta lane, not the recompute.
    """
    out: dict[str, dict[str, dict[str, Any]]] = {}
    entities = [
        str(e)
        for (e,) in conn.execute(
            "SELECT DISTINCT e FROM v_current WHERE e LIKE 'state:%'"
        )
    ]
    for entity in entities:
        if "/" not in entity[len(SYNCED_ENTITY_PREFIX):]:
            continue
        row = synced_entity_row(conn, entity)
        if row is None or row["deleted"]:
            continue
        out.setdefault(row["scope"], {})[row["key"]] = {
            "rev": int(row["rev"]),
            "value": deepcopy_json(row["value"]),
        }
    return out


def _scope_rows_of(db: Path) -> dict[str, dict[str, dict[str, Any]]]:
    """Rows of one store file. An unreadable one has none."""
    if not db.is_file():
        return {}
    try:
        from agents_store.db import connect as store_connect

        conn = store_connect(db)
        try:
            return synced_scope_rows(conn)
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - an unreadable store loses its synced rows, never the baseline
        return {}


def _personal_rows(workspace) -> dict[str, dict[str, dict[str, Any]]]:
    """What the plugins of the person saved, for a workspace of their own."""
    from . import plugin_home

    home = plugin_home.homes(workspace)[0]
    if home.scope != "user":
        return {}
    mine = plugin_home.listing(home)
    return {scope: keys for scope, keys in _scope_rows_of(home.base / "store.db").items() if scope in mine}


def copy_scope(source: Path, target: Path, scope: str) -> None:
    """Take along what a plugin saved. What is there already stays."""
    rows = _scope_rows_of(source).get(scope) or {}
    if not rows:
        return
    from agents_store import ingest as store_ingest
    from agents_store.db import connect as store_connect

    from ..msgsync import _fresh_ord, actor, local_node_id, next_seq
    from ..store_domains import ensure_domains

    conn = store_connect(target)
    try:
        ensure_domains(conn)
        node = local_node_id()
        for key, row in rows.items():
            entity = synced_entity(scope, key)
            if synced_entity_row(conn, entity) is not None:
                continue
            origin = actor("state", node, f"{scope}/{key}")
            store_ingest.ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), [
                (entity, "state:scope", scope, True),
                (entity, "state:key", key, True),
                (entity, "state:value", json.dumps(row["value"], separators=(",", ":"), sort_keys=True), True),
                (entity, "state:rev", "1", True),
            ])
        conn.commit()
    finally:
        conn.close()


class StateStore:
    def __init__(self, host, on_write: Callable[..., None] | None = None):
        self.host = host
        # ``on_write(workspace_id, storage_class, key, plugin_id, rev, value)``
        # fires after every committed write; the dispatcher uses it to project
        # local-ui and synced-store mutations onto the ``ui-state`` stream
        # topic (host-only never crosses the wire, not even as an event).
        self._on_write = on_write
        self._locks: dict[Path, threading.RLock] = {}
        self._locks_lock = threading.Lock()
        # Lazily opened ``<ws>/store.db`` connections for the synced-store
        # lane.  The op-log ingest owns its own BEGIN IMMEDIATE transaction;
        # the lock below serializes in-process read-rev/write cycles.
        self._store_conns: dict[Path, sqlite3.Connection] = {}

    def close(self) -> None:
        with self._locks_lock:
            conns = list(self._store_conns.values())
            self._store_conns.clear()
        for conn in conns:
            try:
                conn.close()
            except Exception:  # noqa: BLE001 - closing is best-effort
                pass

    def _lock(self, path: Path) -> threading.RLock:
        key = path.resolve(strict=False)
        with self._locks_lock:
            lock = self._locks.get(key)
            if lock is None:
                lock = threading.RLock()
                self._locks[key] = lock
            return lock

    @contextmanager
    def _locked(self, path: Path) -> Iterator[None]:
        """Serialize revision check/write in-process and across host processes."""
        lock = self._lock(path)
        with lock:
            try:
                with _exclusive_file_lock(path):
                    yield
            except TimeoutError as exc:
                raise VerbError("timeout", "state storage lock timed out", {"path": str(path)}) from exc

    @staticmethod
    def validate_params(params: dict[str, Any]) -> tuple[str, str, str | None]:
        storage_class = params.get("storage_class")
        key = params.get("key")
        plugin_id = params.get("plugin_id")
        if storage_class not in _STORAGE_CLASSES:
            raise VerbError("invalid_request", "state storage_class must be local-ui, synced-store, or host-only")
        if not isinstance(key, str) or not key:
            raise VerbError("invalid_request", "state key must be a non-empty string")
        if plugin_id is not None and not isinstance(plugin_id, str):
            raise VerbError("invalid_request", "state plugin_id must be a string")
        if plugin_id is not None and plugin_id and not _PLUGIN_ID_RE.match(plugin_id):
            raise VerbError("invalid_request", "state plugin_id contains unsafe path characters")
        check_namespace_class(storage_class, key)
        return storage_class, key, plugin_id

    def path_for(self, workspace, storage_class: str, plugin_id: str | None) -> Path:
        if storage_class == "host-only":
            return Path(self.host.run) / "abi-host-only-state.json"
        if storage_class == "synced-store":
            return Path(workspace.dir) / "store.db"
        if storage_class != "local-ui":
            raise VerbError(
                "missing_capability",
                f"unknown storage class: {storage_class}",
                {"storage_class": storage_class},
            )
        if plugin_id:
            safe = plugin_id.replace("/", "_").replace("\\", "_")
            return Path(workspace.dir) / LOCAL_DIR_NAME / "plugins" / safe / "state.json"
        return Path(workspace.dir) / LOCAL_DIR_NAME / "workspace-state.json"

    @staticmethod
    def _legacy_path_for(workspace, plugin_id: str | None) -> Path | None:
        """The pre-relocation local-ui path a lazy migration reads forward."""
        if plugin_id:
            safe = plugin_id.replace("/", "_").replace("\\", "_")
            return Path(workspace.dir) / "plugins" / safe / "state.json"
        return Path(workspace.dir) / "ui" / "workspace-state.json"

    def _load(self, path: Path, legacy_path: Path | None = None) -> dict[str, Any]:
        """Read the JSON pile, migrating a pre-``.local/`` file forward.

        The rename is atomic on the same filesystem and happens under the
        caller's file lock, so a concurrent reader/writer can never observe
        a torn state file.  A failed rename falls back to reading the legacy
        file — the next successful save consolidates onto the new path.
        """
        if legacy_path is not None and not path.is_file() and legacy_path.is_file():
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                os.replace(legacy_path, path)
            except OSError:
                return _read_json_object(legacy_path)
        return _read_json_object(path)

    # ------------------------------------------------------------------
    # synced-store: ``state:<scope>/<key>`` datoms in ``<ws>/store.db``
    # (same ingest op-log lane as map:*/session:* — ops drain to share
    # peers verbatim and merge LWW on the datom ord).

    def _synced_db_path(self, workspace, plugin_id: str | None = None) -> Path:
        """What a plugin saves lies with the plugin: with the person, or in
        the workspace it was put into."""
        if plugin_id:
            from . import plugin_home

            found = plugin_home.find(workspace, plugin_id)
            if found is not None and found[0].scope == "user":
                return found[0].base / "store.db"
        return Path(workspace.dir) / "store.db"

    def _synced_conn(self, db: Path) -> sqlite3.Connection:
        key = db.resolve(strict=False)
        conn = self._store_conns.get(key)
        if conn is None:
            from agents_store.db import connect as store_connect

            from ..store_domains import ensure_domains

            conn = store_connect(db, check_same_thread=False)
            ensure_domains(conn)
            self._store_conns[key] = conn
        return conn

    def _synced_get_row(self, conn: sqlite3.Connection, scope: str, key: str) -> dict[str, Any] | None:
        row = synced_entity_row(conn, synced_entity(scope, key))
        if row is None or row["deleted"]:
            return None
        return row

    def _synced_read(self, workspace, key: str, plugin_id: str | None) -> dict[str, Any]:
        scope = _synced_scope(plugin_id)
        db = self._synced_db_path(workspace, plugin_id)
        conn = self._synced_conn(db)
        with self._lock(db):
            row = self._synced_get_row(conn, scope, key)
        if row is None:
            raise VerbError("not_found", "state key not found", {"key": key, "storage_class": "synced-store"})
        return {"key": key, "rev": int(row["rev"]), "value": deepcopy_json(row["value"])}

    def _synced_write(
        self,
        workspace,
        key: str,
        plugin_id: str | None,
        *,
        expected_rev: int | None,
        mutate_row: Callable[[dict[str, Any] | None], Any],
    ) -> dict[str, Any]:
        """BEGIN IMMEDIATE read → rev-check → ingest for one synced write.

        ``mutate_row(current_row_or_None)`` returns the new value (or raises
        ``not_found``/``invalid_request``); the rev check, datom build, and
        ingest ride one transaction so a concurrent remote ingest can never
        interleave between the rev check and the append.
        """
        from agents_store import ingest as store_ingest

        from ..msgsync import _fresh_ord, actor, local_node_id, next_seq

        scope = _synced_scope(plugin_id)
        entity = synced_entity(scope, key)
        db = self._synced_db_path(workspace, plugin_id)
        conn = self._synced_conn(db)
        with self._lock(db):
            conn.execute("BEGIN IMMEDIATE")
            row: dict[str, Any] | None = None
            try:
                current = synced_entity_row(conn, entity)
                current_rev = int(current["rev"]) if current and not current["deleted"] else 0
                if expected_rev is not None and expected_rev != current_rev:
                    raise VerbError(
                        "conflict",
                        "expected_rev does not match current state revision",
                        {
                            "key": key,
                            "storage_class": "synced-store",
                            "expected_rev": expected_rev,
                            "actual_rev": current_rev,
                        },
                    )
                new_value = mutate_row(current if current and not current["deleted"] else None)
                new_rev = current_rev + 1
                datoms: list[tuple] = [
                    (entity, "state:scope", scope, True),
                    (entity, "state:key", key, True),
                    (entity, "state:value", json.dumps(new_value, separators=(",", ":"), sort_keys=True), True),
                    (entity, "state:rev", str(new_rev), True),
                ]
                if current is not None and current["deleted"]:
                    datoms.append((entity, "state:deleted", "false", True))
                node = local_node_id()
                origin = actor("state", node, f"{scope}/{key}")
                result = store_ingest.ingest(
                    conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), datoms
                )
                if result.refused:
                    raise VerbError(
                        "internal",
                        "synced-store datoms refused by ingest",
                        {"key": key, "refused": result.refused},
                    )
                conn.execute("COMMIT")
                row = {"value": new_value, "rev": new_rev}
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        self._emit(workspace, "synced-store", key, plugin_id, row)
        return {"key": key, "rev": row["rev"]}

    def erase(self, plugin_id: str, stores: list[Path], workspaces: list) -> list[dict[str, Any]]:
        """Delete everything a plugin saved, on the other computers too.
        Returns the rows that went, as ``uistate.changed`` carries them."""
        from agents_store import ingest as store_ingest

        from ..msgsync import _fresh_ord, actor, local_node_id, next_seq

        gone: dict[str, dict[str, Any]] = {}
        for db in dict.fromkeys(stores):
            if not db.is_file():
                continue
            conn = self._synced_conn(db)
            with self._lock(db):
                conn.execute("BEGIN IMMEDIATE")
                try:
                    node = local_node_id()
                    for key, row in (synced_scope_rows(conn).get(plugin_id) or {}).items():
                        entity = synced_entity(plugin_id, key)
                        rev = row["rev"] + 1
                        origin = actor("state", node, f"{plugin_id}/{key}")
                        result = store_ingest.ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), [
                            (entity, "state:value", "null", True),
                            (entity, "state:rev", str(rev), True),
                            (entity, "state:deleted", "true", True),
                        ])
                        if result.refused:
                            raise VerbError("internal", "synced-store datoms refused by ingest", {"key": key, "refused": result.refused})
                        gone[key] = {"scope": plugin_id, "key": key, "rev": rev, "value": None, "deleted": True}
                    conn.execute("COMMIT")
                except BaseException:
                    conn.execute("ROLLBACK")
                    raise
        for workspace in workspaces:
            path = self.path_for(workspace, "local-ui", plugin_id)
            legacy = self._legacy_path_for(workspace, plugin_id)
            if not path.is_file() and not (legacy and legacy.is_file()):
                continue
            with self._locked(path):
                for key, row in self._load(path, legacy)["keys"].items():
                    gone.setdefault(key, {"scope": plugin_id, "key": key, "rev": int(row["rev"]) + 1, "value": None, "deleted": True})
                path.unlink(missing_ok=True)
        return list(gone.values())

    def _save(self, path: Path, rows: dict[str, Any]) -> None:
        _atomic_write_json(path, rows)

    def _emit(self, workspace, storage_class: str, key: str, plugin_id: str | None, row: dict[str, Any]) -> None:
        if self._on_write is None:
            return
        workspace_id = str(getattr(workspace, "id", "") or "")
        self._on_write(
            workspace_id,
            storage_class,
            key,
            plugin_id,
            int(row["rev"]),
            deepcopy_json(row.get("value")),
            deepcopy_json(row.get("strip")) if row.get("strip") else None,
        )

    def snapshot(self) -> dict[str, Any]:
        """Persisted local-ui truth for the ``ui-state`` baseline.

        Shape: ``{workspace_id: {scope: {key: {"rev", "value"}}}}`` where the
        scope is ``"workspace"`` for ``ui/workspace-state.json`` and the plugin
        id for ``plugins/<id>/state.json`` rows.  ``incremental == recompute``
        requires the baseline to reflect durable state, not just what the hub
        happened to observe since boot.
        """
        snapshot: dict[str, Any] = {}
        try:
            listed = list(self.host.list_workspaces())
        except Exception:  # noqa: BLE001 - a broken host listing yields an empty baseline, not a crash
            return snapshot
        for entry in listed:
            workspace = entry if hasattr(entry, "dir") else None
            if workspace is None:
                try:
                    workspace = self.host.workspace(str(entry))
                except Exception:  # noqa: BLE001
                    continue
            workspace_id = str(getattr(workspace, "id", "") or "")
            if not workspace_id:
                continue
            scopes: dict[str, Any] = {}
            # local-ui pile lives under the never-synced ``.local/`` dir;
            # a pre-relocation ``ui/`` file is read (never written) as a
            # fallback so an unmigrated host still baselines honestly.
            ws_path = Path(workspace.dir) / LOCAL_DIR_NAME / "workspace-state.json"
            legacy_ws = self._legacy_path_for(workspace, None)
            ws_rows: dict[str, Any] = {}
            for candidate in (ws_path, legacy_ws):
                if candidate is not None and candidate.is_file():
                    try:
                        ws_rows = _read_json_object(candidate)["keys"]
                    except VerbError:
                        ws_rows = {}
                    break
            if ws_rows:
                scopes["workspace"] = {
                    key: {"rev": int(row["rev"]), "value": deepcopy_json(row.get("value"))}
                    for key, row in sorted(ws_rows.items())
                    if isinstance(row, dict)
                }
            plugins_root = Path(workspace.dir) / LOCAL_DIR_NAME / "plugins"
            legacy_plugins_root = Path(workspace.dir) / "plugins"
            for root in (plugins_root, legacy_plugins_root):
                if not root.is_dir():
                    continue
                for entry in sorted(root.iterdir()):
                    state_path = entry / "state.json"
                    if entry.name in scopes or not entry.is_dir() or not state_path.is_file():
                        continue
                    try:
                        rows = _read_json_object(state_path)["keys"]
                    except VerbError:
                        continue
                    if rows:
                        scopes[entry.name] = {
                            key: {"rev": int(row["rev"]), "value": deepcopy_json(row.get("value"))}
                            for key, row in sorted(rows.items())
                            if isinstance(row, dict)
                        }
            # synced-store rows override local-ui rows on a (scope, key)
            # collision: the datom log is the per-user truth; the file pile
            # is the per-device residue.
            for scope, keys in _scope_rows_of(self._synced_db_path(workspace)).items():
                scopes.setdefault(scope, {}).update(keys)
            for scope, keys in _personal_rows(workspace).items():
                scopes[scope] = keys
            if scopes:
                snapshot[workspace_id] = scopes
        return snapshot

    def get(self, workspace, storage_class: str, key: str, plugin_id: str | None) -> dict[str, Any]:
        if storage_class == "synced-store":
            return self._synced_read(workspace, key, plugin_id)
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            rows = self._load(path, self._legacy_path_for(workspace, plugin_id))
            row = rows["keys"].get(key)
            if not isinstance(row, dict):
                raise VerbError("not_found", "state key not found", {"key": key, "storage_class": storage_class})
            result = {"key": key, "rev": int(row["rev"]), "value": deepcopy_json(row["value"])}
            if row.get("strip"):
                result["strip"] = deepcopy_json(row["strip"])
            return result

    def current_rev(self, workspace, storage_class: str, key: str, plugin_id: str | None) -> int:
        if storage_class == "synced-store":
            scope = _synced_scope(plugin_id)
            db = self._synced_db_path(workspace, plugin_id)
            conn = self._synced_conn(db)
            with self._lock(db):
                row = self._synced_get_row(conn, scope, key)
            return int(row["rev"]) if row is not None else 0
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            row = self._load(path, self._legacy_path_for(workspace, plugin_id))["keys"].get(key)
            return int(row.get("rev", 0)) if isinstance(row, dict) else 0

    def write(
        self,
        workspace,
        storage_class: str,
        key: str,
        plugin_id: str | None,
        value: Any,
        expected_rev: int | None,
        strip: Any = None,
    ) -> dict[str, Any]:
        if storage_class == "synced-store":
            if strip is not None:
                raise VerbError(
                    "invalid_request",
                    "strip is a local-ui ephemeral rule; synced-store rows carry no strip metadata",
                    {"key": key, "storage_class": storage_class},
                )
            return self._synced_write(
                workspace,
                key,
                plugin_id,
                expected_rev=expected_rev,
                mutate_row=lambda _current: value,
            )
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            rows = self._load(path, self._legacy_path_for(workspace, plugin_id))
            current = rows["keys"].get(key)
            current_rev = int(current.get("rev", 0)) if isinstance(current, dict) else 0
            if expected_rev is not None and expected_rev != current_rev:
                raise VerbError(
                    "conflict",
                    "expected_rev does not match current state revision",
                    {"key": key, "storage_class": storage_class, "expected_rev": expected_rev, "actual_rev": current_rev},
                )
            new_rev = current_rev + 1
            row = {"value": deepcopy_json(value), "rev": new_rev}
            if strip is not None:
                row["strip"] = deepcopy_json(strip)
            rows["keys"][key] = row
            self._save(path, rows)
            self._emit(workspace, storage_class, key, plugin_id, row)
            return {"key": key, "rev": new_rev}

    def patch(
        self,
        workspace,
        storage_class: str,
        key: str,
        plugin_id: str | None,
        patch: list[dict[str, Any]],
        expected_rev: int | None,
    ) -> dict[str, Any]:
        if storage_class == "synced-store":
            def _apply(current: dict[str, Any] | None) -> Any:
                if current is None:
                    raise VerbError(
                        "not_found",
                        "state key not found",
                        {"key": key, "storage_class": storage_class},
                    )
                return apply_patch(current.get("value"), patch)

            return self._synced_write(
                workspace,
                key,
                plugin_id,
                expected_rev=expected_rev,
                mutate_row=_apply,
            )
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            rows = self._load(path, self._legacy_path_for(workspace, plugin_id))
            current = rows["keys"].get(key)
            if not isinstance(current, dict):
                raise VerbError("not_found", "state key not found", {"key": key, "storage_class": storage_class})
            current_rev = int(current["rev"])
            if expected_rev is not None and expected_rev != current_rev:
                raise VerbError(
                    "conflict",
                    "expected_rev does not match current state revision",
                    {"key": key, "storage_class": storage_class, "expected_rev": expected_rev, "actual_rev": current_rev},
                )
            new_value = apply_patch(current.get("value"), patch)
            current["value"] = new_value
            current["rev"] = current_rev + 1
            rows["keys"][key] = current
            self._save(path, rows)
            self._emit(workspace, storage_class, key, plugin_id, current)
            return {"key": key, "rev": current_rev + 1}


def apply_patch(value: Any, patch: list[dict[str, Any]]) -> Any:
    """Apply the small object-oriented JSON patch subset defined by the oracle."""
    doc = deepcopy_json(value)
    for op in patch:
        path = op.get("path")
        if not isinstance(path, str) or not path.startswith("/"):
            raise VerbError("invalid_request", "state.patch op path must start with '/'")
        parts = [part for part in path.split("/") if part]
        target = doc
        for part in parts[:-1]:
            if not isinstance(target, dict) or part not in target:
                raise VerbError("invalid_request", f"state.patch path does not exist: {path}")
            target = target[part]
        if not parts:
            if op.get("op") == "replace":
                if "value" not in op:
                    raise VerbError("invalid_request", "state.patch replace requires value")
                doc = deepcopy_json(op["value"])
                continue
            raise VerbError("invalid_request", "state.patch root supports replace only")
        leaf = parts[-1]
        if not isinstance(target, dict):
            raise VerbError("invalid_request", f"state.patch parent is not an object: {path}")
        if op.get("op") in {"add", "replace"}:
            if "value" not in op:
                raise VerbError("invalid_request", "state.patch add/replace requires value")
            target[leaf] = deepcopy_json(op["value"])
        elif op.get("op") == "remove":
            if leaf not in target:
                raise VerbError("invalid_request", f"state.patch path does not exist: {path}")
            del target[leaf]
        else:
            raise VerbError("invalid_request", f"unsupported state.patch op: {op.get('op')}")
    return doc
