---
type: concept
id: frag-oplog-migration-requires-tombstone-scrub
provenance: auto user-split implementation - Phase 1-3 moved the files but legacy mem:* datoms stayed live in workspace stores, re-rendering and replicating as if nothing had migrated; evolved by the user-plane QA batch for epoch/terminal lifecycle edges
ts: 2026-12-11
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

A tombstone alone is not a resurrection boundary. Tombstones order only
the ops they know about; an unmigrated peer can project the same legacy
file later under a newer HLC. A migration that crosses the file boundary
therefore also writes a durable epoch datom through the same op log, and
projection treats split-shaped paths as inert whenever that marker is
present. The marker is migration metadata, never a `ws:<id>` entity:
`ws:` is already the board-pin namespace, and reusing positional entity
names overloads two unrelated identities.

Completion is terminal, not a perpetual file classifier. Once a
workspace's files leg completes, later split-shaped files are
workspace-local artifacts and automatic boots must not eat them again;
only an explicit operator force may move them once. Terminal does not
weaken store safety: failed scrubs retry, and split-shaped mem entities
that genuinely resurrect in the op-log are still tombstoned. Conversely,
workspaces born after the host boundary are not migration victims merely
because time passed — local creation time plus local origin is the
conservative heuristic, while peer-originated legacy workspaces remain
eligible for first migration no matter when they arrive.
