"""File-backed abi/v1 workspace state storage.

``local-ui`` state is a workspace-local JSON projection.  ``host-only`` state
is a small control-plane KV under the host run domain.  Both use atomic
rename writes.  ``synced-store`` is intentionally not implemented here: store.db
transactional projection is an A2 capability, and callers receive an explicit
``missing_capability`` rather than a file-backed imitation.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from .errors import VerbError
from .events import deepcopy_json

_STORAGE_CLASSES = {"local-ui", "synced-store", "host-only"}
_PLUGIN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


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


class StateStore:
    def __init__(self, host):
        self.host = host
        self._locks: dict[Path, threading.RLock] = {}
        self._locks_lock = threading.Lock()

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
        return storage_class, key, plugin_id

    def path_for(self, workspace, storage_class: str, plugin_id: str | None) -> Path:
        if storage_class == "host-only":
            return Path(self.host.run) / "abi-host-only-state.json"
        if storage_class != "local-ui":
            raise VerbError(
                "missing_capability",
                "synced-store requires the store.db transactional projection scheduled for wave A2",
                {"wave": "A2", "surface": "state.synced-store", "storage_class": storage_class},
            )
        if plugin_id:
            safe = plugin_id.replace("/", "_").replace("\\", "_")
            return Path(workspace.dir) / "plugins" / safe / "state.json"
        return Path(workspace.dir) / "ui" / "workspace-state.json"

    def _load(self, path: Path) -> dict[str, Any]:
        return _read_json_object(path)

    def _save(self, path: Path, rows: dict[str, Any]) -> None:
        _atomic_write_json(path, rows)

    def get(self, workspace, storage_class: str, key: str, plugin_id: str | None) -> dict[str, Any]:
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            rows = self._load(path)
            row = rows["keys"].get(key)
            if not isinstance(row, dict):
                raise VerbError("not_found", "state key not found", {"key": key, "storage_class": storage_class})
            result = {"key": key, "rev": int(row["rev"]), "value": deepcopy_json(row["value"])}
            if row.get("strip"):
                result["strip"] = deepcopy_json(row["strip"])
            return result

    def current_rev(self, workspace, storage_class: str, key: str, plugin_id: str | None) -> int:
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            row = self._load(path)["keys"].get(key)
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
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            rows = self._load(path)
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
        path = self.path_for(workspace, storage_class, plugin_id)
        with self._locked(path):
            rows = self._load(path)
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
