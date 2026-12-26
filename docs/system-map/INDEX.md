# Cross-Repo System Map

Router for the living ICM-style map of klanker and the Lolaplex `agents-*` suite. Read the row, open one object, then one process: the Walk Test should take at most three reads.

## Repo ecosystem

| Repo | Layer | Responsibility |
| --- | --- | --- |
| `klanker` | surface | CLI/Web/Desktop shell, serve composition, sync runtimes, ownership projections |
| `agents-harness` | gate | per-turn loop, tool catalog, approvals, pre-exec session binding |
| `agents-relay` | hub | HTTP/SSE edge, pairing, device credentials, leases, channel fan-out |
| `agents-sync` | transport | op-log envelopes, peer cursors, snapshots, signer verification, E2E sealing |
| `agents-store` | log | SQLite `store.db`, append-only datoms, HLC ordering, ingest semantics |
| `agents-workspace` | root | Host/User/Workspace path and policy contract, vault boundary |
| `agents-wire` | contract | canonical JSON, HLC, signed envelopes/grants/snapshots, crypto profiles |
| `agents-terminal` | tool | policy-bound terminal/computer-use execution driver |
| `agents-memory` | feeler | local markdown memory, indexing, recall, MCP memory tools |
| `agents-traces` | feeler | append-only JSONL turn traces, session views, spill references |
| `agents-calendar` | feeler | CalDAV/calendar CLI and MCP lane |
| `agents-keys` | identity | host-only Ed25519 key custody and `did:key` signing helpers |
| `agents-voice` | feeler | speech output MCP/CLI |
| `agents-ears` | feeler | meeting/audio/screen capture and transcript search |
| `agents-browser` | feeler | minimal CDP browser automation and artifacts |

## Objects

- [Canonical Machine Identity](objects/machine.md) — physical host vs transport credential
- [User Plane](objects/user-plane.md) — private per-human replicated state
- [Workspace](objects/workspace.md) — ownership, membership, policy, lifecycle scope
- [Workspace Surface](objects/surface.md) — declarative workspace/user surface validation, rules budget, and quarantine
- [Op Log](objects/oplog.md) — datoms, ordering, cursors, signatures, encryption
- [Signed Snapshot](objects/snapshot.md) — cold-start/recovery state baseline
- [Blob](objects/blob.md) — digest-addressed bytes pulled on demand
- [Run Lease](objects/run-lease.md) — execution exclusivity and warm workers
- [Auth & Passkeys](objects/auth-passkey.md) — operator sessions and device/user proofs

## Processes

- [Device Pairing](processes/pairing.md) — two-sided enrolment and trust pinning
- [Cold Bootstrap](processes/cold-bootstrap.md) — admission, snapshot, parallel drain, calm UI
- [Fleet Rename](processes/fleet-rename.md) — canonical rename propagation and label healing
- [Turn Dispatch](processes/turn-dispatch.md) — host selection, forwarding, lease, execution
- [Live Stream](processes/live-stream.md) — cross-device run visibility and transcript merge
- [Workspace Deletion](processes/workspace-deletion.md) — tombstones that prevent resurrection

## How to keep fresh

1. Edit the nearest object/process whenever a named contract moves; anchors are executable references.
2. Run `python scripts/check_system_map.py` before pushing; use `--check-diff` for impact review.
3. Treat a failed anchor as drift to resolve deliberately — never delete the anchor merely to go green.
