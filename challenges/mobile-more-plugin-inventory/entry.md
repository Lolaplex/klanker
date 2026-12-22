---
name: mobile-more-plugin-inventory
area: cli
needs: []
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/pluginRibbonLayout.test.tsx src/plugins.test.ts src/main3PrimaryRail.test.tsx src/herderUiFinal.test.tsx"
surface: web
status: landed
evidence: M
provenance: klanker@da89f8a
---

# mobile-more-plugin-inventory

The mobile 4th bottom tab is labelled `More` (puzzle icon) but opens a page titled `Plugins` that duplicates first-class bottom tabs (`Specialists` shortcut card and `builtin.missions` installed plugin row), creating three competing plugin inventories across bottom `More`, first-class tabs, and the `...` overflow sheet.

## Acceptance

1. Below `md`, the destination surface title and aria-label truthfully read `More`; at `md+`, they remain `Plugins`.
2. Mobile view groups `Surfaces` (Computer Use) separately from `Installed plugins` and removes the redundant `Specialists` shortcut (`plugin-gallery-open-specialists`).
3. `builtin.missions` sets `contributions.sidebarDefault = false` so `PluginHost.tabs()` still exposes it while `PluginHost.ribbonEntries()` and the gallery no longer duplicate the first-class Missions tab.
4. Search and real plugin tab/overlay actions remain intact and tested.

## Notes

- Non-overlapping T2 slice of the Desktop vs Mobile parity audit (`klanker@da89f8a`).
- Pairs with `mobile-header-ws-host-parity` (which removes `Apps & Plugins` from the `...` overflow sheet) so mobile has exactly one canonical plugin inventory.
