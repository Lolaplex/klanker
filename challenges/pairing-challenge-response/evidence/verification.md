# pairing-challenge-response verification (2026-12-29)
- Enforced strict device key-auth (`RELAY_REQUIRE_DEVICE_KEYAUTH=1`) in `agents-relay` PR #178: copied bearer token without private key refused loudly with HTTP 401 `keyauth_required`; 120s nonce TTL + replay cache pinned in `NonceStore`.
- `agents-relay` `pytest tests/test_did_pairing.py -q`: 12/12 passed.
