# portable-actor-identity verification (2026-12-29)
- Wired `upsert_known_as` write path across web, Telegram DM, and Discord DM owner ingress in `agents-relay` PR #178.
- `agents-relay` `pytest tests/test_portable_identity.py -q`: 9/9 passed (same person on Telegram + Web resolves to one member id, rooms never auto-bound).
