---
type: concept
id: frag-oplog-migration-requires-tombstone-scrub
provenance: auto user-split implementation - Phase 1-3 moved the files but legacy mem:* datoms stayed live in workspace stores, re-rendering and replicating as if nothing had migrated
ts: 2026-12-10
---

Belief: in an append-only op-log store, moving a file never migrates its
datoms. Any migration whose artifacts have a datom projection is
incomplete until the orphaned datoms are tombstone-scrubbed — physically
redacted through the sanctioned scrub path that writes a PII-free
`tx(op='scrub')` plus a `scrubbed(e,T)` tombstone, so synced peers replay
the delete and late arrivals with `ord <= T` can never resurrect the
content. File moves alone leave the old copies live in `v_current`:
they keep rendering into projections, keep replicating to peers, and
keep surfacing in search — the migration is a lie told only to the
filesystem.

Two invariants follow. First, scrub ordering must precede sync runtime
start: a projection tick during the file leg re-datoms the moved files
and resurrects what the migration just redacted. Second, a scrub is a
one-way physical delete, so no migration may scrub without first dumping
the entity's full datom history to a host-local backup file — the
tombstone propagates everywhere, and the backup is the only copy that
never syncs. Redaction without that backup is data loss; migration with
it cannot lose data even in the worst divergence.
