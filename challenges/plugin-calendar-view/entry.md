---
name: plugin-calendar-view
area: serve
needs: [plugin-web-shell-host]
accept: calendar tab renders month/week views over agents-store rows; an event created via the calendar MCP tools appears without reload; .ics import/export round-trips; shared workspace shows team calendar only (zero user-plane leak)
surface: web
status: open
evidence: D
provenance: docs/plans/klanker-plugin-architecture.md §12.1 + agents-calendar a433cf0 (user-plane fallback + shared-ws privacy gate)
---

# plugin-calendar-view

The calendar is a **view over `agents-store` data** — it does not own a
second event database (§12.1, DECIDED). `agents-calendar` is the existing
package: CalDAV feeler + MCP tools (`calendar.add/list/update/delete`)
whose config now lives on the user plane (`<uid>/calendar.json`) with a
shared-workspace privacy gate — team calendars in `<ws>/calendar.json`.
`text/calendar` (ICS) is import/export interchange only.

## Acceptance

Month/week view (FullCalendar standard bundle, MIT) rendering
`agents-store` calendar rows for the active workspace; live update when
an event lands through the MCP tools or sync. ICS import/export only at
the file affordance edge. In a shared workspace the user-plane calendar
never renders — the gate from agents-calendar#28 holds in the UI too.

## Notes

Provides: `file.explore:calendar`, `file.open:text/calendar`
(import/export only), `trigger:calendar.event.due`. Personal vs team
scope comes from the workspace's shared flag — not a UI toggle.
