---
name: plugin-home
area: serve
needs: [plugin-web-shell-host]
accept: home tab renders workspace digest, open sessions, and due triggers from store/schedule data; it is the shell's default surface on load; a second client sees identical content via workspace sync
surface: web
status: open
evidence: D
board: klanker#304
provenance: docs/plans/klanker-work-planes.md + eureka-engine web/app dash/digest/levels assets
---

# plugin-home

The eureka `dash` window: workspace landing surface — digest, open
sessions, triggers due, ambient near-state. Tier `shadow-wc`, plain IR
over existing core planes (§15 session log, trigger catalog, memory).
It is the shell's fallback surface, not a file opener — `file.explore:home`
registers at low rank so typed openers always win.

## Acceptance

Load the shell → home is the default tab and shows real rows: a digest
entry written by a care flow, a live session, a declared trigger that is
due. All content comes from core planes — no plugin-owned second store.
Open the same workspace on a second client: identical content without
export/import.

## Notes

Open item (work-planes doc): whether eureka's `digest`/`levels` assets get
absorbed here or stay kernel-side care flows. Keep the plugin a pure view
either way — `state.json` holds only which widgets are visible and their
order.
