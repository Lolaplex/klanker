# Evidence: sync-v2-telemetry-state

- `.venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py tests/test_mgmt.py tests/test_usersync.py`: 103/103 combined suite passed
- Verified `GET /v1/sync/status`, SSE `sync.state`, and `shared_externally` / `sync_state` annotations on workspaces & sidebar
