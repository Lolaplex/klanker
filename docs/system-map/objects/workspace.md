---
kind: object
name: workspace
repos: [klanker, agents-relay, agents-workspace, agents-store]
anchors:
  - klanker:src/klanker/ownership.py:compile_workspace_devices
  - klanker:src/klanker/ownership.py:upsert_workspace_member
  - klanker:src/klanker/mgmt.py:_workspace_share_meta
  - klanker:src/klanker/ws_lifecycle.py:write_workspace_lifecycle
  - klanker:src/klanker/wshare.py:_share_workspace_to_user
  - agents-relay:src/agents_relay/workspaces.py:get_workspace
  - agents-workspace:src/agents_workspace/workspace.py:Workspace
  - agents-workspace:src/agents_workspace/workspace.py:_read_sync_policy
---
# Workspace

A workspace is one data plane at `<host>/workspaces/<id>` with its own domains, workdir policy, `workspace.json`, member registry, and `store.db`. It is the unit of sharing; device pairing is the unit of fleet enrolment.

## Source of Truth

- `workspace.json` carries `sync_policy`, `sync_hosts`, `default_host`, `repos`, `execution`, label, persona, isolation, and origin host.
- `sync_policy` is `local`, `synced`, or `shared`. Missing, empty, malformed, or unknown values resolve to `local`; `local` never emits ops.
- `sync_hosts` is a closed projection of hub channel device ids, not physical host ids. The uid-aware compiler computes the effective member set from `ws_member` rows plus user device ownership.
- `ws_member:<ws>/<uid>` rows in the workspace store record role, grant provenance/signature, status, and update time.
- `shared_externally` is a derived UI/API classification: owner-fleet replication alone is not external sharing; another active uid or live `ws_member` transport credential makes it external.

## Writers & Readers

- Workspace CRUD and policy PATCHes write `workspace.json` through agents-workspace/agents-relay surfaces.
- Share commands and invite redemption write membership desired state; sync reconciliation emits `ws:announce`/`ws:revoke` control frames.
- `compile_workspace_devices` is the fail-closed ACL input for hub ingest, fan-out, hosts listings, and atomic admission.
- Lifecycle writers put `ws_meta:*` rows in the workspace store before archive/delete/restore mutations.

## Invariants

- Empty `sync_hosts` means zero remote devices, never an open workspace.
- `local` plus a non-empty host list is invalid on write; malformed reads fail closed rather than widening access.
- Personal fleet replication and external sharing are different facts. A `synced` workspace can be private to one uid; `shared` is multi-party semantics.
- Guest `ws_member` credentials are workspace-scoped and must never become enumerable compute hosts or grant issuers.
- Code checkout paths, host-local hardening, browser profiles, approval mode, and attached folders do not enter portable share metadata.

## What Breaks If Changed

Confusing host ids with credential ids admits the wrong endpoint or denies a freshly paired machine. Treating owner-fleet sync as external sharing wrongly strips user planes and marks private workspaces multi-party. Letting malformed policy default open leaks workspace state. Skipping the member compiler reintroduces stale `sync_hosts` as an independent authority.

Next: [workspace deletion](../processes/workspace-deletion.md), [turn dispatch](../processes/turn-dispatch.md), [op log](oplog.md).
