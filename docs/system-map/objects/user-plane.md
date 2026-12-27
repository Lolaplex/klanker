---
kind: object
name: user-plane
repos: [klanker, agents-store, agents-sync, agents-workspace]
anchors:
  - klanker:src/klanker/usersync.py:UserSyncRuntime
  - klanker:src/klanker/account_merge.py:settle_merges
  - klanker:src/klanker/ownership.py:upsert_main_client_record
  - klanker:src/klanker/ownership.py:project_user_specialist_records
  - klanker:src/klanker/notifsync.py:project_notif_prefs
  - agents-store:src/agents_store/ingest.py:NEVER_SYNC_PREFIXES
  - agents-sync:src/agents_sync/oplog_auth.py:make_user_verifier
  - agents-workspace:src/agents_workspace/workspace.py:User
  - agents-workspace:src/agents_workspace/userplane.py:user_plane_memory
---
# User Plane

The user plane is one private per-human root at `<host>/users/<uid>/`. It carries memory, rules, skills, persona templates, specialists, calendar, `user.json`, `main_client.json`, and the user `store.db` across the owner's host fleet.

## Source of Truth

- `User` in agents-workspace owns the path and policy contract. `sync_policy` is only `local` or `synced`; user state can never be `shared`.
- `user.json.sync_hosts` is the non-empty host-device allowlist when syncing. Malformed policy reads fail closed to local/no hosts.
- Replicated control state lives in the user store: `user_machine`, `user_device`, `user_ws`, `user_specialist`, `main_client`, `notif_pref`, signer pins, memory/file projections, and portable preferences.
- `main_client` is the fixed singular default client profile; personal specialists are slugged rows projected to and from manifest files.

## Writers & Readers

- `UserSyncRuntime` drains `<host>/users/<uid>/store.db` over `user:op` and `user:ack` relay frames. It re-reads admission for every frame and retires workers when access disappears.
- When two own computers with different accounts are paired, the larger uid gives way (`account_merge.py`): the device takes the other uid at once, moves chats and memberships on the next reconcile, and copies files after the kept account has arrived. The old folder stays.
- User-plane migrations and reconciliation write machine/device/workspace catalogs. Notification save hooks write only allowlisted portable `notif_pref` state.
- Turn construction reads an explicitly resolved actor plane through `user_plane_memory`; shared workspaces, containers, and unresolved actors are planeless.
- `NEVER_SYNC_PREFIXES` (`local:`, `secret:`, `vault:`, `host:`) are filtered in both directions before datoms cross the wire.

## Invariants

- There is no ambient owner fallback in a shared or multi-member workspace. A supplied actor that cannot resolve locally means no user plane, never owner substitution.
- User stores never use workspace fan-out. Only host-role paired devices admitted by `sync_hosts` may receive `user:*` frames.
- Host-local channels, bot tokens, vault material, notification targets, private keys, and delivery state never replicate.
- `main_client` id and creation time are immutable; unknown or malformed profile shapes fail closed.
- User-plane envelopes are signed and verified in the `user:<uid>` scope, distinct from workspace scope.

## What Breaks If Changed

Widening user sync to workspace broadcast leaks private memory and preferences to guests. Reintroducing owner fallback crosses actor privacy boundaries. Treating notification delivery config as portable replicates secrets and host-specific targets. Renaming `main_client` or allowing multiples fragments the default execution persona.

Next: [machine identity](machine.md), [workspace deletion](../processes/workspace-deletion.md), [cold bootstrap](../processes/cold-bootstrap.md).
