---
name: sync-v2-telemetry-state
area: serve
needs: [sync-v2-snapshot-bootstrap]
accept: ".venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@9eecfc9
---

# sync-v2-telemetry-state

Expose an honest sync state machine (`bootstrapping | syncing | synced | offline | error`) across `UserSync` and `WsSync` via `GET /v1/sync/status`, SSE `sync.state` events, and workspace metadata (`sync_state`, `shared_externally`).

## Acceptance

1. `GET /v1/sync/status` returns overall phase, hub connectivity, user-plane sync state, per-workspace sync state, and `synced_count` / `total_count` progress.
2. Workspace list / sidebar payloads accurately distinguish `shared_externally` (distinct external member `uid`s) from personal multi-device sync.
