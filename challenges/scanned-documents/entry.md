---
name: scanned-documents
area: brain
needs: []
accept: a scanned German PDF with a table, dropped into a chat, is read correctly without a graphics card in this computer, and the person knows whether the file leaves it
surface: any
status: open
evidence: D
provenance: maintainer request 2026-12-28 (SoMarkAI/OXR)
---

# scanned-documents

PDF, Word, Excel and PowerPoint files are read by `agents-terminal`
(`docextract.py`) without any dependency. Scans and photos have no text in
them and come back empty.

## Options

- **The chat model reads the pages as images.** No installation, works with
  every model that sees images. Costs tokens per page. First choice.
- **OXR** (1.3B model, document to Markdown with positions). Needs a graphics
  card with 12 to 24 GB on Linux, has no Office files, and its license asks
  for a visible "Powered by SoMark OXR" when others use it, and for a paid
  one above 2 million USD. The free online version sends the file away and
  promises nothing. Good as an optional plugin for people with such a
  machine, not as a part of Klanker.

## Notes

Decide with ten real scans: only if the chat model fails at them is OXR worth
the work.
