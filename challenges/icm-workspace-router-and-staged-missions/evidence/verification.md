# icm-workspace-router-and-staged-missions verification (2026-12-29)

- Added `render_workspace_router_card` (strictly capped <=60 lines) and idempotent `sync_workspace_router_card` in `src/klanker/workspace_router.py`.
- Added cap (45 topics -> 59 lines), idempotency, stage progression, and cold-specialist Walk Test (<=3 file reads: WORKSPACE.md -> CONTEXT.md -> active stage artifact) in `tests/test_mission_router.py`.
- `pytest tests/test_mission_router.py -q`: 29/29 passed.
