---
kind: process
name: workspace-deletion
repos: [klanker, agents-store, agents-sync, agents-workspace]
anchors:
  - klanker:src/klanker/ws_lifecycle.py:write_workspace_lifecycle
  - klanker:src/klanker/ws_lifecycle.py:install_workspace_lifecycle_hooks
  - klanker:src/klanker/ownership.py:tombstone_user_workspace
  - klanker:src/klanker/ownership.py:restore_user_workspace
  - klanker:src/klanker/ownership.py:_has_unrestored_local_tombstone
  - klanker:src/klanker/ownership.py:reconcile_user_wide_state
  - agents-workspace:src/agents_workspace/workspace.py:Host
  - agents-store:src/agents_store/ingest.py:ingest
---
# Workspace Deletion

Workspace archive/delete is a two-plane lifecycle contract: the workspace's own synced store records `ws_meta:*`, and the owner user plane records the user-wide `user_ws` catalog tombstone. The pair prevents passive replication from resurrecting the id on hub or spokes.

## Source of Truth

- `ws_meta:lifecycle_state` is `active`, `archived`, or `deleted`, with timestamps, lifecycle host, and a monotonic `lifecycle_epoch`.
- `user_ws:<uid>/<ws>` carries role, origin host, status (`active`/`archived`/`deleted`), join/delete time, grant provenance, and its own lifecycle epoch.
- agents-workspace owns physical directory moves; klanker lifecycle hooks write durable truth before those moves.
- `reconcile_user_wide_state` is the subtraction-first fleet reconciler that applies tombstones and materializes only active rows.

## Sequence

1. The operator archives, hard-deletes, purges, or restores a workspace through the normal host/API surface.
2. Before mutation, klanker writes the workspace-store lifecycle row and the owner user-catalog row. Synced/shared workspaces fail closed if either durable truth write fails.
3. Sync workers for that workspace are quiesced so open SQLite handles do not block directory movement.
4. agents-workspace performs the physical archive/delete/purge/restore. Local-only workspaces may continue best-effort after a truth-write failure; synced/shared workspaces may not.
5. The pre-mutation drain carries the lifecycle truth to peers. User-plane replication carries the catalog tombstone independently.
6. On every peer, reconciliation first applies condemned rows: active copies archive, archived copies purge for deletion, and worker state retires.
7. Only after subtraction does catalog union materialize missing ACTIVE rows. `_has_unrestored_local_tombstone` consults append-only history and blocks passive creation unless a strictly newer active epoch proves explicit restore.
8. Restore is explicit: `restore_user_workspace` writes active state with a higher epoch before the directory returns, so ordinary enrollment cannot accidentally reopen a tombstone.

## Invariants

- Delete is terminal for passive enrollment; archive is non-materializing until explicit restore.
- Lifecycle epochs are semantic ordering and tolerate clock skew/replay better than wall-clock or HLC comparison alone.
- Both durable planes are required. A workspace-local row without the user catalog can be bypassed; a catalog row without workspace truth loses local transition context.
- Sync-applied physical transitions suppress fresh lifecycle writes to avoid echo storms.
- Snapshot install preserves user workspace tombstones that the snapshot omits.

## What Breaks If Changed

Materializing before applying tombstones recreates empty same-id shells and strands the archived store. Treating archive as a mere directory move loses convergence across offline peers. Allowing additive share/enrollment writes to flip status active resurrects deleted workspaces. Rewriting history instead of tombstoning breaks append-only replication and late-arriving datom handling.

Next: [workspace object](../objects/workspace.md), [user plane](../objects/user-plane.md), [cold bootstrap](cold-bootstrap.md).
