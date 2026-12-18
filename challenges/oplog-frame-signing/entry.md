---
name: oplog-frame-signing
area: wire
needs: [pairing-challenge-response]
accept: a fake op injected hub-side never reaches the spoke store (measured by store content after one drain cycle) while legitimate ops converge unchanged; unsigned or wrongly-signed frames are refused loud at the apply boundary
surface: any
status: landed
evidence: M
board: klanker#248
provenance: klanker@5615c52 wire scan 2026-12-10 (epic board klanker#244, card #248)
---

# oplog-frame-signing

Op-log sync frames (`src/klanker/wssync.py` SyncRuntime/WsSync spoke
drain + hub fan-out, `src/klanker/usersync.py` user:op/user:ack) are
unsigned. The hub can inject or rewrite ops and every spoke applies
them — hub compromise is total data control on all peers. Integrity
today rests entirely on TLS plus bearer tokens, both of which terminate
at the hub, which is exactly the party being defended against. This is
the integrity half of making the hub an untrusted relay (confidentiality
is `e2e-oplog-encryption`).

## Acceptance

Every frame carries author DID plus a signature over the canonical op
payload. Spokes verify against the member DID set (grants from
`ws-invite-signed-grants`) at the apply boundary, before anything lands
in the store. Oracle: inject a forged op hub-side, run one drain cycle,
diff the spoke store — absence of the forged op is the pass condition.
Revocation must invalidate signing power: an op signed by a since-
revoked device is refused even if the signature verifies.

## Notes

- The canonical-payload question is the real design work: op ordering,
  ts tolerance, and datom serialization must be pinned before signing,
  or verification failures become silent desync.
- `sync-tombstone-propagation` already names a "signed delete op" as
  one ruling option — the two slots share the signature envelope and
  should land one canonical format.
- User-plane frames (`user:op`) sign against the user DID, not the
  device set — per-user op-log rules apply (no workspace fan-out).
- Board mirror: klanker#248 (wave-35).
