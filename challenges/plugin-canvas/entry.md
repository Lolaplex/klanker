---
name: plugin-canvas
area: serve
needs: [plugin-web-shell-host, plugin-notes]
accept: canvas tab pins a note and an artifact as positioned cards; layout persists through workspace sync to a second device; canvas.pin verb resolves through the capability registry (not a plugin-local shortcut)
surface: web
status: open
evidence: D
board: klanker#305
provenance: docs/plans/klanker-work-planes.md + eureka-engine web/app canvas assets + canvas.pin verb set
---

# plugin-canvas

The eureka `canvas` window: an infinite spatial pinboard. Cards reference
workspace objects (notes, artifacts, images, map cards) by capability —
a pin is a positioned `ref`, not a copy. `canvas.pin` affordances: `pin`,
`unpin`, `arrange`. Pinned note cards resolve through `file.explore:notes`.

## Acceptance

Pin a note and an image artifact, drag them, close, reopen — positions
persist in `state.json` and reach a second device over normal workspace
sync. Calling `canvas.pin` from an agent turn goes through the capability
registry and lands the card; removing the plugin must not orphan the
pinned objects (refs stay valid in the workspace).

## Notes

Tier `shadow-wc` if pan/zoom is IR-expressible, `iframe-mcp` if the canvas
needs custom render perf — decide at build, don't ship both. Large pinned
blobs stay in `blobs/sha256/…`; `state.json` keeps only ids and geometry.
