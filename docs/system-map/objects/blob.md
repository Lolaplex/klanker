---
kind: object
name: blob
repos: [klanker, agents-relay, agents-traces, agents-store]
anchors:
  - klanker:src/klanker/blobfetch.py:find_local_blob
  - klanker:src/klanker/blobfetch.py:fetch_remote_blob
  - klanker:src/klanker/blobfetch.py:ensure_blob
  - klanker:src/klanker/blobfetch.py:sweep_blob_cache
  - klanker:src/klanker/artifactsync.py:project_artifacts
  - klanker:src/klanker/kernel/blobs.py:BlobStore
  - agents-relay:src/agents_relay/channel_client.py:set_blob_fetch_provider
---
# Blob

Blobs are content-addressed byte bodies referenced by SHA-256. The op log carries metadata and digest references; payload bytes move only when a reader asks for them.

## Source of Truth

- Digest spaces include trace spill bodies, harness content clips, artifact files, and the workspace cache under `<ws>/blobs`.
- `artifact:*` datoms carry small metadata rows and portable workspace-relative paths. Artifact payload bytes never enter datoms.
- `<ws>/blobs` is a re-derivable cache with object bytes plus metadata; it is local-ui storage class, not replicated state.
- A complete reference is the full 64-hex SHA-256. Shorter queries may locate candidates, but use requires digest verification.

## Writers & Readers

- Artifact indexing projects metadata through `project_artifacts`; trace/harness producers emit digest references when their events replicate.
- `find_local_blob` searches existing digest spaces and cache. `fetch_remote_blob` tries workspace members through `blob.fetch` channel RPC on a hub or authenticated upstream HTTP on a spoke.
- `ensure_blob` verifies the complete digest, atomically places bytes in cache, and returns loud machine-named errors for missing/corrupt bodies.
- Relay owns only the transport dispatch surface; klanker registers the host provider and owns ACL, lookup, verification, and cache.
- `sweep_blob_cache` evicts unreferenced objects oldest-first under the byte budget while preserving bytes still named by live artifact references.

## Invariants

- The lane is passive. Background sync drains and metadata projections never eagerly replicate bodies.
- Bytes are immutable by digest; verification failure is an error, never an empty read or truncated fallback.
- Workspace membership ACLs gate remote fetches. Artifact id/path safety and digest validation remain enforced on HTTP download paths.
- Missing bytes are named `blob_unavailable`-class failures with provenance, not silent absence.

## What Breaks If Changed

Putting large bytes into datoms makes every peer replicate immutable payloads and destroys the bounded op-log budget. Fetching without digest verification turns cache poisoning into executable or displayed content. Eager background download reintroduces the bandwidth problem the pull-on-demand lane exists to prevent.

Next: [op log](oplog.md), [live stream](../processes/live-stream.md), [turn dispatch](../processes/turn-dispatch.md).
