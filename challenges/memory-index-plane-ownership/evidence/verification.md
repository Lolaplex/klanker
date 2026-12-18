# Verification — 2026-12-19

Tree: agents-memory `46e103f`; landing commit `e16f301` present.

Oracle: agents-memory pytest plane-index and projection-dedupe tests pass.

Measured in `agents-memory` repo:
- `python -m pytest -q tests/test_search_scope.py tests/test_user_plane_memory.py` -> 54 passed, 4 subtests passed in 18.02s.

Implementation evidence:
- `src/agents_memory/index.py` resolves index location through the same memory property as the scan root.
- `src/agents_memory/store.py` writes/searches plane-local indexes and dedupes canonical memory entities at the query merge choke; source beats projection copy, while copy still surfaces when no source exists.
- Shared workspaces resolve no user plane, so no user index is built there.

Landing commit: `e16f301` (#273 / agents-memory #52).
