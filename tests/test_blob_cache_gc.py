"""klanker#292: the workspace blob cache is size-budgeted.

Pre-fix ``<ws>/blobs`` grew without bound.  The sweep evicts oldest-
mtime-first (reads refresh mtimes, so the order tracks real use), never
touches objects a live artifact index still references, logs every
eviction loudly, and leaves the cache digest-verified fetchable.
"""
from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path

import pytest

from klanker.blobfetch import (
    cache_blob_bytes,
    find_local_blob,
    sweep_blob_cache,
)


def _fill(ws_dir: Path, count: int, size: int, *, start: int = 0) -> list[str]:
    shas = []
    for i in range(start, start + count):
        data = bytes([i % 256]) * size
        res = cache_blob_bytes(ws_dir, data)
        shas.append(res.sha256)
    return shas


def _total(ws_dir: Path) -> int:
    objects = ws_dir / "blobs" / "objects"
    return sum(p.stat().st_size for p in objects.iterdir() if p.is_file())


def test_eviction_enforces_budget_oldest_first(tmp_path):
    ws = tmp_path / "ws"
    # 4 objects x 1000 bytes; budget 2500 -> at most 2-3 survive
    shas = _fill(ws, 4, 1000)
    # deterministic mtimes: oldest first in fill order
    for i, sha in enumerate(shas):
        obj = ws / "blobs" / "objects" / sha
        ts = time.time() - 100 + i
        os.utime(obj, (ts, ts))
    stats = sweep_blob_cache(ws, budget=2500)
    assert stats["evicted"] >= 1
    assert stats["bytes_freed"] >= 1000
    assert _total(ws) <= 2500 + 1000  # newest is never evicted
    objects = ws / "blobs" / "objects"
    # the oldest objects are gone, the newest survives
    assert not (objects / shas[0]).exists()
    assert not (objects / shas[1]).exists()
    assert (objects / shas[3]).is_file()
    # meta rows are evicted with their object
    assert not (ws / "blobs" / "meta" / f"{shas[0]}.json").exists()


def test_eviction_is_loud(tmp_path, caplog):
    ws = tmp_path / "ws"
    shas = _fill(ws, 3, 1000)
    for i, sha in enumerate(shas):
        obj = ws / "blobs" / "objects" / sha
        ts = time.time() - 100 + i
        os.utime(obj, (ts, ts))
    import logging

    with caplog.at_level(logging.WARNING):
        sweep_blob_cache(ws, budget=1000)
    assert any("eviction" in rec.message for rec in caplog.records)


def test_referenced_artifact_blobs_survive(tmp_path):
    ws = tmp_path / "ws"
    shas = _fill(ws, 3, 1000)
    for i, sha in enumerate(shas):
        obj = ws / "blobs" / "objects" / sha
        ts = time.time() - 100 + i
        os.utime(obj, (ts, ts))
    # the oldest object is still named by the live artifact index
    root = ws / "artifacts"
    root.mkdir(parents=True, exist_ok=True)
    (root / "index.json").write_text(json.dumps({
        "version": 1,
        "artifacts": {
            "art_0123456789abcdef": {
                "rel_path": "artifacts/files/art_0123456789abcdef.png",
                "sha256": shas[0],
            },
        },
    }), encoding="utf-8")
    stats = sweep_blob_cache(ws, budget=1000)
    assert stats["kept_referenced"] >= 1
    assert (ws / "blobs" / "objects" / shas[0]).is_file()


def test_cache_hit_refreshes_mtime(tmp_path):
    ws = tmp_path / "ws"
    sha = _fill(ws, 1, 512)[0]
    obj = ws / "blobs" / "objects" / sha
    old = time.time() - 500
    os.utime(obj, (old, old))
    res = find_local_blob(ws, sha)
    assert res is not None and res.cache_hit
    assert obj.stat().st_mtime > old + 100


def test_refetch_after_eviction_verifies_digest(tmp_path):
    """An evicted object re-lands through the same verified path — the
    cache may lose bytes but never correctness."""
    ws = tmp_path / "ws"
    data = b"roundtrip-body" * 100
    res = cache_blob_bytes(ws, bytes(data))
    sha = res.sha256
    stats = sweep_blob_cache(ws, budget=0)
    # budget 0 evicts everything except the newest — force with a second blob
    cache_blob_bytes(ws, b"second" * 100)
    sweep_blob_cache(ws, budget=1)
    assert not (ws / "blobs" / "objects" / sha).exists()
    # re-fetch (here: re-cache, as a fresh downstream fetch would) verifies
    again = cache_blob_bytes(ws, bytes(data))
    assert again.sha256 == sha
    found = find_local_blob(ws, sha)
    assert found is not None and found.sha256 == sha
    assert found.path.read_bytes() == bytes(data)


def test_placement_triggers_sweep(tmp_path, monkeypatch):
    ws = tmp_path / "ws"
    monkeypatch.setenv("KLANKER_BLOB_CACHE_BYTES", "1500")
    shas = _fill(ws, 3, 1000)
    # placement itself sweeps: after the third put the cache is at budget
    # (which object survives depends on near-equal mtimes — the invariant
    # is the budget, not the survivor)
    assert _total(ws) <= 1500
    assert sum(1 for sha in shas
               if (ws / "blobs" / "objects" / sha).is_file()) == 1
