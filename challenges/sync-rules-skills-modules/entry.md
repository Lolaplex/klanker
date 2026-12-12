---
name: sync-rules-skills-modules
area: serve
needs: [store-oplog-scrub-redelivery-defects]
accept: python -m pytest -q tests/test_rsm_sync.py + fleet convergence roundtrip
surface: any
status: landed
evidence: M
provenance: inventory audit + user-plane QA #11 — maintainer approved scope incl. schedules 2026-12-11
---

# sync-rules-skills-modules

The layered rule/skill planes sync nowhere: `<ws>/rules|skills|modules`
and `<user>/rules|skills|persona-templates` move only via the
deprecated blunt-LWW Plane-1 lane, or not at all (user plane has no
lane at all — grep-confirmed zero projection in usersync). Plus
`<ws>/schedules/*.json` routine manifests — maintainer called this out
explicitly as important: failover hosts cannot take over routines they
never receive, contradicting `execution.failover: standby` intent.
Consequence: a fleet owner's rules/skills diverge silently between
their own devices (the IDE-injected behavior differs per machine),
and workspace-shared skills don't reach members either.

## Design constraints

- Generalized file-collection projection machinery: one implementation
  parameterized by domain, same shape as memory projection —
  entity per file (`rule:<path>`, `skill:<path>`, `sched:<name>`,
  `ptmpl:<name>` — or a unified `ufile:<domain>/<path>` namespace;
  decide once, defend), content + meta datoms, LWW per file.
- LWW-per-file is SAFE here by usage pattern: single-owner fleet
  replication (devices don't edit the same rule simultaneously in
  practice), and shared-workspace skills are owner-curated. This is
  NOT the collaborative-document hazard the store audit warns about —
  but the conflict surface (last writer wins silently) must be
  documented in the commit.
- Same anti-echo/retraction/tombstone discipline as memory projection:
  per-host ownership attr, delete retracts, scrub-compatible, epoch
  interaction understood (user-split epoch must not block these lanes —
  they were never part of the memory scrub set).
- Schedules: replicate the MANIFEST only — `tick-state.json`, locks,
  and `routine-runs/` stay host-local (execution is single-owner;
  the definition travels, the runtime state doesn't). `routine-runs`
  content is a separate conscious decision — currently classified
  evidence-chain content, default: not replicated, document why.
- User-plane copies ride L2 (user:op frames, host-only ACL); workspace
  copies ride L1. Same machinery, two planes — mirror of memory.
- Modules: audit what modules actually are before including (they may
  be code-bearing — code in sync lanes needs a trust assessment;
  EXCLUDE if in doubt, document).
- Privacy: user-plane rules/skills must never enter workspace lanes;
  the zero-exception boundary applies exactly as for memory.

## Acceptance

- edit a rule on device A → device B's `load_rules()` serves it after
  one sync round, both planes
- delete propagates (tombstone, no resurrection across restart)
- skill added in workspace reaches a ws member
- schedule manifest failover: host B can enumerate routines created
  on host A (execution still owner-bound)
- echo test: no projection ping-pong across three hosts

## Notes

agents-memory's `load_rules()`/skills layering already resolves
user+ws correctly locally (post user-plane fixes) — sync is the only
missing piece, no read-path changes needed beyond the projection
materialization pattern used for memory.
EOF