# Verification — 2026-12-19

Tree: klanker `70e29b7`.

Oracle: `tests/test_inbox_sync.py` passes and handoff state is visible across two hosts.

Measured:
- `python -m pytest -q tests/test_blob_fetch.py tests/test_inbox_sync.py tests/test_ws_metadata_sync.py tests/test_relay_tombstone_drain.py` -> 48 passed in 10.31s.

Implementation evidence:
- `src/klanker/inboxsync.py` projects persona inbox handoff files into `inbox:*` one-blob datoms, replicates tombstones, suppresses stale files, and prevents synced datoms from writing back into inbox files.
- Tests cover handoff result/delete replication, tombstone restore behavior, and concurrent resolution.

Landing commits: `bc19ecd` (board #275), `531acec` (post-QA hardening including inbox caps).
