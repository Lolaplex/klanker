---
name: plugin-issues-board
area: serve
needs: [plugin-web-shell-host]
accept: board tab lists real cards from board.lolaplex.org through the MCP connector; create/comment/claim verbs work without leaving the shell; auth rides the keyring path from §12.5
surface: web
status: open
evidence: D
board: klanker#310
provenance: docs/plans/klanker-plugin-architecture.md §12.5 + Lolaplex/agents-board docs/mcp.md
---

# plugin-issues-board

The issue-board connector — §12.5 names it the first connector to mount,
before calendar/map/flashcard/habit/meeting-recorder. HTTP MCP plus a
host-owned webview tab; auth goes through the keyring. The hosted
service is board.lolaplex.org (Lolaplex/agents-board, `docs/mcp.md`); its
tool names are its wire API, mapped through `jobs.call:<verb>`.

## Acceptance

A `tab` contribution renders the board inside the shell (iframe-mcp tier,
CSP `connect-src` limited to the board origin + local serve), lists real
cards, and performs at least claim + comment round-trips. The same tools
are callable as agent capabilities via the jobs bridge — the agent can
file a card without the tab open.

## Notes

Product names stay in prose; capability ids stay neutral (`jobs.call:…`,
`file.explore:board` if it claims one). Board auth must never mint a
webview-visible token — mediated through the host vault path, per §3.4.
