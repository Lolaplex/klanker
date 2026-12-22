# Evidence — mobile-more-plugin-inventory (T2)

- `cd apps/web && pnpm exec tsc --noEmit`: exit 0
- `node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/pluginRibbonLayout.test.tsx src/plugins.test.ts src/main3PrimaryRail.test.tsx src/herderUiFinal.test.tsx`: 40/40 pass, 0 fail
- Full `pnpm test`: 1185/1185 pass, 0 fail
