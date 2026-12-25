# Evidence: sync-v2-snapshot-bootstrap

- `Lolaplex/agents-sync#23` merged to `dev` (`ef5770d`, CI 2/2 green): `cold_snapshot_threshold` fast path in `opdist.deliver()` (170/170 tests)
- `.venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py tests/test_usersync.py tests/test_e2e_serve.py`: 103/103 combined suite passed
- Verified parallel workspace drain, post-ack continuation wake, and `USER_SPLIT_LOCK_WAIT_SEC` skip on migrated hosts
