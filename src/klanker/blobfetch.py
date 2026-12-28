"""Fetch-on-demand content-addressed workspace blobs (klanker#278).

The workspace op log replicates references and small metadata, never blob
bodies.  This module owns the body lane:

- local lookup across the three existing digest spaces (trace spills,
  harness content clips, artifact files) plus the workspace blob cache;
- serving members through the relay channel's ``blob.fetch`` RPC;
- member fan-out on a hub, upstream-hub fallback on a spoke, digest
  verification, and atomic cache placement under ``<ws>/blobs``;
- narrow relay hooks used by the HTTP blob route and artifact downloads.

The lane is deliberately passive: nothing here is called by background
sync drains or metadata projections.  Bytes move only when a reader or
download names a digest.
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

from klanker.kernel.blobs import BlobStore

from . import http_pool

log = logging.getLogger(__name__)
# BlobStore is stateless apart from its per-root write locks, so one process
# instance is required for those locks to mean anything.
_BLOB_STORE = BlobStore(None)

DIGEST_QUERY_RE = re.compile(r"^[0-9a-f]{12,64}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
CHUNK_BYTES = 64 * 1024
DEFAULT_MAX_BLOB_BYTES = 128 * 1024 * 1024
DEFAULT_TIMEOUT_SEC = 30.0


class BlobFetchError(RuntimeError):
    """Loud, machine-named blob fetch failure."""

    def __init__(self, code: str, message: str, *, status: int = 503):
        self.code = str(code or "blob_unavailable")
        self.status = int(status or 503)
        super().__init__(str(message or self.code))

    def frame(self, *, digest: str = "") -> dict[str, Any]:
        out = {
            "error": self.code,
            "message": str(self),
            "status": self.status,
            "done": True,
        }
        if digest:
            out["digest"] = digest
        return out


@dataclass
class BlobResult:
    path: Path
    sha256: str
    size: int
    content_type: str = "application/octet-stream"
    cache_hit: bool = False
    source: str = ""


class _NoChannelPeer(Exception):
    pass


def max_blob_bytes() -> int:
    try:
        return max(1024, int(os.environ.get(
            "KLANKER_BLOB_MAX_BYTES", str(DEFAULT_MAX_BLOB_BYTES))))
    except (TypeError, ValueError):
        return DEFAULT_MAX_BLOB_BYTES


DEFAULT_CACHE_BUDGET_BYTES = 1024 * 1024 * 1024  # 1 GiB


def cache_budget_bytes() -> int:
    """Size budget for the ``<ws>/blobs`` object cache (klanker#292).

    Env-configurable via ``KLANKER_BLOB_CACHE_BYTES``; a bogus value fails
    back to the documented default rather than disabling the budget."""
    try:
        return max(0, int(os.environ.get(
            "KLANKER_BLOB_CACHE_BYTES", str(DEFAULT_CACHE_BUDGET_BYTES))))
    except (TypeError, ValueError):
        return DEFAULT_CACHE_BUDGET_BYTES


def _referenced_cache_shas(ws_dir: Path) -> set[str]:
    """Digests a live local reference still names — the closest thing to a
    pin this codebase has (verified: no pin/in-use notion exists in
    BlobStore or the artifact lane).  Today that is the artifact index:
    evicting those objects would force a re-fetch for bytes this host
    already serves from the artifact tree, so they are kept.  Cache reads
    stay correct for everything else regardless — an evicted object is
    simply re-fetched, digest-verified, on next demand."""
    out: set[str] = set()
    for _aid, row in _artifact_rows(ws_dir).items():
        if not isinstance(row, dict):
            continue
        sha = str(row.get("sha256") or "").strip().lower()
        if SHA256_RE.fullmatch(sha):
            out.add(sha)
    return out


def sweep_blob_cache(ws_dir: Path | str, *, budget: int | None = None) -> dict:
    """Size-budgeted LRU-ish eviction for the workspace blob cache.

    Objects are evicted oldest-mtime-first until the cache fits the
    budget.  Reads refresh object mtimes (best-effort), so the ordering
    tracks real use rather than pure insertion order.  Eviction removes
    object + meta under the shared BlobStore lock, never touches blobs a
    live local reference still names, and never evicts the single newest
    object — an oversized lone remainder is logged loudly instead of
    cache-thrashed.  Every eviction is a loud log line with sha, size and
    remaining budget pressure.
    """
    root = Path(ws_dir)
    objects = root / "blobs" / "objects"
    stats = {"scanned": 0, "evicted": 0, "bytes_freed": 0, "kept_referenced": 0}
    budget = cache_budget_bytes() if budget is None else max(0, int(budget))
    try:
        entries = [p for p in objects.iterdir()
                   if p.is_file() and SHA256_RE.fullmatch(p.name.lower())]
    except OSError:
        return stats
    stats["scanned"] = len(entries)
    if not entries:
        return stats
    referenced = _referenced_cache_shas(root)
    rows = []
    for path in entries:
        try:
            st = path.stat()
        except OSError:
            continue
        rows.append((st.st_mtime, st.st_size, path))
    rows.sort()  # oldest mtime first
    total = sum(size for _mt, size, _p in rows)
    if total <= budget:
        return stats
    lock = _BLOB_STORE._lock(root / "blobs")
    newest = rows[-1][2].name.lower()
    with lock:
        for _mt, size, path in rows:
            if total <= budget:
                break
            sha = path.name.lower()
            if sha == newest:
                # never evict the object that most likely just landed —
                # a lone oversized remainder is loud, not thrashed
                continue
            if sha in referenced:
                stats["kept_referenced"] += 1
                continue
            try:
                path.unlink()
            except OSError as exc:
                log.warning("blob cache eviction of %s failed: %s",
                            sha, _error_reason(exc))
                continue
            try:
                (root / "blobs" / "meta" / f"{sha}.json").unlink()
            except OSError:
                pass  # object is gone; orphaned meta is inert
            total -= size
            stats["evicted"] += 1
            stats["bytes_freed"] += size
            log.warning(
                "blob cache eviction: %s (%d bytes) dropped from %s — "
                "%d bytes over the %d byte budget before eviction",
                sha, size, objects, total + size, budget)
    if total > budget:
        log.warning(
            "blob cache at %s remains over budget after eviction: "
            "%d bytes used of %d (referenced or newest objects kept)",
            objects, total, budget)
    return stats


def normalize_digest_query(digest: str) -> str:
    cleaned = str(digest or "").strip().lower()
    if not DIGEST_QUERY_RE.fullmatch(cleaned):
        raise BlobFetchError(
            "invalid_digest",
            "blob digest must be 12 to 64 lowercase hex characters",
            status=400)
    return cleaned


def _digest_matches(full: str, query: str) -> bool:
    full = str(full or "").strip().lower()
    if not SHA256_RE.fullmatch(full):
        return False
    return full == query if len(query) == 64 else full.startswith(query)


def _error_reason(exc: BaseException) -> str:
    """Short exception reason without host-local filenames."""
    if isinstance(exc, OSError):
        return str(exc.strerror or exc.__class__.__name__)
    return exc.__class__.__name__


def _hash_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _cache_meta(ws_dir: Path, sha256: str) -> dict[str, Any]:
    try:
        row = json.loads(
            (ws_dir / "blobs" / "meta" / f"{sha256}.json").read_text(
                encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return row if isinstance(row, dict) else {}


def _sha_tree_candidates(root: Path) -> Iterator[Path]:
    if not root.is_dir():
        return
    try:
        paths = sorted(root.glob("*/*"))
    except OSError:
        return
    for path in paths:
        try:
            if path.is_file() and SHA256_RE.fullmatch(path.name.lower()):
                yield path
        except OSError:
            continue


def _artifact_rows(ws_dir: Path) -> dict[str, Any]:
    try:
        data = json.loads(
            (ws_dir / "artifacts" / "index.json").read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    rows = data.get("artifacts") if isinstance(data, dict) else None
    return rows if isinstance(rows, dict) else {}


def _artifact_candidates(ws_dir: Path, query: str) -> Iterator[tuple[Path, str, str]]:
    root = (ws_dir / "artifacts").resolve()
    for artifact_id, row in sorted(_artifact_rows(ws_dir).items()):
        if not isinstance(row, dict):
            continue
        sha = str(row.get("sha256") or "").strip().lower()
        if not _digest_matches(sha, query):
            continue
        rel = str(row.get("path") or row.get("rel_path") or "").strip()
        if not rel:
            continue
        try:
            resolved = (ws_dir / rel).resolve()
            if not resolved.is_relative_to(root) or not resolved.is_file():
                continue
        except (OSError, ValueError):
            continue
        mime = str(row.get("mime") or "application/octet-stream")
        yield resolved, sha, mime or "application/octet-stream"


def _local_candidates(ws_dir: Path, query: str) -> list[tuple[str, Path, str, str]]:
    """(sha, path, content_type, source) candidates matching a digest query."""
    out: list[tuple[str, Path, str, str]] = []
    seen: set[str] = set()

    def add_sha_file(path: Path, sha: str, ctype: str, source: str) -> None:
        if sha in seen or not _digest_matches(sha, query):
            return
        seen.add(sha)
        out.append((sha, path, ctype, source))

    # Cache first: it is the canonical fetched-byte landing zone.
    objects = ws_dir / "blobs" / "objects"
    if objects.is_dir():
        try:
            paths = sorted(objects.iterdir())
        except OSError:
            paths = []
        for path in paths:
            sha = path.name.lower()
            try:
                if not path.is_file() or not SHA256_RE.fullmatch(sha):
                    continue
            except OSError:
                continue
            if not _digest_matches(sha, query):
                continue
            meta = _cache_meta(ws_dir, sha)
            ctype = str(meta.get("content_type") or "application/octet-stream")
            add_sha_file(path, sha, ctype, "cache")

    for root, source in (
            (ws_dir / "content", "content"),
            (ws_dir / "traces" / "content", "traces")):
        for path in _sha_tree_candidates(root):
            sha = path.name.lower()
            add_sha_file(path, sha, "application/octet-stream", source)

    for path, sha, mime in _artifact_candidates(ws_dir, query):
        add_sha_file(path, sha, mime, "artifact")
    return out


def find_local_blob(ws_dir: Path | str, digest: str) -> BlobResult | None:
    """Resolve a digest strictly inside one workspace, verifying bytes.

    A same-named corrupt object is not treated as absent and silently
    replaced: local content-address corruption is a loud integrity error.
    """
    root = Path(ws_dir)
    query = normalize_digest_query(digest)
    candidates = _local_candidates(root, query)
    if not candidates:
        return None
    shas = {sha for sha, _path, _ctype, _source in candidates}
    if len(shas) > 1:
        raise BlobFetchError(
            "ambiguous_digest",
            f"digest prefix {query} matches multiple local blob bodies",
            status=400)
    sha, path, ctype, source = candidates[0]
    try:
        actual = _hash_file(path)
    except OSError as exc:
        raise BlobFetchError(
            "blob_unreadable",
            f"local blob {sha} is unreadable: {_error_reason(exc)}") from exc
    if actual != sha:
        raise BlobFetchError(
            "blob_digest_mismatch",
            f"local blob digest mismatch: expected {sha}, got {actual}",
            status=422)
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise BlobFetchError(
            "blob_unreadable",
            f"local blob {sha} is unreadable: {_error_reason(exc)}") from exc
    if source == "cache":
        try:
            # LRU input for the size-budgeted eviction sweep: a cache hit
            # is proof of use, so refresh the object mtime best-effort.
            os.utime(path, None)
        except OSError:
            pass
    return BlobResult(
        path=path, sha256=sha, size=size, content_type=ctype,
        cache_hit=(source == "cache"), source=source)


def _workspace_view(ws_dir: Path):
    class _Ws:
        dir = ws_dir
    return _Ws()


def cache_blob_bytes(
        ws_dir: Path | str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        source: str = "fetch") -> BlobResult:
    root = Path(ws_dir)
    if len(data) > max_blob_bytes():
        raise BlobFetchError(
            "blob_too_large",
            f"blob is {len(data)} bytes, above the {max_blob_bytes()} byte lane cap",
            status=413)
    try:
        row = _BLOB_STORE.put(
            _workspace_view(root), bytes(data), content_type or "application/octet-stream")
    except Exception as exc:  # noqa: BLE001 - cache placement is part of the lane contract
        raise BlobFetchError(
            "blob_cache_failed",
            f"verified blob could not be cached: {_error_reason(exc)}") from exc
    sha = str(row["sha256"])
    path = root / "blobs" / "objects" / sha
    try:
        landed = _hash_file(path)
    except OSError as exc:
        raise BlobFetchError(
            "blob_unreadable",
            f"cached blob is unreadable after placement: {_error_reason(exc)}") from exc
    if landed != sha:
        raise BlobFetchError(
            "blob_digest_mismatch",
            f"cached blob digest mismatch after placement: expected {sha}, got {landed}",
            status=422)
    try:
        sweep_blob_cache(root)
    except Exception as exc:  # noqa: BLE001 - eviction is janitorial, never blocks a verified fetch
        log.warning("blob cache sweep after placement failed: %s",
                    _error_reason(exc))
    return BlobResult(
        path=path, sha256=sha, size=len(data),
        content_type=content_type or "application/octet-stream",
        cache_hit=False, source=source)


def _frame_error(frame: dict, query: str) -> BlobFetchError:
    code = str(frame.get("error") or "blob_unavailable")
    message = str(frame.get("message") or code)
    try:
        status = int(frame.get("status") or 503)
    except (TypeError, ValueError):
        status = 503
    return BlobFetchError(code, message, status=status)


def receive_blob_frames(
        ws_dir: Path | str,
        digest: str,
        frames: Iterator[dict]) -> BlobResult:
    """Verify and cache one ``blob.fetch`` RPC frame stream.

    The stream shape is meta -> data_b64 chunks -> done.  Bytes are written
    only after the complete body hashes to the advertised full digest; a
    partial or corrupt body leaves no object in the cache.
    """
    query = normalize_digest_query(digest)
    body = bytearray()
    meta_sha = ""
    done_sha = ""
    expected_size: int | None = None
    content_type = "application/octet-stream"
    done = False
    seen_data = False
    for frame in frames:
        if not isinstance(frame, dict):
            raise BlobFetchError("blob_protocol_error", "non-dict blob frame")
        if frame.get("error"):
            raise _frame_error(frame, query)
        meta = frame.get("meta")
        if isinstance(meta, dict):
            if meta_sha or seen_data:
                raise BlobFetchError(
                    "blob_protocol_error", "blob meta frame must precede data exactly once")
            candidate = str(meta.get("sha256") or "").strip().lower()
            if not SHA256_RE.fullmatch(candidate):
                raise BlobFetchError(
                    "blob_protocol_error", "blob meta frame carries no valid sha256")
            if not _digest_matches(candidate, query):
                raise BlobFetchError(
                    "blob_digest_mismatch",
                    f"peer offered {candidate}, which does not answer query {query}",
                    status=422)
            meta_sha = candidate
            try:
                expected_size = int(meta.get("size")) if meta.get("size") is not None else None
            except (TypeError, ValueError):
                expected_size = None
            ctype = str(meta.get("content_type") or "").strip()
            if (ctype and len(ctype) <= 200
                    and not any(ord(ch) < 32 or ord(ch) == 127 for ch in ctype)):
                content_type = ctype
        if frame.get("data_b64") is not None:
            if not meta_sha:
                raise BlobFetchError(
                    "blob_protocol_error", "blob data frame arrived before meta")
            seen_data = True
            try:
                chunk = base64.b64decode(str(frame.get("data_b64") or ""), validate=True)
            except (ValueError, TypeError) as exc:
                raise BlobFetchError(
                    "blob_protocol_error", "invalid base64 blob chunk") from exc
            body.extend(chunk)
            if len(body) > max_blob_bytes():
                raise BlobFetchError(
                    "blob_too_large",
                    f"blob exceeds the {max_blob_bytes()} byte lane cap",
                    status=413)
        if frame.get("done"):
            if not meta_sha:
                raise BlobFetchError(
                    "blob_protocol_error", "blob done frame arrived before meta")
            candidate = str(frame.get("sha256") or meta_sha).strip().lower()
            if not SHA256_RE.fullmatch(candidate):
                raise BlobFetchError(
                    "blob_protocol_error", "blob done frame carries no valid sha256")
            if frame.get("size") is not None:
                try:
                    done_size = int(frame.get("size"))
                except (TypeError, ValueError):
                    done_size = -1
                if done_size != len(body):
                    raise BlobFetchError(
                        "blob_protocol_error",
                        f"blob size mismatch: done said {frame.get('size')}, got {len(body)}")
            done_sha = candidate
            done = True
            break
    if not done:
        raise BlobFetchError(
            "blob_incomplete", "blob stream ended before a done frame")
    if meta_sha and done_sha != meta_sha:
        raise BlobFetchError(
            "blob_protocol_error", "blob meta/done digests disagree")
    if not _digest_matches(done_sha, query):
        raise BlobFetchError(
            "blob_digest_mismatch",
            f"peer completed {done_sha}, which does not answer query {query}",
            status=422)
    if expected_size is not None and expected_size != len(body):
        raise BlobFetchError(
            "blob_protocol_error",
            f"blob size mismatch: meta said {expected_size}, got {len(body)}")
    actual = hashlib.sha256(bytes(body)).hexdigest()
    if actual != done_sha:
        raise BlobFetchError(
            "blob_digest_mismatch",
            f"blob digest mismatch: expected {done_sha}, got {actual}",
            status=422)
    return cache_blob_bytes(
        ws_dir, bytes(body), content_type=content_type, source="peer")


def iter_local_blob_frames(ws_dir: Path | str, digest: str) -> Iterator[dict]:
    """Serve one verified local blob as ``blob.fetch`` RPC frames."""
    query = ""
    try:
        query = normalize_digest_query(digest)
        row = find_local_blob(ws_dir, query)
        if row is None:
            yield {
                "error": "blob_not_found",
                "message": f"workspace peer has no local blob for digest {query}",
                "digest": query,
                "status": 404,
                "done": True,
            }
            return
    except BlobFetchError as exc:
        yield exc.frame(digest=query or str(digest or ""))
        return

    yield {"meta": {
        "sha256": row.sha256,
        "size": row.size,
        "content_type": row.content_type,
    }}
    try:
        with row.path.open("rb") as fh:
            while True:
                chunk = fh.read(CHUNK_BYTES)
                if not chunk:
                    break
                yield {"data_b64": base64.b64encode(chunk).decode("ascii")}
    except OSError as exc:
        yield BlobFetchError(
            "blob_unreadable",
            f"local blob became unreadable: {_error_reason(exc)}").frame(
                digest=query)
        return
    yield {"done": True, "sha256": row.sha256, "size": row.size}


def rpc_blob_fetch(params: dict, cfg) -> Iterator[dict]:
    """Device-side channel RPC provider with the workspace-lane ACL.

    Only a positively admitted sync host may request or serve.  The hub is
    the sole rpc-req origin in the relay architecture, so requests are
    already hub-mediated; this check remains fail-closed on the target so
    a workspace policy contraction never depends on hub-side cached state.
    """
    del cfg  # provider config is intentionally unnecessary
    payload = params if isinstance(params, dict) else {}
    query_raw = str(payload.get("digest") or "").strip().lower()
    try:
        query = normalize_digest_query(query_raw)
    except BlobFetchError as exc:
        yield exc.frame(digest=query_raw)
        return
    ws_id = str(payload.get("workspace") or payload.get("ws") or "").strip()
    src = str(payload.get("src_device") or "").strip()
    target = str(payload.get("target_device") or "").strip()
    try:
        from agents_workspace import Host

        ws = Host.from_env().workspace(ws_id)
    except Exception:  # noqa: BLE001 - unknown/unreadable workspace fails closed
        yield {
            "error": "workspace_unknown",
            "message": f"unknown workspace {ws_id!r}",
            "digest": query,
            "status": 404,
            "done": True,
        }
        return
    if not target:
        yield {
            "error": "blob_forbidden",
            "message": "blob rpc target_device is required",
            "digest": query,
            "status": 403,
            "done": True,
        }
        return
    for device in (src, target):
        if not device:
            continue
        try:
            admitted = str(device) in _compiled_workspace_devices(ws)
        except Exception:  # noqa: BLE001 - membership resolution fails closed
            admitted = False
        if not admitted:
            yield {
                "error": "blob_forbidden",
                "message": f"device {device} is not a workspace member",
                "digest": query,
                "status": 403,
                "done": True,
            }
            return
    yield from iter_local_blob_frames(Path(ws.dir), query)


def _compiled_workspace_devices(ws) -> frozenset[str]:
    """EffectiveDeviceSet for blob ACL/fan-out; legacy projection pre-migration."""
    try:
        from agents_workspace import Host

        from .ownership import compile_workspace_devices

        return compile_workspace_devices(Host.from_env(), ws)
    except Exception:  # noqa: BLE001 - membership compilation fails closed
        return frozenset()



def _urlopen_unary(req: urllib.request.Request, timeout: float):
    """Unary blob transport seam preserving legacy urllib monkeypatches."""
    return http_pool.urlopen_unary(req, timeout)


def _read_http_error(exc: urllib.error.HTTPError, query: str) -> BlobFetchError:
    try:
        raw = exc.read(64 * 1024)
    except Exception:  # noqa: BLE001
        raw = b""
    code = "blob_unavailable"
    message = f"blob HTTP fetch failed with status {exc.code}"
    try:
        row = json.loads(raw.decode("utf-8") or "{}")
        if isinstance(row, dict):
            code = str(row.get("error") or code)
            message = str(row.get("message") or message)
    except (UnicodeDecodeError, json.JSONDecodeError):
        pass
    return BlobFetchError(code, message, status=int(exc.code or 503))


def _cache_http_response(ws_dir: Path, query: str, resp) -> BlobResult:
    full_sha = str(resp.headers.get("X-Blob-Sha256") or "").strip().lower()
    if not SHA256_RE.fullmatch(full_sha) or not _digest_matches(full_sha, query):
        raise BlobFetchError(
            "blob_protocol_error", "blob HTTP response carries no valid matching sha256")
    try:
        data = resp.read(max_blob_bytes() + 1)
    except Exception as exc:  # noqa: BLE001 - network body failure is a lane failure
        raise BlobFetchError(
            "blob_transport_failed", f"blob HTTP body read failed: {exc}") from exc
    if len(data) > max_blob_bytes():
        raise BlobFetchError(
            "blob_too_large",
            f"blob exceeds the {max_blob_bytes()} byte lane cap",
            status=413)
    actual = hashlib.sha256(data).hexdigest()
    if actual != full_sha:
        raise BlobFetchError(
            "blob_digest_mismatch",
            f"blob digest mismatch: expected {full_sha}, got {actual}",
            status=422)
    return cache_blob_bytes(
        ws_dir, data,
        content_type=str(resp.headers.get("Content-Type") or "application/octet-stream").split(";", 1)[0],
        source="http")


def _fetch_via_turn_relay(ws, query: str, timeout_sec: float) -> BlobResult | None:
    base = str(os.environ.get("AGENTS_RELAY_URL") or "").strip().rstrip("/")
    token = str(os.environ.get("AGENTS_APPROVAL_TOKEN") or "").strip()
    if not base or not token:
        return None
    url = f"{base}/v1/workspaces/{ws.id}/blobs/{query}"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        resp = _urlopen_unary(req, max(5.0, float(timeout_sec)))
    except urllib.error.HTTPError as exc:
        raise _read_http_error(exc, query) from exc
    except (urllib.error.URLError, OSError, TimeoutError, ValueError) as exc:
        raise BlobFetchError(
            "blob_transport_failed", f"local relay blob route unreachable: {exc}") from exc
    try:
        return _cache_http_response(Path(ws.dir), query, resp)
    finally:
        try:
            resp.close()
        except Exception:  # noqa: BLE001
            pass


def _hub_rows() -> dict:
    try:
        from .mgmt import _hub_rows as rows_fn

        return dict(rows_fn() or {})
    except Exception:  # noqa: BLE001 - no hub config is a valid isolated state
        return {}


def _fetch_http_hub(ws, query: str, hub_id: str, row: dict,
                    timeout_sec: float) -> BlobResult:
    try:
        from agents_relay.channel_client import hub_token

        token = hub_token(hub_id)
    except Exception:  # noqa: BLE001
        token = ""
    if not token:
        raise BlobFetchError(
            "blob_transport_failed", f"no usable credential for hub {hub_id}")
    base = str(row.get("hub_url") or "").strip().rstrip("/")
    device_id = str(row.get("device_id") or "").strip()
    if not base or not device_id:
        raise BlobFetchError(
            "blob_transport_failed", f"hub {hub_id} row is incomplete")
    req = urllib.request.Request(
        f"{base}/v1/workspaces/{ws.id}/blobs/{query}",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Device-Id": device_id,
        })
    try:
        resp = _urlopen_unary(req, max(5.0, float(timeout_sec)))
    except urllib.error.HTTPError as exc:
        raise _read_http_error(exc, query) from exc
    except (urllib.error.URLError, OSError, TimeoutError, ValueError) as exc:
        raise BlobFetchError(
            "blob_transport_failed", f"hub {hub_id} blob route unreachable: {exc}") from exc
    try:
        return _cache_http_response(Path(ws.dir), query, resp)
    finally:
        try:
            resp.close()
        except Exception:  # noqa: BLE001
            pass


def _fetch_via_hub_runtime(ws, query: str, timeout_sec: float,
                           requester_device: str = "") -> BlobResult:
    """Fan out to online workspace members through this process' hub."""
    try:
        from .wssync import _runtime

        rt = _runtime()
    except Exception:  # noqa: BLE001 - no serve runtime in one-shot processes
        rt = None
    hub = getattr(rt, "_hub", None) if rt is not None else None
    if hub is None:
        raise _NoChannelPeer()
    try:
        members = sorted(str(d) for d in _compiled_workspace_devices(ws) if d)
        online = set(hub.connected_devices())
    except Exception:  # noqa: BLE001
        raise _NoChannelPeer()
    errors: list[BlobFetchError] = []
    asked = 0
    for target in members:
        if target not in online:
            continue
        asked += 1
        frames = hub.rpc_call(
            target,
            "blob.fetch",
            {
                "workspace": str(ws.id),
                "digest": query,
                "target_device": target,
                **({"src_device": str(requester_device)}
                   if str(requester_device or "").strip() else {}),
            },
            timeout_sec=max(5.0, float(timeout_sec)),
        )
        try:
            return receive_blob_frames(Path(ws.dir), query, frames)
        except BlobFetchError as exc:
            if exc.code in ("device offline", "device disconnected", "rpc timeout"):
                exc = BlobFetchError(
                    "blob_transport_failed", f"blob rpc to {target} failed: {exc}")
            errors.append(exc)
            continue
        except Exception as exc:  # noqa: BLE001 - transport/generator failure
            errors.append(BlobFetchError(
                "blob_transport_failed", f"blob rpc to {target} failed: {exc}"))
            continue
    if not asked:
        raise _NoChannelPeer()
    # A target that refuses, serves corrupt bytes, or cannot be reached is
    # not proof that the digest is missing everywhere.  Surface those named
    # causes before the aggregate-missing conclusion; a clean not-found
    # from every asked member is the only missing_everywhere case.
    for preferred in (
            "blob_forbidden", "blob_digest_mismatch", "blob_protocol_error",
            "blob_incomplete", "blob_transport_failed"):
        for exc in errors:
            if exc.code == preferred:
                raise exc
    raise BlobFetchError(
        "blob_missing_everywhere",
        f"no online workspace peer could serve digest {query}")


def fetch_remote_blob(ws, digest: str, *, timeout_sec: float = DEFAULT_TIMEOUT_SEC,
                      requester_device: str = "") -> BlobResult:
    """Fetch through the workspace herd and return the verified cache row.

    On a hub this first uses the live channel fan-out.  On a spoke (and in
    one-shot processes) it uses the authenticated upstream hub HTTP route.
    Failure is never an empty body: callers receive a named BlobFetchError.
    """
    query = normalize_digest_query(digest)
    named_errors: list[BlobFetchError] = []
    transport_errors: list[BlobFetchError] = []

    try:
        return _fetch_via_hub_runtime(
            ws, query, timeout_sec, requester_device=requester_device)
    except _NoChannelPeer:
        pass
    except BlobFetchError as exc:
        if exc.code == "blob_transport_failed":
            transport_errors.append(exc)
        else:
            named_errors.append(exc)

    for hub_id, row in sorted(_hub_rows().items()):
        if not isinstance(row, dict):
            continue
        try:
            return _fetch_http_hub(ws, query, hub_id, row, timeout_sec)
        except BlobFetchError as exc:
            if exc.code == "blob_transport_failed":
                transport_errors.append(exc)
            else:
                named_errors.append(exc)

    # An upstream/hub aggregate answer is authoritative for the herd it can
    # see.  Prefer explicit names over a generic transport tail.
    for preferred in ("blob_missing_everywhere", "blob_forbidden", "blob_digest_mismatch"):
        for exc in named_errors:
            if exc.code == preferred:
                raise exc
    if named_errors:
        raise named_errors[0]
    if transport_errors:
        raise transport_errors[0]
    raise BlobFetchError(
        "blob_missing_everywhere",
        f"no workspace peer route could serve digest {query}")


def ensure_blob(ws, digest: str, *, timeout_sec: float = DEFAULT_TIMEOUT_SEC,
                requester_device: str = "") -> BlobResult:
    """Local-first digest resolution used by every read surface."""
    query = normalize_digest_query(digest)
    local = find_local_blob(Path(ws.dir), query)
    if local is not None:
        local.cache_hit = True
        return local
    proxied = _fetch_via_turn_relay(ws, query, timeout_sec)
    if proxied is not None:
        return proxied
    return fetch_remote_blob(
        ws, query, timeout_sec=timeout_sec, requester_device=requester_device)


def http_blob_fetch(ws, digest: str, *, local_only: bool = False,
                    requester_device: str = "") -> dict[str, Any]:
    """Relay HTTP hook: lookup/fetch then hand the verified path to relay."""
    try:
        query = normalize_digest_query(digest)
        if local_only:
            row = find_local_blob(Path(ws.dir), query)
            if row is None:
                raise BlobFetchError(
                    "blob_not_found",
                    f"workspace host has no local blob for digest {query}",
                    status=404)
            row.cache_hit = True
        else:
            row = ensure_blob(ws, query, requester_device=requester_device)
        return {
            "ok": True,
            "path": str(row.path),
            "sha256": row.sha256,
            "size": row.size,
            "content_type": row.content_type,
            "cache_hit": bool(row.cache_hit),
            "source": row.source,
        }
    except BlobFetchError as exc:
        return {
            "ok": False,
            "error": exc.code,
            "message": str(exc),
            "status": exc.status,
        }
    except Exception as exc:  # noqa: BLE001 - relay surface gets a named row
        return {
            "ok": False,
            "error": "blob_fetch_failed",
            "message": _error_reason(exc),
            "status": 503,
        }


def artifact_fetch_hook(ws, artifact_id: str, sha256: str):
    """agents-relay artifact hook backed by the content-addressed lane."""
    try:
        row = ensure_blob(ws, sha256)
    except BlobFetchError as exc:
        from agents_relay.artifacts import ArtifactFetchError

        raise ArtifactFetchError(exc.code, str(exc), status=exc.status) from exc
    log.info("artifact %s bytes resolved through blob lane: %s", artifact_id, row.sha256)
    return row.path
