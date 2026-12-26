---
kind: process
name: fleet-rename
repos: [klanker, agents-relay, agents-workspace]
anchors:
  - klanker:src/klanker/mgmt.py:_devices_route_impl
  - klanker:src/klanker/ownership.py:rename_user_machine
  - klanker:src/klanker/ownership.py:apply_replicated_machine_labels
  - klanker:src/klanker/ownership.py:update_device_labels_by_host
  - klanker:src/klanker/ownership.py:update_hub_label
  - klanker:apps/web/src/components/DevicesSyncTab.tsx:DevicesSyncTab
  - agents-relay:src/agents_relay/devices.py:update_device_labels_by_host
  - agents-workspace:src/agents_workspace/workspace.py:Host
---
# Fleet Rename

A rename changes the canonical replicated machine display name, then lets every local file projection heal. It is not a direct edit of peer registries and not a credential rotation.

## Source of Truth

- `user_machine:<uid>/<host_id>:display_name` in the user store is the fleet-canonical name.
- `PATCH /v1/devices/<id>` accepts either the physical host id or any credential id mapped to that machine.
- `PATCH /v1/host` is the local-self shortcut: it updates the host label, writes the canonical machine row, wakes user sync, and emits host/device change events.
- Local projections are `<host>/agents.json` (`host_label`), `<host>/clients/hubs.json` (outbound hub labels), and `<host>/clients/devices.json` (inbound credential labels).

## Sequence

1. The Devices UI or operator patches a device/host label.
2. `rename_user_machine` resolves the target as host id first, then as a credential id, rejecting unknown machines.
3. The canonical datom write updates display name and update time in the owner user plane.
4. `apply_replicated_machine_labels` immediately heals local projections without waiting for a remote echo.
5. User-plane replication carries the rename to admitted fleet hosts.
6. On each receiving host, reconciliation applies the same canonical name to self config when newer, hub-link labels, and every devices.json credential row bound to that host id.
7. `devices.changed` and `host.changed` events repaint connected clients; future host payloads read the healed rows.

## Invariants

- Credential ids and host id do not change. A rename is metadata only.
- Empty labels are invalid; unknown target ids are errors.
- The canonical datom wins over local file labels, but an applied-ordinal marker prevents stale replicated rows from overwriting a newer local self rename.
- Loopback credentials inherit the same machine name; they do not become separately renameable machines.
- Healing is idempotent: writing the same label again is a no-op.

## What Breaks If Changed

Editing only `devices.json` leaves outbound hubs and peer fleets stale. Treating a credential id as the rename key splits rows for multi-credential machines. Letting peers write each other's transport registries creates authority confusion and revocation bypasses. Losing label preservation during pairing replaces human names with URL or opaque ids.

Next: [machine identity](../objects/machine.md), [pairing](pairing.md), [user plane](../objects/user-plane.md).
