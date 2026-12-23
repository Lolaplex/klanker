---
name: shell-ia-wave-s3-pinnable-nav
area: cli
needs: [shell-ia-wave-s2-attention-topbar]
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/main3PrimaryRail.test.tsx src/pluginRibbonLayout.test.tsx src/plugins.test.ts"
surface: web
status: landed
evidence: M
provenance: klanker@202673f
---

# shell-ia-wave-s3-pinnable-nav

Wave S3 of the Shell IA Grand Plan (`klanker@202673f`): unify Desktop Primary Rail and Mobile Bottom Bar onto one extensible `navEntry` contribution registry without resurrecting `PluginTabStrip` or making the mobile bottom bar horizontally scrollable.

1. **Single `navEntry` Contribution Registry:** Core fixed items (`Chat`, `Missions`, `Specialists`) plus plugin-contributed `{ id, title, icon, badge, defaultPinned }` entries feed both `PrimaryRail` and `MobileTabBar`.
2. **Desktop Rail:** Displays Core + all user-pinned plugins (vertically scrollable when many) + `Plugins` manager at the bottom.
3. **Mobile Bottom Bar (Finite, Thumb-Stable — Max 5 Slots):** Displays `Chat` · `Missions` · `Specialists` · `[up to 1 user-pinned favorite plugin]` · `More`. Never horizontal-scrolls.
4. **Canonical `Plugins` / `More` Manager:** Activates the existing persisted `saveRibbonOrder` storage with real Pin/Unpin + Reorder controls and hides already-pinned items from duplicate launch lists.

## Acceptance

1. Pinning a plugin (e.g., `Workshop` or `Meet`) promotes it into the Desktop Rail and (up to slot budget) Mobile Bottom Bar, persisted via `saveRibbonOrder`/pin state.
2. Mobile Bottom Bar never exceeds 5 thumb targets and never horizontally scrolls.
3. `Plugins` / `More` serves as overflow + pin/reorder manager without duplicating pinned core tabs.
4. `PluginTabStrip` stays retired; `tsc --noEmit` 0 errors and all rail/plugin tests pass.

## Notes

- Depends on `shell-ia-wave-s2-attention-topbar`. Designed to integrate cleanly with `jarvis-continuum-threads` (Phase 3).
