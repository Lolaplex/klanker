# Evidence — mobile-surface-labels-density (T3)

- `cd apps/web && pnpm exec tsc --noEmit`: exit 0
- `node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/missionsUi.test.tsx src/surfaceMobileParity.test.tsx`: 23/23 pass, 0 fail
- Full `pnpm test`: 1185/1185 pass, 0 fail
