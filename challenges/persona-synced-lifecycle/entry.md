---
name: persona-synced-lifecycle
area: serve
needs: []
accept: DELETE /v1/personas/<id> on a synced-only persona (no disk manifest) returns success, the persona stays absent after a hub resync and a serve restart
surface: daemon
status: landed
evidence: M
provenance: agents-relay@c472765 (rogue shcpy persona 2026-11-23)
---

# persona-synced-lifecycle

`list_personas` unions disk manifests with synced `persona:*` datoms in
`store.db`, but `delete_persona` originally only archived a disk
directory — a synced-only persona (projected from a peer, no local
manifest) listed but deleted with `404 unknown persona`. Observed live:
a rogue `shcpy` row next to `{id:"default", name:"shcpy"}` that the UI
could not remove. `c472765` added `tombstone_persona` (writes
`persona:deleted='true'`, mirrors `tombstone_session` agents-relay#45)
and made delete succeed via tombstone alone for synced-only rows.
Measured live once — no scripted pin proves it survives resync cycles.

## Acceptance

Seed a `persona:*` datom into a ws `store.db` without a disk manifest
(the synced-only shape), then:

- `list_personas` shows it; `DELETE /v1/personas/<id>` returns success
  with `"archived": "tombstoned"`;
- `list_personas` no longer shows it;
- a simulated resync replaying the original `persona:*` ops does not
  resurrect it (the tombstone wins `v_current`);
- a serve restart leaves it absent.

Fails on 404, on resurrection after resync, or if a disk-manifested
persona delete stops archiving its directory.

## Notes

- `persona:deleted` tombstones are `relay@<node>` origin — **not** in
  `LOCAL_ACTOR_KINDS`, so they are spoke-local by design and do not
  push upstream (same contract as session tombstones). Deleting the
  persona on every peer is `sync-tombstone-propagation`'s problem.
- `clear_persona_tombstone` exists for deliberate restore — the pin
  should cover that restore path too (tombstone cleared → persona
  lists again).
