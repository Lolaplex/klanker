---
name: mobile-surface-labels-density
area: cli
needs: []
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/missionsUi.test.tsx src/surfaceMobileParity.test.tsx"
surface: web
status: landed
evidence: M
provenance: klanker@da89f8a
---

# mobile-surface-labels-density

Missions and Specialists surfaces display raw `ws_<hex>` workspace IDs in subtitles, badges, and empty states even though human workspace labels already exist in shell state. Additionally, `SurfaceShell` places title/subtitle and action buttons (`Refresh`, `+ New Specialist`) on a single non-wrapping row on mobile, truncating the heading to `Specialis...` / `workspace r...`.

## Acceptance

1. `SpecialistsTab`, `MissionsOverview`, and `MissionDetail` accept optional `workspaceLabel?: string` and `workspaceLabelOf?: (workspaceId: string) => string`, rendering human labels everywhere visible and falling back to raw IDs only when unlabelled.
2. `SurfaceShell` wraps action controls onto their own row below `md` so title/subtitle get full width on mobile without truncation while preserving the single-row layout at `md+`.
3. Focused DOM tests verify human labels (`mainpc` instead of `ws_0458a6092b45`), unlabelled fallback, and responsive header layout.

## Notes

- Non-overlapping T3 slice of the Desktop vs Mobile parity audit (`klanker@da89f8a`).
- Consumes `workspaceLabel` / `workspaceLabelOf` props wired by `mobile-header-ws-host-parity`.
