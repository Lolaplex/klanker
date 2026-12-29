---
name: ws-signing-keys
area: wire
needs: []
accept: a hub that adds a member on its own is rejected by every other device
surface: any
status: landed
evidence: M
provenance: board agents-keys#3
---

# ws-signing-keys

Frames and invites are signed. Whether workspace membership itself is cryptographic, as the older plan asked, is not verified.

## Acceptance

Forge a membership row at the hub and watch the devices.

## Notes

Check against oplog-frame-signing and ws-invite-signed-grants first, it may be done.
