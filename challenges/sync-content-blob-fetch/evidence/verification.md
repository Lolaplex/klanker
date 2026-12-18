# Verification — 2026-12-19

Tree: klanker `70e29b7`.

Oracle: `tests/test_blob_fetch.py` passes and cross-host content references resolve on demand.

Measured:
- `python -m pytest -q tests/test_blob_fetch.py tests/test_inbox_sync.py tests/test_ws_metadata_sync.py tests/test_relay_tombstone_drain.py` -> 48 passed in 10.31s.

Implementation evidence:
- `src/klanker/blobfetch.py` implements the content-addressed fetch lane: local lookup, workspace-member ACL, hub fan-out/spoke upstream fetch, digest verification, `<ws>/blobs` cache, relay `blob.fetch` wiring, blob HTTP, and artifact-byte hooks.
- Tests cover hub fan-out, HTTP roundtrip, ACL denial, digest mismatch, cache behavior, and cross-host reference resolution.

Landing commits: `593f5ef` (board #278), `94f4b58` (size-budgeted cache eviction), `ca3ff9d` (integrity hardening).
