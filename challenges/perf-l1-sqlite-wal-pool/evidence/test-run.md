# Evidence: perf-l1-sqlite-wal-pool

- `.venv/bin/python -m pytest -q -W default tests/test_perf_layer1.py tests/test_owner_devices_regressions.py tests/test_mgmt.py tests/test_remote_dispatch.py tests/test_blob_fetch.py tests/test_ws_deletion_tombstones.py tests/test_live_run_routing.py tests/test_e2e_serve.py`: 107/107 passed
- Measured macOS benchmark (`klanker serve --no-auth`):
  - SQLite 50× reads: 68.82ms unpooled -> 7.35ms pooled (9.4× faster)
  - `/v1/sidebar` warm: 44.7ms -> 1.26ms (35.5× faster)
  - `/v1/devices` warm: 5.4ms -> 2.55ms (2.1× faster)
  - 5× parallel Settings burst: 127.2ms wall (114.1ms max) -> 32.97ms wall (31.32ms max) (3.9× faster)
