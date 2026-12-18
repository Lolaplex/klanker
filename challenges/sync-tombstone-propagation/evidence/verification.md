# Verification — 2026-12-19

Tree: klanker `70e29b7`.

Oracle ruling implemented: propagating tombstones. Spoke-side deletes suppress the entity on hub/peers instead of requiring per-peer local deletes.

Measured:
- `python -m pytest -q tests/test_blob_fetch.py tests/test_inbox_sync.py tests/test_ws_metadata_sync.py tests/test_relay_tombstone_drain.py` -> 48 passed in 10.31s.
- `python -m pytest -q tests/test_wssync.py -k synced_persona_end_to_end_listing_and_delete` -> 1 passed, 69 deselected.

Implementation evidence:
- `tests/test_relay_tombstone_drain.py` reproduces the original failure class and proves `relay@<node>:<session>` tombstones drain upstream once under the local-origin contract.
- `tests/test_wssync.py` proves synced persona file projection visibility, peer delete propagation, archive/restore behavior, and tombstone retraction on restore.
- `src/klanker/msgsync.py` / `src/klanker/wssync.py` include relay-minted ops in the local-origin drain contract and propagate tombstone datoms.

Landing commits: `3185e92` (#327 relay tombstone drain), `ca3ff9d` (artifact/persona/session tombstone integrity batch), `530a9a8` (#293 artifact tombstones), `62ed5f5` (#261/#262 persona lifecycle registration).
