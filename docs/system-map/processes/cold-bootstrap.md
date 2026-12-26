---
kind: process
name: cold-bootstrap
repos: [klanker, agents-relay, agents-store, agents-sync, agents-workspace]
anchors:
  - klanker:src/klanker/ownership.py:install_atomic_workspace_admission
  - klanker:src/klanker/ownership.py:reconcile_user_wide_state
  - klanker:src/klanker/wssync.py:SyncRuntime
  - klanker:src/klanker/wssync.py:apply_incoming_snapshot
  - klanker:src/klanker/usersync.py:UserSyncRuntime
  - klanker:src/klanker/mgmt.py:_sync_status_payload
  - klanker:apps/web/src/hooks/useSyncStatus.ts:useSyncStatus
  - klanker:apps/web/src/syncReactivity.ts:syncReactivityEffect
  - agents-sync:src/agents_sync/opdist.py:deliver
---
# Cold Bootstrap

Cold bootstrap is the path from a newly admitted machine to a calm, truthful UI: owner/fleet admission becomes effective first, signed snapshots avoid huge initial tails, workspaces drain in parallel, and the UI follows server-computed sync phase rather than guessing.

## Source of Truth

- `install_atomic_workspace_admission` closes the race between uid control-plane writes and legacy `workspace.json` projection reads.
- `reconcile_user_wide_state` materializes active catalog rows and applies archived/deleted rows before ordinary projection catches up.
- `SyncRuntime` owns workspace workers; `UserSyncRuntime` owns the private user-plane lane.
- `/v1/sync/status` is the fleet-wide calm projection with `phase`, hub connectivity, counts, user-plane state, and per-workspace rows.

## Sequence

1. Pairing completes and ownership reconciliation writes user catalog, machine, device, and compiled `sync_hosts` desired state.
2. Atomic admission lets the freshly paired credential pass `allows_device` as soon as the strict effective-device compiler proves it; the one-release JSON projection is not a blocking race.
3. The spoke opens its channel and receives `ws:announce` desired state. Missing active workspaces materialize as empty synced shells; tombstoned ids do not.
4. User-plane sync starts only for admitted host-role devices and drains signed `user:op` or `user:snapshot` frames.
5. For a cold peer whose tail exceeds `cold_snapshot_threshold`, the sender mints a signed snapshot. The receiver verifies and atomically installs it, then acks the signed head.
6. Incremental workspace tails resume after that head. Multiple workspace workers drain concurrently, bounded by the sync runtime's small thread pool.
7. Each worker observes progress into workspace state rows. Debounced `sync.state` SSE invalidates the shared UI lane without discarding the last visible status.
8. `useSyncStatus` revalidates `/v1/sync/status`; when counts and plane states settle, the UI shifts from bootstrapping/syncing to synced or remains honestly offline/error.

## Invariants

- Admission is atomic and fail-closed: compile uncertainty denies; it never waits open or falls back open.
- Snapshot installation is verified before state replacement and cursor movement.
- Archived or deleted catalog rows are subtraction-first and never materialize a replacement shell.
- SSE is an invalidation signal, not the status truth; the server payload remains authoritative.
- A disconnected hub is `offline`, never a false `synced`.

## What Breaks If Changed

Removing atomic admission produces transient 403s and partial bootstraps on new machines. Materializing before tombstones resurrects deleted workspaces. Serializing all workspace drains makes large fleets appear stuck. Treating SSE arrival as success can paint calm UI while tails are still missing.

Next: [signed snapshot](../objects/snapshot.md), [workspace deletion](workspace-deletion.md), [pairing](pairing.md).
