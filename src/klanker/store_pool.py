"""Persistent read-only SQLite WAL connections and snapshot caching.

The management plane is read-heavy and the store files are already WAL-mode.
Opening a fresh SQLite handle per request repeatedly pays the WAL-index,
page-cache, and schema-catalog cost.  This module keeps query-only handles
resident per thread and validates in-memory snapshots with SQLite's O(1)
``PRAGMA data_version`` plus database/WAL file signatures.  A snapshot is
republished only when the fingerprint before and after the read transaction
matches, so a concurrent committed write can never leave a torn or stale row
in the cache.
"""
from __future__ import annotations

import atexit
import copy
import json
import logging
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Hashable, Mapping

log = logging.getLogger(__name__)

_BUSY_TIMEOUT_MS = 3000
_CACHE_SIZE_KIB = -16000


def _resolved_path(path: str | Path) -> Path:
    return Path(path).expanduser().resolve()


def _file_sig(path: Path) -> tuple[int, int, int, int] | None:
    """``(dev, ino, mtime_ns, size)`` or None for a missing/unreadable file."""
    try:
        st = path.stat()
    except OSError:
        return None
    return (int(st.st_dev), int(st.st_ino), int(st.st_mtime_ns), int(st.st_size))


def _open_readonly(path: Path, *, timeout: float = 3.0) -> sqlite3.Connection:
    """Open one non-bootstrapping query-only connection for ``path``."""
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(
            path.as_uri() + "?mode=ro",
            uri=True,
            timeout=max(0.001, float(timeout)),
            check_same_thread=False,
        )
    except sqlite3.Error:
        # Some platform/VFS combinations cannot reopen a WAL database through
        # a read-only URI when its shared-memory files are absent.  The
        # query_only pragma below still makes this fallback non-writing; it
        # performs no schema or journal bootstrap itself.
        conn = sqlite3.connect(
            str(path),
            timeout=max(0.001, float(timeout)),
            check_same_thread=False,
        )
    try:
        conn.execute("PRAGMA query_only = ON")
        conn.execute(f"PRAGMA busy_timeout = {_BUSY_TIMEOUT_MS}")
        conn.execute(f"PRAGMA cache_size = {_CACHE_SIZE_KIB}")
    except BaseException:
        conn.close()
        raise
    return conn


@dataclass
class _ConnEntry:
    key: str
    conn: sqlite3.Connection
    identity: tuple[int, int]
    opened_at: float
    owner: threading.Thread
    closed: bool = False

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001 - teardown must never raise into serve shutdown
            log.debug("read-only store connection close failed", exc_info=True)


_THREAD_LOCAL = threading.local()
_REGISTRY_LOCK = threading.RLock()
_REGISTRY: dict[str, list[_ConnEntry]] = {}

# Short-lived HTTP worker threads must not pay SQLite open/close merely to
# validate an already-published snapshot.  One serialized query-only handle
# per database answers the O(1) data_version probe; payload reads still use
# the thread-local pool, preserving connection ownership for actual scans.
_VALIDATOR_LOCK = threading.RLock()
_VALIDATORS: dict[str, tuple[tuple[int, int], sqlite3.Connection]] = {}


def _drop_dead_owners() -> None:
    """Close handles whose thread has ended (call with ``_REGISTRY_LOCK`` held).

    The HTTP server runs one short-lived thread per connection.  A dead thread
    can never use its handle again, and the registry would keep it open forever.
    """
    for key, bucket in list(_REGISTRY.items()):
        for row in bucket:
            if not row.owner.is_alive():
                row.close()
        bucket[:] = [row for row in bucket if not row.closed]
        if not bucket:
            del _REGISTRY[key]


def _entries() -> dict[str, _ConnEntry]:
    rows = getattr(_THREAD_LOCAL, "entries", None)
    if rows is None:
        rows = {}
        _THREAD_LOCAL.entries = rows
    return rows


def get_connection(path: str | Path, *, timeout: float = 3.0) -> sqlite3.Connection:
    """Return this thread's query-only connection for ``path``.

    The key is the resolved path.  Device/inode replacement (the rotation
    shape used by atomic database replacement) closes and reopens the handle
    lazily; deletion likewise drops the cached handle and raises the normal
    open failure instead of serving bytes from an orphaned file.  Content
    freshness itself is tracked separately by :class:`SnapshotCache`, so an
    ordinary WAL commit does not needlessly recreate the connection.
    """
    resolved = _resolved_path(path)
    key = str(resolved)
    sig = _file_sig(resolved)
    entries = _entries()
    entry = entries.get(key)
    if sig is None:
        if entry is not None:
            entry.close()
            entries.pop(key, None)
        raise FileNotFoundError(str(resolved))
    identity = (sig[0], sig[1])
    if entry is not None and not entry.closed and entry.identity == identity:
        return entry.conn
    if entry is not None:
        entry.close()
    conn = _open_readonly(resolved, timeout=timeout)
    entry = _ConnEntry(key, conn, identity, time.monotonic(), threading.current_thread())
    entries[key] = entry
    with _REGISTRY_LOCK:
        _drop_dead_owners()
        _REGISTRY.setdefault(key, []).append(entry)
    return conn


def _validator_connection(resolved: Path, *, timeout: float) -> sqlite3.Connection:
    sig = _file_sig(resolved)
    if sig is None:
        raise FileNotFoundError(str(resolved))
    identity = (sig[0], sig[1])
    key = str(resolved)
    with _VALIDATOR_LOCK:
        hit = _VALIDATORS.get(key)
        if hit is not None and hit[0] == identity:
            return hit[1]
        if hit is not None:
            try:
                hit[1].close()
            except sqlite3.Error:
                pass
        conn = _open_readonly(resolved, timeout=timeout)
        _VALIDATORS[key] = (identity, conn)
        return conn


def close_all(path: str | Path | None = None) -> None:
    """Close pooled read handles, optionally only for one database path."""
    key = str(_resolved_path(path)) if path is not None else None
    local = _entries()
    keys = [key] if key is not None else list(local)
    for item in keys:
        entry = local.pop(item, None)
        if entry is not None:
            entry.close()
    with _REGISTRY_LOCK:
        registry_keys = [key] if key is not None else list(_REGISTRY)
        for item in registry_keys:
            rows = _REGISTRY.pop(item, [])
            for entry in rows:
                entry.close()
    with _VALIDATOR_LOCK:
        validator_keys = [key] if key is not None else list(_VALIDATORS)
        for item in validator_keys:
            hit = _VALIDATORS.pop(item, None)
            if hit is not None:
                try:
                    hit[1].close()
                except sqlite3.Error:
                    pass


def close_under(folder: str | Path) -> None:
    """Close every pooled read handle on a database below ``folder``."""
    root = _resolved_path(folder)
    with _REGISTRY_LOCK, _VALIDATOR_LOCK:
        keys = {*_REGISTRY, *_VALIDATORS}
    for key in keys:
        if root in Path(key).parents:
            close_all(key)


def _clone(value: Any) -> Any:
    """Isolate cached rows from caller mutation."""
    try:
        return copy.deepcopy(value)
    except Exception:  # noqa: BLE001 - immutable/custom rows are returned as-is
        return value


class SnapshotCache:
    """Thread-safe read-through cache invalidated by SQLite ``data_version``.

    Keys are ``(resolved_db_path, cache_key)``.  Validation costs one integer
    pragma plus two ``stat`` calls on cache hits.  The loader executes inside
    a deferred read transaction; if the fingerprint advanced while it ran,
    the read is retried rather than cached.
    """

    def __init__(self, *, max_entries: int = 256) -> None:
        self._lock = threading.RLock()
        self._rows: dict[tuple[str, Hashable], tuple[tuple, Any, float]] = {}
        self._max_entries = max(8, int(max_entries))

    @staticmethod
    def fingerprint(conn: sqlite3.Connection, path: str | Path) -> tuple:
        """Return the linearizable freshness stamp for one store file.

        ``conn`` remains part of the public shape for callers/tests, but the
        probe deliberately uses the process-wide validation handle: requiring
        the caller's thread-local payload connection here would reopen SQLite
        in every short-lived HTTP thread even when the snapshot is a hit.
        """
        resolved = _resolved_path(path)
        validator = _validator_connection(resolved, timeout=3.0)
        with _VALIDATOR_LOCK:
            row = validator.execute("PRAGMA data_version").fetchone()
            version = int(row[0]) if row else 0
        return (
            version,
            _file_sig(resolved),
            _file_sig(resolved.with_name(resolved.name + "-wal")),
        )

    def invalidate_path(self, path: str | Path) -> None:
        prefix = str(_resolved_path(path))
        with self._lock:
            for row_key in [item for item in self._rows if item[0] == prefix]:
                self._rows.pop(row_key, None)

    def clear(self) -> None:
        with self._lock:
            self._rows.clear()

    def get_or_load(
        self,
        path: str | Path,
        cache_key: Hashable,
        loader: Callable[[sqlite3.Connection], Any],
        *,
        timeout: float = 3.0,
        attempts: int = 3,
    ) -> Any:
        resolved = _resolved_path(path)
        row_key = (str(resolved), cache_key)
        last_error: BaseException | None = None
        for _attempt in range(max(1, int(attempts))):
            probe_conn = None
            before = self.fingerprint(probe_conn, resolved)
            with self._lock:
                hit = self._rows.get(row_key)
                if hit is not None and hit[0] == before:
                    return _clone(hit[1])
            conn = get_connection(resolved, timeout=timeout)
            try:
                nested = bool(getattr(conn, "in_transaction", False))
                if not nested:
                    conn.execute("BEGIN")
                try:
                    value = loader(conn)
                except BaseException:
                    if not nested:
                        try:
                            conn.execute("ROLLBACK")
                        except sqlite3.Error:
                            pass
                    raise
                else:
                    if not nested:
                        conn.execute("COMMIT")
            except BaseException as exc:
                last_error = exc
                raise
            after = self.fingerprint(conn, resolved)
            if before != after:
                # A committed write raced the read transaction.  The transaction
                # itself was internally consistent, but publishing it as current
                # would be stale; re-validate at the new data_version.
                continue
            with self._lock:
                if len(self._rows) >= self._max_entries and row_key not in self._rows:
                    oldest = min(self._rows, key=lambda item: self._rows[item][2])
                    self._rows.pop(oldest, None)
                self._rows[row_key] = (before, value, time.monotonic())
            return _clone(value)
        raise sqlite3.OperationalError("store snapshot unstable under concurrent writes") from last_error


SNAPSHOTS = SnapshotCache()


_JSON_LOCK = threading.RLock()
_JSON_ROWS: dict[str, tuple[tuple[int, int, int, int], Any, float]] = {}


def read_json_cached(path: str | Path, *, default: Any = None) -> Any:
    """Small inode/mtime/size-invalidated JSON helper for metadata hot paths.

    This is deliberately separate from the SQLite snapshot cache: hub and
    profile metadata are JSON files, but the same management burst pays their
    parse cost repeatedly.  Exact nanosecond signatures make updates visible
    on the next read while callers receive defensive copies.  A write racing
    the read invalidates rather than publishing a mixed snapshot.
    """
    resolved = _resolved_path(path)
    key = str(resolved)
    for _attempt in range(2):
        before = _file_sig(resolved)
        if before is None:
            return copy.deepcopy(default)
        with _JSON_LOCK:
            hit = _JSON_ROWS.get(key)
            if hit is not None and hit[0] == before:
                return _clone(hit[1])
        try:
            value = json.loads(resolved.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return copy.deepcopy(default)
        after = _file_sig(resolved)
        if after != before:
            continue
        with _JSON_LOCK:
            if len(_JSON_ROWS) >= 128 and key not in _JSON_ROWS:
                oldest = min(_JSON_ROWS, key=lambda item: _JSON_ROWS[item][2])
                _JSON_ROWS.pop(oldest, None)
            _JSON_ROWS[key] = (before, _clone(value), time.monotonic())
        return _clone(value)
    return copy.deepcopy(default)


def clear_caches() -> None:
    """Test/operator seam: drop snapshots and close this process' read handles."""
    SNAPSHOTS.clear()
    with _JSON_LOCK:
        _JSON_ROWS.clear()
    close_all()


atexit.register(clear_caches)
