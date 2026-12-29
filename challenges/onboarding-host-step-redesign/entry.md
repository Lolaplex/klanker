---
name: onboarding-host-step-redesign
area: cli
needs: []
accept: "pnpm --dir apps/web test -- onboarding"
surface: web
status: open
evidence: M
provenance: klanker@05574c5
---

# onboarding-host-step-redesign

The `SET UP THIS HOST` onboarding step (screenshot verified on `klanker@05574c5` macOS desktop) no longer matches Klanker's current workspace / instance / user-plane architecture. While the `ABOUT YOU` user setup step fits well, the `SETUP` step exposes a long host-centric sidebar (`LLM`, `STT`, `TTS`, `Vector DB`, `MCP / Skills`, `Host` Local/Remote toggle with `TEST TOKEN` + `HOST DID`, `Agents`, `Telegram`, `Discord`, `Instagram`, `agents-terminal`, `Policies`, `Workflows & schedules`) during first launch. That mixes cold-start instance onboarding with deep host administration that belongs in Settings.

## Acceptance

1. Replace or slim the `SETUP` onboarding step so it aligns with the workspace / instance / user-plane model (local workspace ready vs. connect/join an existing remote hub instance), without exposing raw `TEST TOKEN` / `HOST DID` or 12 host-config tabs during first launch.
2. Keep the `ABOUT YOU` user setup step intact.
3. Move deep host/channel/service configuration (`STT`, `TTS`, `Vector DB`, `Telegram`, `Discord`, `Instagram`, `Policies`, `Workflows & schedules`) strictly to Settings (or contextual empty states).
4. `pnpm --dir apps/web test -- onboarding` passes with updated coverage for the streamlined flow.

## Notes

- Observed during macOS first-run testing on `klanker@05574c5` alongside `macos-keychain-read-cache`.
- Related architecture docs: `docs/ARCHITECTURE.md` (workspace/user-plane separation).
- Coordinate with parallel `dev` work before changing shared onboarding components.

Reopened 2026-12-29: `host_pair_code` from `HostChoiceCard` has zero handlers in `src/klanker/onboarding.py` (remote join via pair code is unwired on backend) and no live-app first-run verification exists.
