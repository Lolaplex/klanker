# Evidence: perf-l1-swr-bootstrap

- `cd apps/web && pnpm exec tsc --noEmit`: 0 errors
- `cd apps/web && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/swrTabInstant.test.tsx`: 3/3 passed (0-ms cached first render on revisit + SSE background revalidation without clearing visible rows)
- `cd apps/web && pnpm test`: 1212/1212 passed
- `cd apps/web && pnpm build && pnpm check:budget`: PASS
