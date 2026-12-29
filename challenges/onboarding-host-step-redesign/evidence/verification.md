# onboarding-host-step-redesign verification (2026-12-29)

- Slimmed `SET UP THIS HOST` in `apps/web/src/components/OnboardingFrame.tsx` + `apps/web/src/onboarding.ts` to local-workspace-ready vs join-existing-hub (URL + pair code), keeping `ABOUT YOU` intact and pointing advanced host config to Settings.
- Added 4 pinning tests in `apps/web/src/onboarding.test.ts` asserting no TEST TOKEN, HOST DID, or 12 deep host-config tabs appear on first launch.
- `pnpm --dir apps/web test -- onboarding` -> `1266/1266` passed (`21/21` in `onboarding.test.ts`).
