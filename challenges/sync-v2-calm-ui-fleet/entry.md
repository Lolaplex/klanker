---
name: sync-v2-calm-ui-fleet
area: cli
needs: [sync-v2-canonical-machines, sync-v2-telemetry-state]
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/syncV2CalmUi.test.tsx src/wsTree.test.ts src/userSync.test.ts src/w15DevicesInSettings.test.ts"
surface: web
status: landed
evidence: M
provenance: klanker@9eecfc9
---

# sync-v2-calm-ui-fleet

Make personal multi-device sync calm and invisible in the UI while consolidating device management onto one canonical fleet list with inline fleet-wide rename and honest bootstrap progress.

## Acceptance

1. Own user-synced workspaces render ZERO cloud/device-count badge (`☁ N`) in sidebar and workspace switcher; badges appear only for cross-user shared workspaces (`👥`), explicit local-only (`🔒`), active bootstrapping/syncing progress, or genuine errors/offline.
2. `DevicesSyncTab` renders one unified **Your Devices** list (VPS Hub, Mac, PC — zero duplicate loopback rows, zero raw hex fallbacks, zero `"This device via…"` synthetic labels) with inline Rename calling `PATCH /v1/devices/<id>`, full workspace exclusion list, live sync progress banner, and collapsed technical diagnostics.
3. Dead legacy label synthesis and redundant duplicate user-sync host picker clutter are cleanly removed.
