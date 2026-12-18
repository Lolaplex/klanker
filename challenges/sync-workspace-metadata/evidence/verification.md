# Verification — 2026-12-19

Tree: klanker `70e29b7`.

Oracle: `tests/test_ws_metadata_sync.py` passes and an adopting spoke receives portable workspace metadata.

Measured:
- `python -m pytest -q tests/test_blob_fetch.py tests/test_inbox_sync.py tests/test_ws_metadata_sync.py tests/test_relay_tombstone_drain.py` -> 48 passed in 10.31s.

Implementation evidence:
- `ws:announce` carries portable metadata desired state (`repos`, `default_host`, execution triple, `default_persona`, `isolation`) with a canonical metadata digest in the fingerprint.
- Mixed-fleet behavior is pinned: metadata-free frames are legacy announces; partial/malformed metadata rejects before provisioning.
- `tests/test_ws_metadata_sync.py` verifies adopting-spoke metadata convergence, including repository metadata, default persona materialization, isolation, and execution state.

Landing commit: `339eafc` (board #276).
