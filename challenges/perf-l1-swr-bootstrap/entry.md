---
name: perf-l1-swr-bootstrap
area: cli
needs: []
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/swrTabInstant.test.tsx src/w15DevicesInSettings.test.ts src/userSync.test.ts"
surface: web
status: landed
evidence: M
provenance: klanker@1e8bbe0
---

# perf-l1-swr-bootstrap

Settings tabs (`Devices & Sync`, `Account & Security`, `AI Providers & Agents`), `SpecialistsTab`, and `MissionsOverview` fire fresh uncached HTTP waterfalls on every mount/tab switch, making tab switches feel sluggish even when data has not changed. Baseline measured on macOS (`klanker@1e8bbe0`): 5-request Settings burst takes 127ms locally and 1.5–10s over WAN/VPS.

## Acceptance

1. All Settings read tabs (`DevicesSyncTab`, `UserProfileSettings`, `ProvidersPanel`) plus `SpecialistsTab` and `MissionsOverview` read through `useSWR` with SSE-driven invalidation (`syncReactivity.ts`) so repeated tab switches render cached state immediately (0ms) and revalidate silently in background.
2. `SettingsPanel` prefetches peer tab data on idle/hover/open without blocking first paint.
3. Focused DOM tests in `swrTabInstant.test.tsx` prove instant cached render on revisit without flashing empty/loading states and clean invalidation on SSE events.

## Notes

- Part of 15× Speedup Layer 1 (`perf-l1-*`), scheduled alongside Shell IA Waves S1–S3.
