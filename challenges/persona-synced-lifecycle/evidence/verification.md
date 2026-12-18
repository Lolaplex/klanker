# Verification — 2026-12-19

Tree: klanker `70e29b7`.

Oracle: deleting a synced-only persona succeeds, remains absent after resync/restart, and restore retracts the tombstone honestly.

Measured:
- `python -m pytest -q tests/test_wssync.py -k synced_persona_end_to_end_listing_and_delete` -> 1 passed, 69 deselected.
- `python -m pytest -q tests/test_migrate.py -k "persona_delete or malformed_persona_delete"` -> 1 passed, 108 deselected.

Implementation evidence:
- `tests/test_wssync.py` proves a persona projected only through sync is visible through agents-relay's read union on the peer, deletion removes it there, archive state does not move the manifest into a host-local trash directory, restore re-materializes it, and tombstone restoration ordering is pinned.
- `tests/test_migrate.py` proves delete tombstones are minted and later live projections retract them even with coarse mtimes; malformed local persona files cannot tombstone foreign rows.
- `src/klanker/migrate.py` and `src/klanker/wssync.py` carry the projection/tombstone lifecycle.

Landing commits: `62ed5f5` (#261/#262 persona lifecycle), `f04d09b` (session/persona delete sync hardening), `ca3ff9d` (integrity batch).
