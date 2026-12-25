# Evidence: sync-v2-atomic-admission

- `.venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py tests/test_owner_devices_regressions.py tests/test_mgmt.py tests/test_ownership_wave2b.py tests/test_ws_deletion_tombstones.py tests/test_live_run_routing.py tests/test_e2e_serve.py tests/test_perf_layer1.py tests/test_usersync.py`: 103/103 passed
- Verified atomic owner-fleet workspace admission and collision vs bootstrapping distinction in `mgmt.py`
