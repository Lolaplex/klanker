# cold-start-auth verification (2026-12-29)

- Audited `apps/web/src/services/api.ts`: every `Authorization: Bearer` site guards empty secrets.
- Added automated delayed-serve regression harness `apps/web/src/coldStartAuth.test.tsx`:
  - Cold boot with `state: "starting", token: null` emits zero `Bearer ""` requests.
  - Flip to ready auto-populates instances without reload and streams QuickAsk with mediated token.
  - `node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/coldStartAuth.test.tsx` -> pass.
