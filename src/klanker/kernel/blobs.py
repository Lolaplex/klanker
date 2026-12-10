"""Workspace-local content-addressed blob storage for abi/v1."""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from pathlib import Path
from typing import Any

from .errors import VerbError

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class BlobStore:
    """Workspace-local content-addressed byte store.

    Objects and metadata live under ``<workspace>/blobs``.  Content addressing
    makes identical bytes immutable and deduplicable inside that workspace, but
    the store does not silently share or attribute objects across workspace
    boundaries.  Because the canonical binary HTTP route has no envelope scope,
    the HTTP binding must supply an explicit workspace selector before calling
    into this store.
    """

    def __init__(self, host):
        self.host = host
        self._locks: dict[Path, threading.RLock] = {}
        self._locks_lock = threading.Lock()

    def _lock(self, root: Path) -> threading.RLock:
        key = root.resolve(strict=False)
        with self._locks_lock:
            lock = self._locks.get(key)
            if lock is None:
                lock = threading.RLock()
                self._locks[key] = lock
            return lock

    def _root(self, workspace) -> Path:
        return Path(workspace.dir) / "blobs"

    def _paths(self, workspace, sha256: str) -> tuple[Path, Path]:
        root = self._root(workspace)
        return root / "objects" / sha256, root / "meta" / f"{sha256}.json"

    @staticmethod
    def _atomic_write(path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + f".tmp-{os.getpid()}-{threading.get_ident()}")
        tmp.write_bytes(data)
        os.replace(tmp, path)

    def put(self, workspace, data: bytes, content_type: str = "application/octet-stream") -> dict[str, Any]:
        if not isinstance(content_type, str) or not content_type:
            raise VerbError("invalid_request", "blob content_type must be a non-empty string")
        if len(content_type) > 200 or any(ord(ch) < 32 or ord(ch) == 127 for ch in content_type):
            # This value is later emitted as an HTTP response header.  Control
            # characters must never round-trip into that header.
            raise VerbError("invalid_request", "blob content_type contains characters forbidden in HTTP headers")
        sha = hashlib.sha256(data).hexdigest()
        obj_path, meta_path = self._paths(workspace, sha)
        lock = self._lock(self._root(workspace))
        with lock:
            deduplicated = obj_path.is_file()
            if not deduplicated:
                self._atomic_write(obj_path, bytes(data))
            meta = {"sha256": sha, "size": len(data), "content_type": content_type}
            # Content type is mutable metadata around an immutable content
            # address.  Match the reference oracle: a repeated put reports
            # deduplication while refreshing that metadata atomically.
            self._atomic_write(meta_path, json.dumps(meta, separators=(",", ":"), sort_keys=True).encode("utf-8"))
        return {"sha256": sha, "size": len(data), "content_type": content_type, "deduplicated": deduplicated}

    def _row_unlocked(self, workspace, sha256: str) -> dict[str, Any] | None:
        obj_path, meta_path = self._paths(workspace, sha256)
        if not obj_path.is_file():
            return None
        content_type = "application/octet-stream"
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(meta, dict) and isinstance(meta.get("content_type"), str):
                content_type = meta["content_type"]
        except (OSError, json.JSONDecodeError):
            pass
        try:
            size = obj_path.stat().st_size
        except OSError as exc:
            raise VerbError("internal", "blob object is unreadable", {"sha256": sha256}) from exc
        return {"sha256": sha256, "size": size, "content_type": content_type, "path": obj_path}

    def stat(self, workspace, sha256: str) -> dict[str, Any]:
        lock = self._lock(self._root(workspace))
        with lock:
            row = self._row_unlocked(workspace, sha256)
        if row is None:
            raise VerbError("not_found", "blob not found", {"sha256": sha256})
        return {"sha256": sha256, "size": row["size"], "content_type": row["content_type"]}

    def read(
        self,
        workspace,
        sha256: str,
        byte_range: dict[str, int] | None = None,
    ) -> tuple[dict[str, Any], bytes, int, str | None, dict[str, Any] | None]:
        lock = self._lock(self._root(workspace))
        with lock:
            row = self._row_unlocked(workspace, sha256)
            if row is None:
                raise VerbError("not_found", "blob not found", {"sha256": sha256})
            try:
                data = row["path"].read_bytes()
            except OSError as exc:
                raise VerbError("internal", "blob object is unreadable", {"sha256": sha256}) from exc
        if len(data) != row["size"] or hashlib.sha256(data).hexdigest() != sha256:
            raise VerbError("internal", "blob object failed content-address verification", {"sha256": sha256})
        status = 200
        content_range = None
        if byte_range is not None:
            start = byte_range.get("start")
            end = byte_range.get("end")
            if not isinstance(start, int) or start < 0 or (end is not None and (not isinstance(end, int) or end < start)):
                return row, b"", 416, None, {"reason": "malformed range", "range": dict(byte_range)}
            if start >= len(data):
                return row, b"", 416, None, {"reason": "range start beyond end", "size": len(data), "range": dict(byte_range)}
            inclusive_end = len(data) - 1 if end is None else min(end, len(data) - 1)
            data = data[start : inclusive_end + 1]
            status = 206
            content_range = f"bytes {start}-{inclusive_end}/{row['size']}"
        row = {"sha256": sha256, "size": row["size"], "content_type": row["content_type"]}
        return row, data, status, content_range, None
