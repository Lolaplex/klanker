---
name: jarvis-continuum-threads
area: serve
needs: []
accept: a cross-device roundtrip proves one Jarvis input auto-routes into first-class thread:<id> rooms with isolated per-thread context, host pinning steerable from another device, a Thread Focus View, and live Thread Cards in desktop rail plus mobile switcher
surface: web
status: open
evidence: D
provenance: klanker@0529535
---

# jarvis-continuum-threads

Phase 3 large-scale UX evolution, pinned at `klanker@0529535`: one front door —
a single Jarvis input with a transparent routing pill — auto-routes work into
first-class `thread:<id>` rooms. Each thread owns isolated context, host pinning
(Antigravity-style execution affinity steerable from any device), a Thread Focus
View, and live cross-device Thread Cards in the desktop rail and mobile switcher.
Current claims are design-only (`evidence: D`); no implementation oracle has been
measured yet.

## Acceptance

The falsifying oracle is a two-client roundtrip, not self-report: submit through
the single Jarvis input, observe the routing pill name the selected `thread:<id>`,
then verify from a second device that the same live Thread Card appears, context
from another thread does not leak into the room, and changing the pinned host on
one device changes execution affinity observably on the other. The Thread Focus
View must open that same canonical thread rather than a copied projection.
`unmeasured` is a complete sentence until this roundtrip exists.

## Notes

- This is a UX/evolution slot, not permission to bypass the existing session-host
  safety contract; host affinity changes must remain explicit and authenticated.
- Thread Cards are projections of the canonical thread room, never parallel
  mutable copies.
- Ordering against `sync-single-chat-truth` is unresolved: a single chat truth
  may simplify the cross-device oracle, but this entry does not silently depend
  on it.
