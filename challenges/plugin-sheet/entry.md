---
name: plugin-sheet
area: serve
needs: [plugin-web-shell-host]
accept: sheet tab edits cells in a store-projection table; an agent turn writing the same table through the store shows the edit without reload (or via declared refresh); sheet.cell.write resolves through the registry; .json export of the table round-trips
surface: web
status: open
evidence: D
board: klanker#306
provenance: docs/plans/klanker-work-planes.md + eureka-engine web/app VisualSheet asset
---

# plugin-sheet

The eureka `VisualSheet` window: a cell-grid view over `agents-store`
table projections — same contract as calendar (§12.1): the plugin owns no
second data store, view chrome only in `state.json`.

## Acceptance

Create a table, edit cells, verify the row lands in the store projection;
an agent-side write to the same table appears in the sheet. `sheet.cell.write`
is a registry verb — a second plugin can call it. `trigger:sheet.row.added`
fires for flow consumers when a row lands.

## Notes

Tier `shadow-wc` for the grid from IR; a heavy grid may promote to
`nativeMount`. `file.open:application/x-sheet+json` gives sheet documents
an import/export edge without making them the system of record.
