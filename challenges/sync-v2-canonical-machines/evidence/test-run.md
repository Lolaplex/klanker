# Evidence: sync-v2-canonical-machines

- `Lolaplex/agents-relay#156` merged to `dev` (`759c0a3`, CI 2/2 green): hub `host_label` precedence + `update_hub_label()` + `update_device_labels_by_host()` + `local_ipc: true`
- `.venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py tests/test_owner_devices_regressions.py tests/test_mgmt.py tests/test_ownership_wave2b.py tests/test_ws_deletion_tombstones.py tests/test_live_run_routing.py tests/test_e2e_serve.py tests/test_perf_layer1.py tests/test_usersync.py`: 103/103 passed
- `cd apps/desktop/src-tauri && cargo check`: PASS
