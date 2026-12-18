---
name: sync-tombstone-propagation
area: wire
needs: []
accept: TBD by ruling — either a spoke-side delete (session/persona) suppresses the entity on the hub and all peers (propagating tombstone), or the local-scoped contract is pinned with a documented per-peer delete procedure
surface: any
status: landed
evidence: M
provenance: klanker msgsync LOCAL_ACTOR_KINDS + agents-relay@c472765 (2026-11-23)
---

# sync-tombstone-propagation

Deleting a synced entity on a spoke writes a tombstone with
`relay@<node>` origin — and `relay@` is deliberately absent from
`LOCAL_ACTOR_KINDS = ("proj","import","bind","notif","map","board","state")`
in `klanker/msgsync.py`, so the spoke→hub `origin_only` drain never
pushes it upstream. Consequence (measured live): a persona deleted on
the workstation stays deleted *there* forever (the tombstone wins
`v_current`) but remains listed on the NAS and every other peer. Same
contract governs `tombstone_session` (agents-relay#45) — this is the
designed behavior, not an accident. Whether the design is *right* is
unresolved: "delete" that silently leaves the entity on peers is a real
user-facing lie, but propagating deletes over sync is a destructive
fan-out that needs care.

## Acceptance

First a ruling, then the oracle matches it:

- If propagation is the ruling: delete a synced persona/session on a
  spoke → after one drain cycle the hub's `store.db` suppresses it, and
  a second spoke converges to absent. Fails if any peer still lists the
  entity. Requires admitting a tombstone origin kind (or a signed
  delete op) into `LOCAL_ACTOR_KINDS` deliberately.
- If local-scope is the ruling: the contract is pinned — delete UX
  states the peer scope, and a documented per-peer procedure (or a
  hub-side delete verb) exists. Fails if delete quietly implies global
  effect while being local.

Either way the current state fails both readings: propagation isn't
implemented, and nothing surfaces the scoping to the user.

## Notes

- The drain filter lives at `klanker/src/klanker/msgsync.py:79`
  (`LOCAL_ACTOR_KINDS`); the `origin_only` path is the spoke→hub leg.
- Synced deletes are the sync layer's hardest correctness case —
  resurrection, ordering vs. later edits, and revocation semantics all
  ride on which direction is chosen. Do not pick the cheap reading.
