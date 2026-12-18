---
name: sync-workspace-metadata
area: wire
needs: [store-oplog-scrub-redelivery-defects]
accept: python -m pytest -q tests/test_ws_metadata_sync.py + adopting-spoke roundtrip
surface: any
status: landed
evidence: M
provenance: inventory audit 2026-12-11 — confirmed gap in ws:announce payload
---

# sync-workspace-metadata

`workspace.json`'s portable fields never replicate: `repos`
(slug/url/checkout_mode — paths stay host-local by design),
`default_host`, `execution.owner/failover/lease_sec`,
`default_persona`, `isolation`. The `ws:announce` frame already carries
label/policy/owner/sync_hosts — but not these. Consequence measured in
the audit: a freshly adopting spoke cannot execute faithfully — it
doesn't know the execution owner, failover stance, lease timing, repo
wiring, or which persona is default. This directly undermines the
`execution.failover: standby` design intent and the session:host
dispatch model.

## Design constraints

- Natural lane: extend `ws:announce` payload (it is already the
  workspace-metadata gossip channel, fingerprinted and diffed by the
  share reconcile). Assess payload size — repos lists are small,
  execution config is tiny. If announce grows too fat, a `wsmeta:`
  datom lane in the store is the fallback — decide and defend.
- `repos` entries must NEVER carry host-local paths — the schema
  already refuses `path` keys; the wire form keeps that invariant.
- Execution ownership is authority-sensitive: a spoke adopting
  `execution.owner` must treat it as the owner's claim, and the
  existing dispatch conflict resolution (leases, 409 passthrough)
  stays authoritative — sync informs, it does not command.
- Immutable-vs-mutable ruling: these are mutable but tiny — one
  JSON-blob attr or announce-version fingerprint, never per-field.
- Privacy: shared workspaces broadcast this to all members — all
  fields above are non-secret by construction (verify: no tokens/paths).

## Acceptance

- adopting spoke ends up with faithful repos/execution/default_persona
  after the first announce roundtrip (test harness: two-host gate or
  focused unit roundtrip)
- changing execution config on the owner converges on the peer
- peers with divergent local execution config follow the owner's
  claim for owner-owned fields while host-local overrides (if any
  exist) survive — document which fields are owner-authoritative vs
  host-local in the commit

## Notes

Cross-check `workspace share`/`PATCH /v1/workspaces/<id>` write paths:
they emit `workspace.changed` SSE + `ws_policy_changed_fn` today —
the announce fingerprint must cover the new fields or the reconcile
never fires on metadata-only changes.
EOF