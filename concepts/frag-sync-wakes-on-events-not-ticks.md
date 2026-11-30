---
type: concept
id: frag-sync-wakes-on-events-not-ticks
provenance: W15-02 live two-host debugging - op-level convergence existed while users saw nothing without Ctrl+R
ts: 2026-11-29
---

Belief: sync reactivity is event-driven; the periodic tick is a safety
net, never the primary wake.

A sync system that converges in the store but surfaces nothing is
indistinguishable from a sync system that does not work. Measured
2026-11-29 on a live hub/spoke pair: datoms converged correctly in both
directions, yet users experienced one-way or broken sync because three
wake sources were missing — turn completion never kicked projection (up
to TICK_SEC lag), ingest never told the local SSE bus (no UI update
without reload), and ws:announce/revoke never emitted workspace.changed.

The ruling: every event that *produces* syncable data or *consumes* it
is a wake source. Turn end (lease release) kicks SyncRuntime.notify()
inside the existing debounce window. Ingest emits source-tagged local
events (session.changed / store.changed / workspace.changed) so the UI
truth follows the store within the debounce window. The tick stays at
its interval as the backstop for out-of-band writes (CLI edits, crashed
processes) — it is not load-bearing for interactivity.

Echo discipline is part of the contract: any event a sync subsystem
emits about its own work must carry `source: "sync"`, and that same
subsystem must ignore its own echo as a wake. Without the tag, ingest
re-wakes the drain, the drain re-ingests, and the loop hides behind
correct-looking logs. Foreign writes (local edits through the serve
surface) carry no tag and remain wake sources.

The UI half of the contract: sync writes land as store datoms and never
move file timestamps, so any poll keyed on file mtimes is blind to them.
Cache lanes react to invalidation events; open views revalidate on
domain invalidation, not on their own schedule.

Settled (W15-03): persona:* ingest emits persona.changed with
source: "sync", and local non-sync persona.changed events are wake
sources for the projection tick — same echo discipline as every other
domain. Open: whether bursts of store.changed should coalesce into one
session refresh per workspace per debounce window rather than one per
batch.