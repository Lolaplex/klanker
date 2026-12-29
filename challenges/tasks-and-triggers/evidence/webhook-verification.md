# tasks-and-triggers webhook verification (2026-12-29)

- Added authenticated incoming webhook trigger engine `src/klanker/webhook_triggers.py` (constant-time bearer hash / HMAC-SHA256 verification, fail-closed PermissionError on mismatch/disabled, `planned_rows` projection).
- `pytest tests/test_webhook_triggers.py -q`: 14/14 passed.
