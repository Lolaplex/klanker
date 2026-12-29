---
name: plugin-notes
area: serve
needs: [plugin-web-shell-host]
accept: notes tab edits a workspace note document; edits persist through the synced-store lane and reach other devices via normal workspace sync; simultaneous shell+agent edits converge without losing either
surface: web
status: open
evidence: M
provenance: user direction — notes as a first plugin pane; eureka-engine work windows as model
---

# plugin-notes

The notes pane — simplest possible real document surface: a workspace
note (or note list) edited in a tab, persisted through `synced-store`
state rows so it follows workspace sync to every member device. The
agent reads/writes the same rows through `state.*` verbs — no separate
storage, no export path.

## Acceptance

Type in the notes tab → row lands in the synced pile; a second device
(or a second browser session) sees the edit through normal sync. An
agent turn writing via `state.set` updates the open surface through the
`ui-state` delta, no reload. Conflict story is the rev/expected_rev
protocol — a stale write gets `conflict`, not silent overwrite.

## Notes

This is the deliberately boring first data plugin — it proves
synced-store convergence UX before richer panes (design-studio, DWA)
depend on it. Editor is plain `<textarea>`/contenteditable per the
no-canvas-editors non-goal.

Reopened 2026-12-29: Not offered to anybody: the plugin is missing in the package and has no entry point. Before that it needs a fix, because the list of notes is one record. Two devices that each add a note within seconds lose one of them, and a save writes without `expected_rev`.
