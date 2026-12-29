---
name: pairing-challenge-response
area: wire
needs: []
accept: two-host pairing roundtrip where every authenticated hub request carries a nonce signature; a request armed with a copied bearer token but no private key is refused loud — no unsigned fallback path exists
surface: any
status: open
evidence: M
board: klanker#245
provenance: klanker@5615c52 wire scan 2026-12-10 (epic board klanker#244, card #245)
---

# pairing-challenge-response

Hub auth is bearer tokens out of the host vault
(`agents_relay.channel_client.hub_token`, used in `src/klanker/mgmt.py`
and `src/klanker/wshare.py::_post_ws_announce`). Measured properties of
that design: a copied token is a complete device identity; tokens sit in
the vault, hub DB, and any log/trace that captures headers; the hub —
or anyone holding the token — can act as the device. Meanwhile ed25519
keys already exist on every onboarded host (`python -m agents_keys`
mint/sign/verify/prove, onboarding mints a `did:key` per user) but are
used only as identity *labels* (`src/klanker/turn.py` did lookup), never
as wire auth.

## Acceptance

Pairing mints or binds an ed25519 key per device; the DID is the device
identity. The hub issues a nonce, the device signs it, the hub verifies
against the pinned DID (`known-dids.jsonl` pinning already exists in
agents-keys). The falsifying test: replay a request with a stolen token
and no key — it must fail loud. A mode that silently falls back to
bearer-only auth fails the gate even if every legitimate path passes.

## Notes

- Bearer tokens may survive as revocable transport cookies, but must
  carry no identity weight. The oracle checks identity, not transport.
- Token theft resistance composes with the hub being honest-but-curious;
  confidentiality is the separate `e2e-oplog-encryption` slot.
- Nonce freshness window and replay cache live hub-side; pin the window
  in the contract, not in prose.
- Board mirror: klanker#245 (wave-35). `remote_dispatch` signing (#247)
  and frame signing (#248) both need this key binding first.

Reopened 2026-12-29: The hub refuses a copied token only with `RELAY_REQUIRE_DEVICE_KEYAUTH=1`, which nobody sets, so the unsigned fallback exists. Until 2026-12-29 the switch was not safe: one lost nonce request stopped a device for good. Next: when every device has that fix, make it the default for devices with a registered key.
