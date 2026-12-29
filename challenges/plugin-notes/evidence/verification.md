# plugin-notes verification (2026-12-29)
- Added `src/klanker/notes_plugin/` (`plugin.json`, `dist/index.html`, `dist/app.js`) using `state:synced-store` and per-note records.
- `pytest tests/test_notes_plugin.py -q`: 4/4 passed (manifest validation + 2-host convergence roundtrip); `node --check`: clean.
