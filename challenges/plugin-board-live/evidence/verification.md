# plugin-board-live verification (2026-12-29)
- Added `src/klanker/kernel/board_presence.py` (`resolve_session_did`, `PresenceReporter` with state-change emission, pulse throttling, and fail-soft posting).
- `pytest tests/test_board_presence.py -q`: 14/14 passed.
