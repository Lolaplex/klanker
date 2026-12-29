---
name: cold-start-auth
area: serve
needs: []
accept: app booted while serve is still starting reaches ready: workbench lists instances and quick-ask completes a turn, no manual reload, no Bearer-empty request ever leaves the webview
surface: web
status: open
evidence: V
provenance: klanker@1812e04 (demolition exposed it — secret_get removed per §3.4)
---

# cold-start-auth

Removing the `secret_get` keyring fallback (§3.4 secret mediation)
exposed two dormant boot races dev had been masking: `localRelayFetch`
sent `Bearer ""` while `secretCache` was cold (401 → "no relay
connected", never retried), and `useInstances` never selected `local`
when the early `listKlankers` threw before serve adoption settled.
Fixed in `1812e04` — cold cache resolves through the mediated
`serve_status.token`, and `desktopBootstrap` resolve re-attempts
instance selection. Verified live once against the real boot path; no
automated pin reproduces the race — a regression would silently return
"no relay connected".

## Acceptance

A harness that delays/blocks serve readiness past the webview's first
`listKlankers` (e.g. serve_status 503s for N requests, or a fake
`/v1/*` returning 401 until token mediation completes), then:

- zero requests carry `Authorization: Bearer ""` (assert on the fetch
  shim or a request log),
- instances list populates once serve is ready without user action,
- a quick-ask turn issued right after first-ready streams tokens.

Fails if any empty-bearer request is emitted, if the instance list
stays empty after serve readiness, or if quick-ask 401s on its first
turn.

## Notes

- Fourth recorded instance in
  `concepts/frag-lifecycle-proofs-catch-what-unit-tests-miss.md` — unit
  tests passed while the real boot ordering broke.
- The pin belongs in `u20QuickAsk`-style vitest + a delayed-serve
  fixture, or a tauri-bridge smoke that boots the app against a
  stubbed serve — whichever can inject the readiness delay honestly.

Reopened 2026-12-29: Only verified in a mocked Node test (`coldStartAuth.test.tsx`), not demonstrated in a live desktop webview cold start while serve is warming.
