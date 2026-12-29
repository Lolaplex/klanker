# memory-abi-conformance verification (2026-12-29)
- Added `abi/conformance/010-search-delete-roundtrip.json` (add -> search -> delete -> post-delete absence) and synced bundled fixtures in `agents-memory` PR #68.
- `agents-memory` `pytest tests/test_abi_conformance.py tests/test_bundled_sync.py -q`: 5/5 passed (`"passed": 10`).
