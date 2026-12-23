# Evidence: shell-ia-wave-s1-host-ios

- `cd apps/web && pnpm exec tsc --noEmit`: 0 errors
- `cd apps/web && pnpm test`: 1212/1212 passed (including `hostPicker.test.ts`, `wsTree.test.ts`, `wsShare.test.ts`, `mobileUx.test.tsx`, `w6MissionControlOmnisearch.test.tsx`)
- `cd apps/web && pnpm build && pnpm check:budget`: PASS (entry js 328.89 / 340.00 KiB)
