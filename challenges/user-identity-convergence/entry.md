---
name: user-identity-convergence
area: wire
needs: []
accept: python -m pytest -q tests/test_user_convergence.py + two-host convergence roundtrip
surface: any
status: landed
evidence: D
provenance: maintainer decision 2026-12-11 — auto-converge approved over manual commands
---

# user-identity-convergence

Owner uid convergence across a fleet is currently manual: pairing
propagates `owner_user`/`owner_did` only at redeem time (agents-relay
PR #120+), fleets paired before that never converge, and the only
repair is operator commands (`agents-workspace user init/set-owner`
on the hub). Maintainer-ruled: this must converge automatically in
the background, like the rest of the user-plane migration machinery —
fresh pulls (cypoe) and existing fleets both, zero commands.

## Agreed design (maintainer-approved 2026-12-11)

**Wire:** hello frames carry the sender's `owner_user` uid in both
directions (spoke→hub on connect, hub→spoke in response). Both ends
learn the peer's owner identity at every connect, not just pairing.

**Convergence rule — content-following, never topology-following:**
1. Same uid → nothing.
2. Exactly one side's user store is content-bearing → the empty side
   adopts the content side's uid. This means a HUB can adopt a spoke's
   uid (the canonical case: user's real memory lives on their PC, the
   VPS hub is empty) — direction follows content, never hub authority.
3. Neither content-bearing → spoke adopts hub uid (deterministic).
4. BOTH content-bearing with different uids → NO automatic action,
   ever. Loud conflict state (SSE event + log + queryable endpoint)
   for operator resolution. Cross-owner merge is explicitly unbuilt
   future work.

**Freshness:** reuse the corrected freshness semantics from
agents-relay `fix/user-sync-activation` (schema-meta tables attr/kind
do not count as content; real datoms/tx do). Adoption only ever
re-points ownership for EMPTY stores — a content-bearing store is
never rewritten or abandoned silently.

**Timing:** runs on channel connect and in the boot reconcile,
idempotent. After adoption, `sync_hosts` reconcile
(`reconcile_owner_user_sync`) applies as already implemented.

## Acceptance

`tests/test_user_convergence.py` proves all four rule branches
hermetically, plus: adoption is a no-op when content exists on both
sides (conflict surfaced, nothing written); a second connect after
adoption converges to zero action; the empty-store adoption preserves
the adopting side's local non-user-plane state byte-identical.
Two-host roundtrip: empty hub + content spoke converge to the spoke's
uid and user sync flows end-to-end.

## Notes

Relay-side hello extension is additive — older peers simply never
send the field (feature-detect, same pattern as user:op detection).
The conflict state surface should reuse the migration SSE channel
pattern from `serve_boot.emit_user_split_event`.
EOF