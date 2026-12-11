---
name: e2e-oplog-encryption
area: wire
needs: [pairing-challenge-response, ws-invite-signed-grants, oplog-frame-signing]
accept: two-host gate where the hub store and drained frames contain only ciphertext (measured on a hub-side frame/DB dump, not client self-report), legitimate members converge plaintext, and a member revoked mid-stream cannot read ops written after the revoke
surface: any
status: open
evidence: M
board: klanker#250
provenance: klanker@5615c52 wire scan 2026-12-10 (epic board klanker#244, card #250)
---

# e2e-oplog-encryption

The hub sees every ws/user op in plaintext (op-log fan-out in
`wssync.py`/`usersync.py`). It is a single point of disclosure: VPS
compromise, provider access, or verbose logs expose all workspace
content. Frame signing (`oplog-frame-signing`) gives integrity but not
confidentiality — the hub still reads everything. Only both together
make the hub genuinely untrusted. ed25519 keys convert to X25519
(libsodium, same curve), so the existing `agents_keys` identities can
anchor key agreement without a second keypair per device.

## Acceptance

Per-workspace group key; the owner distributes it encrypted to member
DIDs over the signed grant path (`ws-invite-signed-grants`). Ops are
encrypted before the drain; the hub fans out ciphertext; spokes decrypt
after signature verification. Oracle is hub-side evidence: frame dumps
and the hub `store.db` rows show ciphertext only. The revoke case is the
falsifier most likely to be cheated — key rotation on membership change
is part of the acceptance, not a follow-up. User-plane ops encrypt
end-to-end per user DID (no workspace fan-out ever).

## Notes

- Most invasive slot in the cluster: relay frame contract,
  `store_domains`, the sync contract in `docs/ARCHITECTURE.md`, the
  never-sync boundary, `msg_cursors.json` offsets, and tombstone
  semantics all move. ADR before code; this entry is the gap, not the
  design.
- Metadata leakage (op timing, sizes, member sets) remains visible to
  the hub even when payloads are ciphertext — say so in the contract
  instead of implying otherwise.
- Search/projection paths (`msgsync`, evidence surfaces) run on
  plaintext post-decrypt at the edges only; no plaintext materialization
  hub-side, ever.
- Board mirror: klanker#250 (wave-35).
