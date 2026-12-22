---
name: mobile-header-ws-host-parity
area: cli
needs: []
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/mobileUx.test.tsx src/u17ShellNav.test.ts src/workspaceSwitcherFooter.test.tsx src/hostPicker.test.ts"
surface: web
status: landed
evidence: M
provenance: klanker@da89f8a
---

# mobile-header-ws-host-parity

Mobile top header drifts from desktop shell parity: workspace switching disappears when the desktop sidebar collapses to the bottom tab bar, leaving passive text next to the Klanker mark; hard-coded 44px mobile grid columns collide with the two-button notification cluster and crowd out the host switcher; the mobile host control reimplements a divergent flat menu instead of reusing `HostPicker`; `Live voice` is pinned redundantly in the mobile top bar while also living in the composer and overflow sheet; and the `...` overflow sheet duplicates `Apps & Plugins` already owned by the bottom `More` tab.

## Acceptance

1. Reusable `WorkspaceSwitcherMenu` extracted from `WorkspaceSwitcherFooter` renders in `AdaptivePopover` (desktop) and `BottomSheet` (mobile) with switch, settings, share/invite, new workspace, and join workspace actions.
2. Mobile header replaces passive workspace text with an interactive workspace switcher trigger showing the active workspace label.
3. Mobile header grid accommodates the two-button notification cluster without crowding host/overflow controls; redundant pinned mobile Live voice button is removed (kept in composer + overflow).
4. Mobile host switcher reuses `HostPicker` (compact/icon mode) with full replica grouping, offline state, disabled current/locked row, and switch notes.
5. `Apps & Plugins` (`mobile-plugin-section`) is removed from the `...` overflow sheet.
6. `App.tsx` wires `workspaceLabel` and `workspaceLabelOf` into `SpecialistsTab` and `MissionsOverview` for T3 consumption.

## Notes

- Non-overlapping T1 slice of the Desktop vs Mobile parity audit (`klanker@da89f8a`).
- Keeps NeedsYou + NotificationCenter pinned in the top bar (nested BottomSheets close each other by design).
