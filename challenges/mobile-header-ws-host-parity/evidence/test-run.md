# Evidence — mobile-header-ws-host-parity (T1)

- `cd apps/web && pnpm exec tsc --noEmit`: exit 0
- `node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/mobileUx.test.tsx src/u17ShellNav.test.ts src/workspaceSwitcherFooter.test.tsx src/hostPicker.test.ts`: 56/56 pass, 0 fail
- Full `pnpm test`: 1185/1185 pass, 0 fail
