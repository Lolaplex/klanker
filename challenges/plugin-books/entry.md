---
name: plugin-books
area: serve
needs: [plugin-web-shell-host]
accept: an epub dropped into workspace blobs opens in the reader tab, renders paginated text, and its content is reachable through the docs index capability for search-inside; reading position persists per workspace
surface: web
status: open
evidence: D
board: klanker#307
provenance: docs/plans/klanker-work-planes.md + eureka-engine web/app books/epub/pdf vendor assets
---

# plugin-books

The eureka `books` window: a library + reader over shipped epub/pdf
vendored viewers. klanker version: library tab over the workspace `blobs`
domain — drop a book in, it registers for `file.open` and indexes into
the docs conversion/RAG leg for search-inside. Cover thumbnails optional
via `media.gen.image`, never required.

## Acceptance

Drop `alice.epub` into the workspace → it appears in the library, opens
paginated in the reader, and a query through the docs index returns its
text. A `.pdf` opens through the same plugin (`file.open:application/pdf`).
Reading position lives in `state.json` and follows workspace sync.

## Notes

Tier `iframe-mcp` — epub.js (BSD-2) / pdf.js (Apache-2.0) are custom JS
with their own renderers. `trigger:book.progress` declared for flows.
Search-inside needs the agents-docs conversion leg landed — without it,
books render but `docs.index` returns `missing_capability` honestly.
