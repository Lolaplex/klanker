---
name: sync-content-blob-fetch
area: wire
needs: [store-oplog-scrub-redelivery-defects]
accept: python -m pytest -q tests/test_blob_fetch.py + cross-host ref resolution roundtrip
surface: any
status: landed
evidence: M
provenance: inventory audit 2026-12-11 — three gaps one mechanism, maintainer approved as batch-2
---

# sync-content-blob-fetch

Three confirmed gaps share one root cause — content-addressed payload
bodies have no replication lane while their references do:

1. **trace spill bodies** (`traces/content/<sha>`): typed events
   replicate, but any field >20k chars arrives on peers as a dangling
   `<ref digest>` marker — `read_content` on a peer = permanently
   unavailable (`agents-traces replication.py:298-350`, zero fetch path)
2. **harness content clips** (`<ws>/content/`): paged tool bodies,
   same dangling-ref shape cross-host
3. **artifacts** (`artifacts/index.json` + files): turn payloads
   advertise artifact rows in stream metadata → broken links on every
   peer except the producing host (zero lane, not even deprecated
   Plane-1)

One mechanism closes all three: content-addressed blob replication.

## Design constraints

- Blobs are content-addressed (`<sha>` naming already) → immutable,
  dedupe-free, cache-safe. The right semantics are FETCH-ON-DEMAND
  with optional prefetch, not eager replication — bodies are large
  and mostly never read on peers.
- Fetch path: peer asks the ws member set (or hub) for a digest it
  lacks; TTL/cache in the existing `blobs/` local-ui storage class
  (re-derivable by design).
- Trust: digest-verified content (hash match IS the integrity proof);
  membership ACL same as the workspace lane it serves; never-sync
  boundary applies to anything the blob embeds (redaction already
  happens before spill at write time — verify, don't assume).
- Not op-log datoms: large inline values are exactly what the store
  audit flagged as structural amplification. Blobs travel as blobs.
- Interaction with compaction/absence: a digest that no live peer
  holds is unrecoverable — surface as named unavailability, never a
  silent empty read.

## Acceptance

- `tests/test_blob_fetch.py`: peer resolves a `<ref digest>` end-to-end
  (spilled trace field readable cross-host), artifact download link
  works on a non-producing peer, cache hit avoids re-fetch, missing
  blob surfaces a loud named error
- no eager replication: idle workspaces transfer zero blob bytes
- roundtrip through a real two-host setup or high-fidelity harness

## Notes

Batch-2 per maintainer ordering (after batch-1 lanes). The artifact
index itself is small structured metadata — it may belong in the
datom lane instead; decide during implementation whether index syncs
as datoms while bodies fetch as blobs (recommended) or both ride the
blob lane.
