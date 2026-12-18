# Verification — 2026-12-19

Tree: klanker `70e29b7`; agents-relay `85256c8`.

Oracle: forged, expired, wrong-workspace, or untrusted-issuer grants refuse loudly; legitimate invite/join converges through member-set state.

Measured:
- agents-relay `python -m pytest -q tests/test_did_d5_d8_auth.py` -> 96 passed in 25.80s.
- klanker `python -m pytest -q tests/test_wssync.py` (as part of focused user/sync group) -> passed; targeted grant/invite paths are included in the 112-test group result.

Implementation evidence:
- agents-relay `tests/test_did_d5_d8_auth.py::TestSignedWorkspaceGrants` covers signed invite create/verify/redeem, wildcard and subject-bound proofs, revoked jti fail-closed behavior, expired/tampered/wrong-ws/untrusted-issuer refusal, ws_member non-minter refusal, and `RELAY_REQUIRE_SIGNED_GRANTS` strict mode.
- klanker `tests/test_wssync.py` covers `ws_grant_apply` invite redemption widening sync_hosts, retry while a member link is offline, shared-policy fan-out, stale-owner no-downgrade behavior, and explicit join adoption.

Landing commits: agents-relay `72ff5c3` / `92bfc15` (DID D5-D8 signed grants), klanker `1be5a23` / `a397e81` (signed-grant wiring and sync adoption).
