# image-generation live in-app verification (2026-12-29)

## Callers in running app (non-test)
- `pyproject.toml:52` — `[project.entry-points."klanker.plugins"] image = "klanker.image_plugin"` discovered by `src/klanker/kernel/plugin_packages.py:38` (`packaged()`).
- `src/klanker/__main__.py:863` — `klanker image serve` dispatches to `src/klanker/image_plugin/server.py:main`.
- `src/klanker/kernel/plugin_server.py:259` + `src/klanker/turn.py:385` — writes `plugin-image` into `<host>/mcp/ws-<id>.json` (`agent_tools: true`), making `mcp.plugin-image.image_generate`, `image_edit`, `image_list` callable by chat turns with zero provider code in chat core.
- `src/klanker/image_plugin/providers.py` — wraps `klanker.image_gen.ImageRegistry` with two real stdlib HTTP providers (`openai` + `gemini`), reading secrets via `agents_workspace.secrets.resolve_secret(..., scope="host")`.
- `src/klanker/image_plugin/dist/{index.html,app.js,app.css}` — strict-CSP iframe UI communicating via `postMessage` `capability.invoke` (`image.list`, `image.generate`, `image.edit`).

## Live app proof (running `klanker serve` + Chrome CDP)
- Installed packaged plugin `image` via `kernel.plugins.install_packaged(ws, "image")` + `plugin.enable`.
- Executed `image_generate` (provider `openai`) -> HTTP POST `/images/generations` -> registered `<ws>/artifacts/art_*.png` (`463 bytes`, `\x89PNG`, HTTP `200 image/png` on `/v1/workspaces/demo/artifacts/<id>`).
- Executed follow-up `image_edit` (provider `gemini`) -> HTTP POST `/models/gemini-2.5-flash-image:generateContent` with source PNG `inlineData` -> registered second `<ws>/artifacts/art_*.png` (`377 bytes`, `\x89PNG`, `parent_artifact_id` linked to first artifact, HTTP `200 image/png`).
- Opened running Klanker Web UI in headless Chrome (`agents-browser`):
  - `evidence/live-plugins-ui.png`: `Images — Kommt mit Klanker` listed & enabled alongside Calendar and Mail.
  - `evidence/live-app-screenshot.png`: `Images` tab rendered with zero console errors under strict CSP, showing both providers (`openai · ready`, `gemini · ready`), both generated/edited PNGs, `edit of <parent>` lineage badge, and Generate/Edit controls.
- Note: local OpenAI/Gemini HTTP wire-protocol endpoints were used in the hermetic live run because no paid `OPENAI_API_KEY`/`GEMINI_API_KEY` are provisioned on this machine; unconfigured keys fail loud via `MissingImageProviderError` naming the exact missing setting.

## Automated real-entrypoint gate
- `.venv/bin/python -m pytest tests/test_image_generation_e2e.py tests/test_image_gen.py tests/test_plugin_packages.py tests/test_plugin_server.py tests/abi/test_matrix_report.py -q` -> 24/24 passed.
- `node --check src/klanker/image_plugin/dist/app.js` -> clean.
