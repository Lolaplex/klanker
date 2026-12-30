---
name: ws-invite-signed-grants
area: wire
needs: []
accept: invite/join roundtrip on two hosts where a forged grant (wrong signature, wrong ws_id, expired) is refused loud and a legitimate join converges after one sync tick — verified by member-set inspection on both ends, not self-report
surface: any
status: waived
evidence: M
board: klanker#246
provenance: klanker@5615c52 wire scan 2026-12-10 (epic board klanker#244, card #246)
---

# ws-invite-signed-grants

Waived 2026-12-30: guests in a workspace and links to join it are gone. A workspace
is shared from person to person (`src/klanker/peers.py`), and the code and tests
of this entry were removed with the guests.

`klanker workspace invite` mints a ws-scoped pair code on the hub
(`src/klanker/wshare.py::cmd_ws_invite`; `mgmt.py` notes "the ws id
rides inside the token"). Whoever holds the code is a member — the grant
is bound neither to the inviter nor the invitee cryptographically, and
the hub is the sole authority on membership. Consequence: hub compromise
(or code leakage) is silent membership injection into any shared
workspace, and no participant can independently audit why a device is a
member.

## Acceptance

The invite is an owner-signed grant `(ws_id, invitee_did | wildcard,
expiry, owner_sig)`; join presents its own DID plus a signature. The hub
verifies the grant chain against the owner DID in the workspace
ownership announce before minting anything. Falsifiers: wrong signature,
swapped ws_id, expired grant — each refused with a named reason. The
legitimate path must still converge in one sync tick (klanker#147
one-step pair+grant semantics preserved).

## Notes

- Grant verification inputs come from the same `ws:announce` ownership
  path `_post_ws_announce` already uses — the announce itself wants
  signing eventually (`oplog-frame-signing`), but the grant chain is
  verifiable without it.
- Revocation interplay: an unshare must invalidate outstanding grants
  for that device, not just future ones.
- Board mirror: klanker#246 (wave-35). E2E key distribution (#250)
  reuses this grant path to deliver the workspace group key.
