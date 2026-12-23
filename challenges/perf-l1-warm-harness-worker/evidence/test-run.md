# Evidence: perf-l1-warm-harness-worker

- `.venv/bin/python -m pytest -q -W default tests/test_perf_layer1.py tests/test_owner_devices_regressions.py tests/test_mgmt.py tests/test_remote_dispatch.py tests/test_blob_fetch.py tests/test_ws_deletion_tombstones.py tests/test_live_run_routing.py tests/test_e2e_serve.py`: 107/107 passed
- Measured macOS benchmark (`warm_worker.execute_turn` vs fresh `python -m klanker.turn`):
  - Cold subprocess spawn: 353.95ms
  - Warm worker reuse median: 6.43ms (55.0× faster)
