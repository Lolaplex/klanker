# Verification — 2026-12-19

Tree: klanker `70e29b7`.

Oracle: `tests/test_mixed_host_heal.py` passes.

Measured:
- `python -m pytest -q tests/test_user_convergence.py tests/test_user_sync_ux.py tests/test_mixed_host_heal.py tests/test_cfg_lane.py tests/test_share_remote_role.py tests/test_wssync.py` -> 112 passed in 22.66s.

Implementation evidence:
- `src/klanker/wshare.py` implements `workspace privacy heal` as manual desired-state reconciliation for legacy mixed-host guest shares.
- The architecture document names the same operator flow.

Landing commit: `2dc6cdf` (board #286 privacy heal).
