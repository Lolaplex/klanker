---
name: sync-v2-snapshot-bootstrap
area: serve
needs: []
accept: ".venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@9eecfc9
---

# sync-v2-snapshot-bootstrap

Promote signed store snapshots (`agents-sync/snapshot_sync.py`) from compaction-floor escape hatch to the default cold-start bootstrap fast path, drain workspaces concurrently with immediate post-ack continuation instead of 60s tick pacing, and skip blocking on `USER_SPLIT_LOCK_WAIT_SEC` once migration has already completed.

## Acceptance

1. `agents-sync` `opdist.deliver()` uses `snapshot_builder` on cold cursors (`since == 0`) above threshold with fail-safe fallback to normal op replay.
2. `WsSync` and `UserSync` wire cold-start snapshot bootstrap, drain multiple workspaces concurrently, and continue draining immediately after acks while backlog remains.
3. Already-migrated hosts do not block boot on `USER_SPLIT_LOCK_WAIT_SEC`.
