---
type: concept
id: frag-hub-is-an-untrusted-relay
provenance: klanker@5615c52 wire scan 2026-12-10 (epic board klanker#244)
ts: 2026-12-10
---

Belief: the hub is a relay, not a root of trust. ed25519 identities
already exist on every onboarded host (`agents_keys` mint/sign/verify,
onboarding mints a `did:key` per user) — but the wire runs on bearer
tokens and unsigned op frames, so today the hub can read, inject, and
rewrite everything, and a copied token is a full device identity. The
target shape: device identity = pinned DID, auth = signed nonce, op
frames = author-signed and verified at the apply boundary, invites =
owner-signed grant chains, payloads = end-to-end encrypted under a
per-workspace group key. Signing without encryption yields integrity but
no confidentiality; only both make the hub genuinely untrusted. Metadata
(timing, sizes, member sets) stays visible to the hub — the contract
says so instead of implying otherwise.

Why it exists: the wave-35 scan measured that keys are used only as
identity *labels* (`turn.py` did lookup, onboarding display) while every
trust decision at the wire is bearer-based. The gap is recorded as four
ordered slot-board entries (`pairing-challenge-response`,
`ws-invite-signed-grants`, `oplog-frame-signing`,
`e2e-oplog-encryption`) mirroring board cards klanker#245–#250.

Open questions: whether bearer tokens survive as identity-less transport
cookies or disappear; key rotation cost on membership change; how much
of the relay frame contract must version before ciphertext can fan out.
