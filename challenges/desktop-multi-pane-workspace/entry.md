---
name: desktop-multi-pane-workspace
area: web
needs: []
accept: "manual + playwright desktop spec: split two or more columns side-by-side (e.g. chat + plugin tab + overview/workspace view), resize divider, switch focus, persist layout per workspace across reload, and keep mobile (<768px) single-pane untouched"
surface: web
status: open
evidence: D
provenance: c6d24e0
---

# desktop-multi-pane-workspace

Scoping task for a VS Code–style multi-pane / split-column workspace on
desktop (`>= 768px`). Today at `c6d24e0` the center shell renders exactly one
`PrimaryView` at a time (`apps/web/src/App.tsx`), plus the single optional
right-hand `WorkspacePanel` drawer and draggable floating `320x256` plugin
overlays (`apps/web/src/plugins/mounts.tsx`). Users cannot view a chat beside a
native plugin (Notes, Mail, Calendar, Images), two chats side-by-side, or
Overview beside an active thread in anchored split columns.

## Scope

- **Pane tree / column model (desktop only, `>= 768px`):** ordered horizontal
  split columns (starting with 2–3 panes before arbitrary nested splits) with
  drag-resizable gutters and minimum readable column widths (`>= 320px`).
- **Any primary surface in any pane:** chat thread (bound to its own
  workspace/persona/session), Overview, Plugins gallery, native or workspace
  plugin tab (`notes`, `mail`, `calendar`, `image`, `builtin.*`), or Workspace
  view.
- **Explicit active-pane focus:** keyboard shortcuts (`Cmd/Ctrl+1..3`, split
  right, close pane), header breadcrumb / export / attention actions follow the
  focused pane unambiguously.
- **Per-workspace layout persistence:** pane list, active pane, and column
  ratios stored per `(instanceId, workspaceId)` in local UI state (client-local,
  never synced across form factors).
- **Mobile isolation:** viewports `< 768px` stay strictly single-pane full-screen
  tabs/pages; multi-pane state never bleeds into phone navigation or collapses
  a phone screen into cramped columns.

## Acceptance

1. Desktop Playwright test opens a chat and splits a plugin tab (e.g. Notes)
   and/or a second chat into side-by-side columns with a working drag divider.
2. Focus indicator tracks clicks and keyboard navigation; typing in the chat
   pane streams into that pane's session without resetting sibling panes.
3. Reloading restores the split layout and column widths for the workspace.
4. Mobile viewport (`390x844`) renders the single-pane layout with zero split
   chrome or horizontal overflow.

## Notes

- Reuse `PluginTabSurface` (`retainWhenHidden` semantics) and `ChatConsole` so
  each pane owns independent scroll/draft state without duplicating transport
  subscriptions (`useChatSync` needs per-pane session keys or shared cache).
- Coordinate with `WorkspacePanel` right-drawer width (`--workbench-width`) so
  opening the workspace drawer compresses or collapses gracefully instead of
  clipping panes on 1280px–1440px laptop screens.
