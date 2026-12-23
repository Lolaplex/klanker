# Evidence: shell-ia-wave-s2-attention-topbar

- `cd apps/web && pnpm exec tsc --noEmit`: 0 errors
- `cd apps/web && pnpm test`: 1212/1212 passed (including `mobileUx.test.tsx`, `u17ShellNav.test.ts`, `herderUiFinal.test.tsx`, `u05Consolidation.test.ts`)
- `cd apps/web && pnpm build && pnpm check:budget`: PASS
