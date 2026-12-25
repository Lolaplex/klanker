# Evidence: sync-v2-calm-ui-fleet

- `cd apps/web && pnpm exec tsc --noEmit`: 0 errors
- `cd apps/web && pnpm test`: 1218/1218 passed (including `syncV2CalmUi.test.tsx`, `wsTree.test.ts`, `userSync.test.ts`, `w15DevicesInSettings.test.ts`)
- `cd apps/web && pnpm build && pnpm check:budget`: PASS (entry js 331.63 / 340.00 KiB)
