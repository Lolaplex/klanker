# Verification — 2026-12-19

Tree: klanker `70e29b7` (`dev` HEAD).

Oracle: a hub-side fake op never reaches a spoke store while legitimate ops converge; unsigned or wrongly signed frames refuse loudly at apply.

Measured:
- `python -m pytest -q tests/test_did_d3d4_qa_gate.py` -> 21 passed in 12.16s.
- `python -m pytest -q tests/test_oplog_auth.py` -> 3 passed in 1.66s.

The QA gate uses a real Spoke A -> Hub -> Spoke B harness and covers signed convergence with `origin_signer`/`origin_sig` preserved, hub tampering -> `bad_signature`, attacker-key forgery -> `untrusted_signer`, actor spoofing, cross-workspace replay, keyed unsigned downgrade, legacy-grace counting, revocation cutoff behavior, privileged signer rejection, and user-plane signed round trips.

Implementation evidence:
- `src/klanker/oplog_auth.py` verifies `agents-wire` Ed25519 op-log auth at the receiving peer ingest gate, never at hub fan-out.
- `src/klanker/wssync.py` and `src/klanker/usersync.py` pass signer/verifier hooks through the sync lanes.
- `KLANKER_REQUIRE_SIGNED_OPS=1` strict mode exists; keyed devices cannot downgrade to unsigned.
- `signer_rev:<did>` revocation rows replicate; post-cutoff frames refuse as `signer_revoked` while pre-cutoff history remains valid.

Landing commits: `f4f5755` / `26e062a` (#324/#331/#332), `d9369d3` (unsigned privileged revocation refusal), `0df0bd0` (#339/#340 fleet pubkey trust distribution).
