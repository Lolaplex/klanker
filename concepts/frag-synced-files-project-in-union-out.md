---
type: concept
id: frag-synced-files-project-in-union-out
provenance: W15-03 persona two-way sync - personas were the last file-only domain that never crossed the op-log
ts: 2026-11-29
---

Belief: a synced file domain crosses the op-log in one direction only —
project in, union out, never write back.

Files under a workspace (persona manifests, memory documents, trace
events) are the local write surface. The store is the sync transport.
The two must never write into each other circularly: the tick projects
file state into datoms; readers union disk + synced datoms; nothing
ever materializes remote datoms back into local files. Measured why:
write-back creates a loop where a peer's projection becomes your file
becomes your projection — the same class of echo storm the msg:* domain
avoided by never writing traces from datoms.

The projection contract, proven on personas (project_personas in
migrate.py, mirrored from project_memory/project_traces):

- origin actor is `proj@<node>:<domain>:<id>`, origin_seq is the file's
  mtime_ms — idempotent reprojection dedupes on ux_tx_origin for free.
- a high-water clamp prevents cursor loss or delete/restore cycles from
  reusing a lower seq.
- delete is a first-class datom (`<domain>:deleted = "true"` tombstone),
  and restore retracts it. A missing local file must never tombstone a
  foreign peer's projection — projection ownership is scoped by actor
  prefix.
- secrets and host-local filesystem paths are scrubbed recursively
  before anything enters the store; malformed local files can never
  become destructive delete cursors.
- far-future mtimes are skipped loudly rather than minting invalid or
  pinning hybrid-logical-clock seqs.

The read contract, implemented in agents-relay: disk rows win overlaps
(local override beats sync), tombstones suppress even disk rows, and
synced-only rows are marked so the UI can tell provenance. Editing a
synced-only row seeds a local override file with portable fields only —
the edit API must never accept privileged or arbitrary keys into that
seed. Turns executing a synced-only persona receive its portable fields
through the existing prompt channel; no persona file is ever written
just to run a turn.

Open: inbox policy (`accepts_messages`/`allow_peers`) and team-inbox
enumeration still read disk manifests only — synced-only personas are
not fully policy-enforced for handoffs until those readers union too.
