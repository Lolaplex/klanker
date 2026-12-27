---
kind: object
name: machine
repos: [klanker, agents-relay, agents-workspace]
anchors:
  - klanker:src/klanker/ownership.py:user_machine_entity
  - klanker:src/klanker/ownership.py:reconcile_user_machine_directory
  - klanker:src/klanker/ownership.py:_is_loopback_transport_row
  - klanker:src/klanker/mgmt.py:_mark_stale_hosts
  - klanker:apps/web/src/components/DevicesSyncTab.tsx:DevicesSyncTab
  - agents-relay:src/agents_relay/devices.py:mint_device
  - agents-relay:src/agents_relay/channel_client.py:connect_hub
  - agents-workspace:src/agents_workspace/workspace.py:Host
---
# Canonical Machine Identity

A machine is the physical or OS-host identity `user_machine:<uid>/<host_id>` in the owner user store. A `device_id` is only one transport credential bound to that machine; one machine may accumulate several credential ids across pairing, hub links, and loopback IPC.

## Source of Truth

- `Host.host_id()` is canonical host identity: `agents.json["host_id"]`, then an existing agents-keys DID, then a freshly minted `host_<uuid>` persisted atomically.
- `user_machine:*` datoms in `<host>/users/<uid>/store.db` are the fleet-canonical directory. Fields include display name, role, OS, pubkey, credential ids, capabilities, status, sync mode, exclusions, pairing/revocation timestamps, and update time.
- `<host>/clients/devices.json` is the hub-local inbound credential registry. `<host>/clients/hubs.json` is the local outbound hub-link projection. Neither is fleet truth.
- Hub self-presentation is synthesized as a peer row keyed by the hub's own `host_id`; public peer payloads never expose tokens.

## Writers & Readers

- `reconcile_user_machine_directory` folds inbound registry rows, owner-marked outbound hub links, legacy `user_device` rows, and local self evidence into canonical machine rows.
- Pairing writers call relay `mint_device`/`update_device`; the spoke persists its outbound link through `connect_hub`.
- `apply_replicated_machine_labels` heals local `agents.json`, `hubs.json`, and `devices.json` labels after replication.
- Readers include the Devices UI, host picker, sync ACL compiler, revocation enforcement, and remote dispatch.
- `_mark_stale_hosts` flags workspace host rows as `stale: revoked|orphaned` against this directory; the host picker hides them, the share sheet still lists them as configured members.

## Invariants

- `host_id` names the machine; `device_id` names one credential. Never use a credential id as the canonical machine key when a host id is known.
- Loopback IPC credentials remain evidence of the same machine, never independent fleet replicas. `local_ipc` and same-`host_id` rows are excluded from replica/hub topology inference.
- A machine is `hub` only when this host actually terminates inbound non-loopback fleet or guest channels.
- Revocation is credential-level evidence merged into machine status; it must not erase the canonical mapping needed to enforce that revocation.
- Labels are projections. The canonical replicated `user_machine:display_name` wins over stale local file labels.

## What Breaks If Changed

Changing the entity shape or collapsing `host_id` into `device_id` splits one machine into phantom fleet members, breaks workspace admission, and can resurrect revoked credentials. Dropping loopback exclusion makes every desktop IPC endpoint look like a separate computer. Treating local label files as authoritative creates rename flip-flops across the fleet.

Next: [pairing](../processes/pairing.md), [fleet rename](../processes/fleet-rename.md), [user plane](user-plane.md).
