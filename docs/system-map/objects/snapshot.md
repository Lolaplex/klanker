---
kind: object
name: snapshot
repos: [klanker, agents-store, agents-sync, agents-relay]
anchors:
  - klanker:src/klanker/wssync.py:_cold_snapshot_threshold
  - klanker:src/klanker/wssync.py:export_snapshot_frame
  - klanker:src/klanker/wssync.py:apply_incoming_snapshot
  - agents-store:src/agents_store/snapshot.py:export_snapshot
  - agents-store:src/agents_store/snapshot.py:install_snapshot
  - agents-sync:src/agents_sync/snapshot_sync.py:build_snapshot_frame
  - agents-sync:src/agents_sync/snapshot_sync.py:apply_snapshot_frame
  - agents-sync:src/agents_sync/opdist.py:deliver
---
# Signed Snapshot

A snapshot is a signed current-state baseline for one workspace or user plane. It exists for cold-start fast path and compaction-floor recovery; ordinary incremental op tails remain the normal replication lane.

## Source of Truth

- `export_snapshot` captures one consistent live-state read: syncable current datoms plus a signed envelope carrying plane, plane id, floor ord, head ord, origin host, digest, signer, and issue time.
- Transport kind is `ws:snapshot` for `plane="workspace"` and `user:snapshot` for `plane="user"`. The strict frame keys are exactly `kind`, `envelope`, `datoms`, `plane`, and `plane_id`.
- `cold_snapshot_threshold` (default 50 in klanker) lets a keyed sender replace a large initial tail with one snapshot frame.
- Trust comes from fleet device DID directories plus the pinned `hub_did` recorded when the hub link was first paired; unsigned snapshots are not a compatibility mode.

## Writers & Readers

- `WsSync.export_snapshot_frame` and the equivalent user-sync path sign with the local device key and build the strict transport frame.
- `deliver` invokes the snapshot builder for cold peers or when a cursor falls behind the compaction floor.
- `apply_snapshot_frame` validates shape, delegates cryptographic/store verification, and only then advances the peer cursor to the signed head.
- `install_snapshot` verifies signer trust, plane binding, digest, cardinality, syncability, downgrade rules, and atomic replacement.

## Invariants

- Verification completes before the write lock; any failure leaves local state and cursors untouched.
- Installation is atomic. Baseline rows use an ordinal-shaped key below every post-head HLC write so later incremental facts win.
- User workspace lifecycle tombstones are preserved across snapshot replacement when the snapshot omits them.
- The peer cursor moves only after commit; ack loss simply redelivers the snapshot.
- A downgrade is refused unless explicitly allowed by a privileged caller.

## What Breaks If Changed

Accepting unsigned or wrong-plane snapshots lets a hub or stale peer replace the whole store. Moving the cursor before commit loses the incremental tail after a crash. Dropping lifecycle preservation can resurrect deleted workspaces. Treating `hub_did` as mutable conveniences turns trust pinning into a downgrade channel.

Next: [cold bootstrap](../processes/cold-bootstrap.md), [op log](oplog.md), [workspace deletion](../processes/workspace-deletion.md).
