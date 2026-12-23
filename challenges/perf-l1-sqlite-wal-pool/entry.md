---
name: perf-l1-sqlite-wal-pool
area: serve
needs: []
accept: ".venv/bin/python -m pytest -q -W default tests/test_perf_layer1.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@1e8bbe0
---

# perf-l1-sqlite-wal-pool

Every management HTTP request (`GET /v1/devices`, `/v1/sidebar`, `/v1/specialists`, `/v1/missions`) re-opens SQLite connections and runs schema/domain checks, degrading a 6ms single read by 19× (to 114ms) under just 5 concurrent requests on macOS (`klanker@1e8bbe0`).

## Acceptance

1. Introduce a thread-safe persistent read-only SQLite WAL connection pool and an `op_seq`/mtime-invalidated in-memory read-through cache for hot store projections (`ownership.py`, `mgmt.py`, `agents-relay` `workspaces.py`/`providers.py`).
2. Cache invalidates deterministically whenever `PRAGMA data_version` or store `op_seq` / file mtime advances (zero stale reads after writes).
3. Regression and benchmark tests prove concurrent 5× read bursts stay bounded and significantly faster than unpooled opens, with zero stale-read regressions.

## Notes

- Part of 15× Speedup Layer 1 (`perf-l1-*`).
