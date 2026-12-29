# ADR 042: End-to-end op-log encryption (klanker#250)

- Status: **Proposed** (pre-code gate for the remaining wire/rollout work of klanker#250)
- Wave: 3.4 — `e2e-oplog-encryption` (`challenges/e2e-oplog-encryption/entry.md`)
- Depends on: `pairing-challenge-response`, `ws-invite-signed-grants`, `oplog-frame-signing` (all landed)
- Date: 2026-12-29

## Context

The hub sees every ws/user op in plaintext. Op-log fan-out in `wssync.py` /
`usersync.py` makes the hub a single point of disclosure: VPS compromise,
provider access, or verbose logs expose all workspace content. Frame signing
(`agents_sync.oplog_auth`, `oplog-sig-ed25519/1`) gives integrity — peers refuse
forged or rewritten ops — but no confidentiality. Only both together make the
hub genuinely untrusted.

Much of the crypto substrate already exists and this ADR adopts it rather than
re-designing it:

- `agents_sync.e2e` — v3 sealed op frames (`seal_op_frame` / `unseal_op_frame`),
  AEAD-bound to `(plane_id, ord, signer_did, key_gen)`; only routing metadata
  (`v`, `ord`, `plane_id`, `scope`, `signer`, `auth`, `e2e`) stays clear.
- `agents_sync.e2e_plane` — per-plane key files at `<host>/keys/e2e-<plane>-<id>.json`
  (inside the never-sync boundary), key generations, `rotate_plane_key`,
  keywrap distribution (`build_recipient_bundles` / `accept_keywrap_bundles`)
  using Ed25519→X25519 conversion of existing `agents_keys` device identities.
- `klanker.wshare` — signed `ws-grant-ed25519/1` grants minted with the device
  key on the invite path.

## Threat model

**In scope.** The hub is honest-but-curious or fully compromised: it reads
every frame it fans out, every row of its `store.db`, and its own logs. It may
store, replay, drop, delay, or reorder ciphertext. It may collude with a
revoked former member. It does **not** control any non-revoked member device's
host-only Ed25519 key.

**Guarantees.**

1. The hub learns nothing about op payloads beyond metadata it inherently sees:
   op timing, op sizes (ciphertext length), plane ids, member/signer DIDs,
   ordinals. This residual leakage is stated in the sync contract, not implied
   away.
2. A spoke verifies the frame signature (`oplog-sig-ed25519/1`) at its ingest
   gate **before** attempting decryption, and decryption is fail-closed
   (`unencrypted_e2e_plane`, `missing_e2e_key`, ord/signer/plane mismatch all
   raise). A compromised hub cannot inject plaintext, strip the `e2e` object,
   or downgrade a frame without loud refusal rows at every peer.
3. After a member is revoked and the key rotated, frames emitted post-rotation
   are undecryptable for the revoked device (it never receives the new
   generation's keywrap).

**Out of scope.** Endpoint compromise of a legitimate member (plaintext exists
at the edges by design), forward secrecy for pre-rotation history (a revoked
member keeps what it already decrypted — group-key re-encryption of history is
explicitly rejected as cost without benefit), traffic analysis on
timing/size/member-set metadata.

## Decision

### Key hierarchy

- **Workspace plane:** one symmetric group key per workspace, versioned by
  monotonically increasing `key_gen`, stored host-only at
  `<host>/keys/e2e-workspace-<id>.json`. The owner distributes the active
  generation wrapped per recipient device DID over the existing signed grant
  path: a `ws-grant-ed25519/1` grant carries the recipient's keywrap bundle
  (Ed25519→X25519 inside agents-wire). A recipient never sees another device's
  wrap; a revoked or never-invited device holds no wrap at all.
- **User plane:** per-user-DID encryption, keyed `e2e-user-<uid>`, distributed
  only to that user's own devices. User stores never use workspace fan-out
  (`usersync.py` contract), and their ops never carry a workspace-readable key.
  No cross-user key exists anywhere.
- No new keypairs per device: existing `agents_keys` Ed25519 identities anchor
  key agreement. Key material never enters datoms, frames, logs, or any synced
  domain — `keys/` is already inside the never-sync boundary and stays there.

### Wire and store impact

- **Relay frame contract.** E2E-enabled planes emit only v3 sealed frames. The
  hub treats `e2e` payloads as opaque bytes: it fans out ciphertext unchanged
  and never attempts ingest semantics. Receivers unseal at the ingest gate
  after signature verification, then hand plaintext to the normal
  agents-store ingest path. Hub-side ingest of datoms is impossible by
  construction — the hub store receives only what the sealed frame exposes.
- **`store_domains`.** No new datom attrs are introduced for key material.
  Rotation and distribution happen via grant/keywrap frames, not via datoms in
  any registered domain. `ensure_domains` is unchanged except for any
  revocation/grant bookkeeping attrs, which themselves contain only DIDs and
  key generations — never keys.
- **`msg_cursors.json`.** Offsets and ack cursors are ordinals over the frame
  stream; sealing does not change ordinals, so cursor semantics are unchanged.
  Re-delivery after loss re-sends ciphertext, which is idempotent under the
  existing `(actor, seq)` dedupe once unsealed.
- **Tombstones.** Tombstone semantics are plaintext-level and live inside the
  encrypted body. A tombstoned datom never appears on the hub because its
  datoms were never outside the ciphertext in the first place; edge-side
  projection and scrubbing are unchanged.
- **Never-sync boundary.** `keys/` (now including `e2e-*.json`), secrets vault,
  `users.json`, hub tokens — unchanged and reaffirmed. The key files are the
  crown jewels: they must never appear in any bundle, frame, log line, or
  syncable domain. `docs/ARCHITECTURE.md` is updated to state this explicitly.
- **Projections.** `msgsync` and evidence surfaces run on plaintext
  post-decrypt at the edges only. There is no hub-side plaintext
  materialization path, ever.

### Revocation and mid-stream rotation

Revoking a member is a two-step, in-order operation:

1. Owner removes the member (existing `wshare` path) **and** calls
   `rotate_plane_key`, minting generation `n+1`. Old generations are retained
   locally for decrypting pre-rotation history.
2. Generation `n+1` is distributed via fresh keywrap bundles to the surviving
   member set only.

Because frames are AEAD-bound to `key_gen`, a frame sealed under generation
`n+1` is undecryptable without the `n+1` key regardless of any other key the
attacker holds.

**Explicit falsifier:** *a device revoked mid-stream cannot decrypt any frame
emitted after the rotation.* The two-host acceptance test revokes a member
while ops are flowing, then asserts the revoked device — possessing
generations `1..n` — fails closed with `missing_e2e_key` (or never receives
the `n+1` wrap at all) on every post-rotation frame. A test that cannot
falsify this is not a gate.

### Hub-side ciphertext-only acceptance oracle

The oracle is hub-side evidence, never client self-report:

1. Dump every frame the hub relays during the test run and every row of the
   hub's `store.db`.
2. Assert zero plaintext: no datom values, no message bodies, no memory
   content — only the v3 routing metadata fields and ciphertext. The check
   greps frame dumps and DB rows for known sentinel plaintext strings injected
   during the run; any hit fails the gate.
3. Simultaneously, legitimate members must converge plaintext — confidentiality
   without convergence is just a broken sync.

## Rollout sequence

1. Wire sealing into `wssync.py` / `usersync.py` drain paths behind per-plane
   `enable_plane_e2e` opt-in; unsealing into the ingest gates. Hub fan-out is
   byte-opaque already and needs no crypto.
2. Distribution: attach keywrap bundles to `ws-invite-signed-grants` /
   `ws-grant-ed25519/1` minting and redemption; owner-side
   `wshare` mints bundles for the member set.
3. Revocation path: `unshare` triggers rotation + redistribution as one
   operator-visible step; failure to redistribute is loud, never silent.
4. Two-host acceptance harness implementing both oracles above; evidence
   artifacts land under `evidence/` per challenge discipline.
5. After bake-in: flip E2E to default-on for new workspaces; legacy plaintext
   workspaces remain readable but are flagged. `KLANKER_REQUIRE_SIGNED_OPS=1`
   style hardening env gets a sibling `KLANKER_REQUIRE_E2E=1` that refuses
   unsealed frames on enabled planes.

## Open decisions

- **Rotation epoch framing in `msg_cursors`:** whether cursors should record
  the `key_gen` at which they were taken to make post-rotation resync
  diagnosable, or whether ordinal-only cursors suffice because missing keys
  already fail loud. Lean: ordinal-only, since `missing_e2e_key` is already an
  unambiguous refusal.
- **Owner-compromise rotation:** if the owner device itself is revoked, the
  group key must be re-minted by a successor owner — ownership transfer
  mechanics are out of scope here and tracked separately.
- **Metadata reduction** (padding op sizes, batching timing): explicitly
  deferred; documented leakage, not a silent gap.

## Consequences

Positive: hub compromise no longer discloses workspace or user content; the
untrusted-hub posture claimed in the architecture docs becomes true rather
than aspirational. Negative: hub-side debugging loses payload visibility
(mitigated by edge-side traces); rotation adds a mandatory redistribution step
to membership changes; frames grow by AEAD overhead and the `e2e` envelope.
Failure mode is loud in both directions — no silent plaintext fallback exists
anywhere in the design.
