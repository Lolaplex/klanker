---
name: sync-inbox-handoffs
area: serve
needs: [store-oplog-scrub-redelivery-defects]
accept: python -m pytest -q tests/test_inbox_sync.py + two-host handoff visibility gate
surface: any
status: landed
evidence: M
provenance: inventory audit 2026-12-11 — confirmed zero-lane gap, highest-value collaboration lane
---

# sync-inbox-handoffs

Persona inbox/handoff task files (`<ws>/personas/<p>/inbox/<task>.json`)
have NO Plane-2 lane: they move only through the deprecated blunt-LWW
Plane-1 file sync, or not at all. Confirmed by inventory audit: zero
datom projection exists. Consequence — in a cross-host shared workspace
the team inbox is single-host truth: task ownership, handoffs, wake
results (`done`/`failed` + `reply_summary`) are invisible on peers.
This is the highest-value missing collaboration lane: cypoe cannot see
or pick up tasks created on felix's host and vice versa.

## Design constraints (lane-pattern rules, apply to all new lanes)

These rules come out of the agents-store audit and are binding for
every new projection lane:

- **Mutable multi-field objects sync as ONE JSON-blob attr per tx**,
  never as fine-grained per-field attrs — `v_current` resolves per
  `(e,a)` not per tx, so concurrent multi-field writes interleave into
  mixed-version entities (the notif_pref workaround exists precisely
  because of this). Inbox tasks are mutable multi-field → one blob.
- **Immutable facts may be fine-grained.**
- Follow the proven pattern: project in (files → datoms each tick),
  union out (read-time merge, local wins ties), NEVER write back to
  the source file from synced datoms — materialize into a separate
  generated/overlay surface if needed.
- Entity ids: stable across hosts — task name is the natural identity
  (`inbox:<persona>/<task>`), same style as persona/memory projections.
- Deletes need a tombstone attr + propagation decision (see the open
  `sync-tombstone-propagation` card — coordinate, don't duplicate).
- Echo suppression per host like `mem:host` / persona projections.

## Acceptance

- `tests/test_inbox_sync.py`: task created on A visible in B's inbox
  listing (read-time union), handoff state transitions replicate,
  wake results (`done`/`failed`/`reply_summary`) replicate
- concurrent independent tasks on both hosts BOTH survive (no LWW
  loss across different task entities)
- two-host gate extended or a focused roundtrip test proves it
- `agents_workspace.inbox` peer policy semantics preserved (handoff
  ownership rules still enforced — sync replicates state, it does not
  weaken authority)

## Notes

The relay already has inbox HTTP surfaces (`POST .../inbox/<task>/handoff`,
`GET /v1/workspaces/<ws>/inbox` team feed) — they read local files today;
the read path must union datom state the same way session listings
already union store projections (`storeproj.py` is the pattern).
EOF