---
kind: object
name: auth-passkey
repos: [klanker, agents-relay, agents-keys, agents-workspace]
anchors:
  - klanker:apps/web/src/components/AuthGate.tsx:AuthGate
  - klanker:apps/web/src/services/passkeyApi.ts:passkeyLoginVerify
  - agents-relay:src/agents_relay/web.py:write_auth_session
  - agents-relay:src/agents_relay/web.py:verify_cookie
  - agents-relay:src/agents_relay/webauthn.py:verify_assertion
  - agents-relay:src/agents_relay/webauthn.py:verify_registration
  - agents-relay:src/agents_relay/did_auth.py:verify_login_signature
  - agents-relay:src/agents_relay/pairing.py:PairingStore
---
# Auth & Passkeys

Owner authentication produces one relay session mechanism: a signed expiry value accepted as an HttpOnly cookie or bearer token. DID login, WebAuthn passkeys, and legacy-compatible token login all converge on that session shape.

## Source of Truth

- `AuthGate` is the web shell boundary. Strict mode presents DID/passkey/pair-code login; compat mode can still explain legacy token login.
- Relay cookies are HMAC-signed `expiry.signature` values. Strict mode signs with host-vault `RELAY_WEB_SESSION`, independent of refused legacy bearer secrets.
- Passkeys live host-only in `<host>/passkeys.json` mode `0600`; they never enter workspace or user sync.
- `RELAY_TRUST_PROXY=1` is the explicit opt-in that makes `X-Forwarded-Proto` authoritative for Secure-cookie decisions; otherwise clients could spoof their scheme.

## Writers & Readers

- WebAuthn registration is operator-only. Login is public but challenge-bound, single-use, exact-origin/rpIdHash validated, and anti-clone checked with monotonic nonzero sign counts.
- DID login verifies a 120-second single-use nonce over the relay login domain against owner, host, or registered operator-device DIDs — never `ws_member` guest keys.
- Pair-code redemption mints scoped device credentials. It is enrolment, not an owner web session, except for explicitly web-scoped redemption paths.
- `write_auth_session` issues the standard cookie and also returns the same value as a bearer session token for desktop/API clients.

## Invariants

- Strict auth (`RELAY_AUTH_MODE=strict`) refuses static legacy bearer/token login while signed device credentials, DID sessions, and passkey sessions continue.
- Challenges are single-use and expire; verification failures are loud and rate-limited.
- Cookie flags are `HttpOnly` and `SameSite=Lax`; `Secure` depends on actual or trusted-proxy HTTPS, never client assertion alone.
- Device tokens authorize agent-facing routes only and never mint or manage credentials.
- Passkey storage corruption is a diagnostic failure, not silent zero-passkey state.

## What Breaks If Changed

Reusing the legacy static secret to sign strict sessions lets a refused credential forge DID/passkey sessions. Trusting proxy headers by default downgrades Secure cookies. Syncing `passkeys.json` exposes credential metadata across machines and breaks host-local custody. Treating pair credentials as owner login confuses device enrolment with operator authority.

Next: [pairing](../processes/pairing.md), [machine identity](machine.md), [turn dispatch](../processes/turn-dispatch.md).
