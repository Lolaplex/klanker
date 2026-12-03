---
type: concept
id: frag-sync-cursors-are-per-peer
provenance: W16E sync audit — multi-peer sync_events cursor drop, 2026-12-03
ts: 2026-12-03
---

Belief: sync cursor state is a per-(peer, direction) fact. A single
shared cursor file is never correct once a second peer exists, no matter
how contended the write path looks.

`sync_events/state.json` held one offset for every peer, so peer B's ack
advanced the offset past rows peer C had never been offered, and two
concurrent acks could regress each other. The same shape recurred in the
inbound direction: one `<peer>`-less pending file wedged by a single
malformed row blocked every peer's batch behind it.

Mechanical rule: when reviewing any sync/ replication cursor, ask "who
advances this?" If the answer is more than one peer, the key is wrong —
cursors, pending files and quarantine files must be keyed by peer, with
the legacy shared file migrated, never read, as authority.
