---
name: user-sync-operator-ux
area: serve
needs: []
accept: python -m pytest -q tests/test_user_sync_ux.py
surface: web
status: landed
evidence: D
provenance: klanker@208bea9 user-plane QA follow-ups
---

# user-sync-operator-ux

User-plane sync activates through pairing hooks and a boot reconcile
(`reconcile_owner_user_sync`), but the operator surface is silent:
`sync_hosts` has no editor UI, and hub links created before the
`owner_link` marker existed (`klanker@1167af1`) stay excluded from
spoke-side upload with only a log line (`usersync.py` reconcile) that
nobody running the desktop app ever sees. Measured on the production
host 2026-12-11: the reconcile only activated after a manual
`hubs.json` edit. The gap: a visible one-time nudge (web settings
banner or onboarding card) when unmarked legacy links exist, a
`klanker hub mark-owner <hub>` operator assertion command as the
zero-roundtrip alternative to re-linking, and a `sync_hosts`
viewer/editor in the Profile settings tab.

## Acceptance

`tests/test_user_sync_ux.py` proves: a host with an unmarked legacy
link surfaces the nudge state through whatever endpoint the UI
consumes; `mark-owner` writes `owner_link: true` exactly like a
redeem-time marker and the next reconcile unions the device id;
the sync_hosts editor refuses non-host device ids fail-closed.
The oracle is the test suite, not manual clicking.

## Notes

The owner_link marker semantics are load-bearing — see
`concepts/frag-credential-kind-is-only-knowable-at-redeem.md`.
The nudge must not auto-assert: unmarked links are ambiguous between
owner-fleet and ws_member credentials, and guessing wrong uploads the
owner user plane over a guest credential.
