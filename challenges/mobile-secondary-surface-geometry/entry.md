---
name: mobile-secondary-surface-geometry
area: cli
needs: []
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/mobileSecondarySurfaces.test.tsx src/pluginRibbonLayout.test.tsx"
surface: web
status: landed
evidence: M
provenance: klanker@da89f8a
---

# mobile-secondary-surface-geometry

Secondary web surfaces keep desktop-only fixed geometry on narrow mobile viewports: `WorkshopMap` squeezes its primary region beside a fixed `300px` machine dock, and floating plugin overlays in `plugins/mounts.tsx` use fixed desktop coordinates/widths (`w-80`, `{x:120, y:120}`) that overflow a 360px screen.

## Acceptance

1. `WorkshopMap` stacks self region and machine dock vertically at full width below `md`, scoping the fixed `w-[300px]` dock to `md+`, with all workspace actions (`New workspace`, `Join workspace`, `Open`, `Inbox`, `Settings`) reachable by tap without horizontal scroll.
2. Plugin overlays in `plugins/mounts.tsx` use viewport-aware widths and clamp initial/dragged x/y inside viewport bounds so overlays and close buttons stay reachable on 360px viewports while retaining floating draggable behavior on desktop.
3. Focused DOM/unit tests verify mobile stacking, button reachability, and overlay clamping.

## Notes

- Non-overlapping T4 slice of the Desktop vs Mobile parity audit (`klanker@da89f8a`).
- Geometry-only change; plugin contribution semantics stay untouched.
