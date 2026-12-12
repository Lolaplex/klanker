---
name: plugin-browser
area: serve
needs: [plugin-web-shell-host]
accept: browser tab renders a remote page inside the shell; navigation state persists per workspace; CSP and sandbox are honest (no allow-same-origin escape); agent can read page content through the browser MCP tools
surface: web
status: open
evidence: D
provenance: user direction + agents-browser (Playwright automation package)
---

# plugin-browser

An in-shell web browser surface. Two layers: the visible tab (a browsing
surface for the human) and the agent side — `agents-browser` already
provides MCP tools for navigation/extraction on the backend. The plugin
binds them: the tab shows what the automation layer sees, and the agent
can drive the same page through `jobs.call`.

## Acceptance

A `tab` contribution renders a web surface inside the shell with working
navigation (address bar is shell chrome, page content inside the
sandboxed surface). Per-workspace navigation state persists. The browser
MCP tools callable through the jobs bridge read/act on the same session.
Third-party content is iframe-isolated by construction (L2), never
`allow-same-origin`.

## Notes

Electron-style `<webview>` is not available in the plain PWA — the honest
cross-surface shape is iframe + mediated fetch/proxy through the relay.
Site compatibility limits (frame-busting, COOP) are documented, not
hidden.
