# Evidence: shell-ia-wave-s3-pinnable-nav

- `cd apps/web && pnpm exec tsc --noEmit`: 0 errors
- `cd apps/web && pnpm test`: 1212/1212 passed (including `main3PrimaryRail.test.tsx`, `pluginRibbonLayout.test.tsx`, `plugins.test.ts`, `mobileUx.test.tsx`)
- `cd apps/web && pnpm build && pnpm check:budget`: PASS
