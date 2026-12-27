---
kind: process
name: pairing
repos: [klanker, agents-relay, agents-keys, agents-workspace]
anchors:
  - klanker:apps/web/src/components/DevicesSyncTab.tsx:DevicesSyncTab
  - klanker:src/klanker/mgmt.py:hub_connect
  - agents-relay:src/agents_relay/pairing.py:create_pair
  - agents-relay:src/agents_relay/pairing.py:redeem_pair
  - agents-relay:src/agents_relay/channel_client.py:redeem_device
  - agents-relay:src/agents_relay/channel_client.py:connect_hub
  - agents-relay:src/agents_relay/devices.py:mint_device
  - agents-relay:src/agents_relay/devices.py:update_device
---
# Device Pairing

Two-sided pairing connects either a browser/client or a compute machine to a hub. The visible flow is `+ Add Device` on the already-linked side and `Connect Device` on the joining side; the cryptographic result is a scoped device credential plus a pinned hub link.

## Source of Truth

- In-memory `PairingStore` mints short-lived single-use codes/tokens in `web`, `remote`, `ws`, or `any` mode (`any` is decided at redeem: a device key pairs a device, no key signs in a browser), with per-IP failure rate limiting.
- `redeem_device` presents the pair credential, local label, canonical client host id, and when available the device `did:key` plus a signature over the pair credential.
- `devices.json` stores metadata and roles; bearer tokens live only in the host vault and are emitted once in the redeem response.
- `connect_hub` persists `<host>/clients/hubs.json` and preserves an already pinned `hub_did` across relinks.

## Sequence

0. Any computer can show the code, no server needed. If its serve only listens on loopback, the desktop app switches it to the network (`hub_mode`, auth stays on), restarts it and then shows the code.
1. The operator creates a pair on the hub. `remote` means owner-fleet compute host; `ws` means workspace-scoped guest grant; `web` is browser access.
2. The joining side redeems the code/token. Pairing v2 binds redemption to the joining device's private key, so an intercepted code alone is worthless.
3. The hub re-verifies ws invite authority at redeem time, validates signed workspace grants when present, and mints or reuses a device row.
4. Host-role pairing propagates owner identity metadata and fleet scrub-key material through the privileged response path; ws guests never receive either.
5. The joining host stores the returned credential in its vault, writes the outbound hub row, starts/reuses a channel client, and begins admission/bootstrap.
6. Re-pairing a known hub re-auths with the existing bearer. The hub updates the same row (`reused: true`) instead of minting a duplicate device.
7. Ownership reconciliation folds the new credential into `user_machine:<uid>/<host_id>` while preserving the human `host_label` as the machine display name.

## Invariants

- Pair once, share per workspace. Fleet pairing never implies workspace access; ws grants are explicit.
- A `ws_member` cannot upgrade itself through remote pairing unless an admin grant exists.
- Existing human hub labels win over URL-host placeholder labels; stored `hub_did` trust pins are never overwritten by a relink.
- Loopback/local IPC pairing marks the credential but does not create a second machine replica.
- Revoked devices cannot resurrect by reusing stale registry rows or remote mounts.

## What Breaks If Changed

Minting duplicate devices for every relink fragments machine identity and leaves old credentials valid. Dropping key-bound redemption makes pair codes bearer secrets. Overwriting `hub_did` permits trust-anchor substitution. Treating ws guests as fleet hosts leaks owner-plane identity and compute authority.

Next: [machine identity](../objects/machine.md), [cold bootstrap](cold-bootstrap.md), [auth model](../objects/auth-passkey.md).
