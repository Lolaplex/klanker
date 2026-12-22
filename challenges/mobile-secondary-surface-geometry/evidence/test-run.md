# Evidence — mobile-secondary-surface-geometry (T4)

- `cd apps/web && pnpm exec tsc --noEmit`: exit 0
- `node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/mobileSecondarySurfaces.test.tsx src/pluginRibbonLayout.test.tsx`: 4/4 + 7/7 pass, 0 fail
- Full `pnpm test`: 1185/1185 pass, 0 fail
