# image-generation live in-app verification (2026-12-29)

## Callers in running app (non-test)
- `pyproject.toml` — `[project.entry-points."klanker.plugins"] image = "klanker.image_plugin"` discovered by `src/klanker/kernel/plugin_packages.py` (`packaged()`).
- `src/klanker/__main__.py` — `klanker image serve` dispatches to `src/klanker/image_plugin/server.py:main`.
- `src/klanker/kernel/plugin_server.py` + `src/klanker/turn.py` — registers `plugin-image` in `<host>/mcp/ws-<id>.json` (`agent_tools: true`), exposing `image_generate`, `image_edit`, `image_list` to chat turns without provider code in chat core.
- `src/klanker/image_plugin/providers.py` — wraps `klanker.image_gen.ImageRegistry` with `openai`, `gemini`, and `openrouter` stdlib HTTP providers (`resolve_secret(..., scope="host")`, no direct `host.json` read, no `response_format` on OpenAI GPT image endpoints, no API key sent to foreign image URLs, Gemini key in `x-goog-api-key` header).
- `src/klanker/image_plugin/dist/{index.html,app.js,app.css}` — strict-CSP iframe UI with DE/EN i18n via `ui.context` and `postMessage` `capability.invoke`.

## Live proof against real OpenRouter API (running `klanker serve` + Chrome CDP)
- Running `klanker serve --no-telegram --no-auth` on `127.0.0.1:18787` with `OPENROUTER_API_KEY` from host vault, chat model `openai/gpt-4o-mini`, image model `google/gemini-2.5-flash-image` (`provider: openrouter`).
- Chat turn 1 (`image_generate`, `provider: "openrouter"`): generated a real red lighthouse on a green island (`artifact_id: 6a8382a3f71f42f7a7588b7ecd21c50d`, workspace artifact `art_160b4309e8b007ac.png`, `1,592,147` bytes `\x89PNG`), rendered inline in chat UI.
- Chat turn 2 (`image_edit`, `provider: "openrouter"`, `artifact_id: 6a8382a3f71f42f7a7588b7ecd21c50d`): edited the generated image to add a golden sunset sky (`artifact_id: 42fceaf330b14c089da8de7eab2d5858`, `parent_artifact_id: 6a8382a3f71f42f7a7588b7ecd21c50d`, workspace artifact `art_84356d853997973e.png`, `1,648,264` bytes `\x89PNG`), rendered inline in chat UI.
- Screenshot: `evidence/live-openrouter-chat.png`.
- Status remains `open` (`evidence: M`) because only one real external provider (`openrouter`) has run live so far; acceptance requires two real providers (a second live run with `openai` or `gemini` is still needed once a second key is provisioned).

## Automated tests
- `.venv/bin/python -m pytest tests/test_image_generation_e2e.py tests/test_image_gen.py tests/test_plugin_packages.py tests/test_plugin_server.py tests/abi/test_matrix_report.py -q`
- `node --check src/klanker/image_plugin/dist/app.js`
