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

Done: the window shows the week of Klanker's own calendar at once, together
with one connected CalDAV account or `.ics` feed. Phones and other programs
use the own calendar through `/caldav/` (`calendar_http.py`,
`agents_calendar.outside`) with a password of its own, or a link to look only.

One event is one `.ics` file. It travels like the other personal files
(ufile domain `calendars`), so `agents-store` holds and syncs it and there is
no second event database. A shared workspace has its own calendar and never
shows the one of a person.

## Open

- An event an agent or a phone adds appears when the window is opened again
  or the week changes, not live.
- Month view.
- More than one connected account.
- The calendar of a shared workspace to the outside.
- `file.open:text/calendar`: import of a single `.ics` file.
- Two versions of one event, changed on two computers at the same time: the
  later one wins as a whole.
