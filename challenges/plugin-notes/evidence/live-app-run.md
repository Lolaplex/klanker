# plugin-notes — Live In-App Verification

Verified against a real `klanker serve --no-telegram` instance serving the built `apps/web/dist` UI over HTTP in headless Chrome (1280×820) with zero console errors.

## What Was Wired

- **Packaged entry point:** `pyproject.toml` (`[project.entry-points."klanker.plugins"]` `notes = "klanker.notes_plugin"`, `[tool.setuptools.package-data]` `"notes_plugin/**/*"`) and `src/klanker/notes_plugin/plugin.json` (`id: "notes"`, `trust_tier: "L2"`, `render: "iframe-mcp"`, `entry: "./dist/index.html"`, `needs: ["state:synced-store"]`).
- **Per-note keys + `expected_rev` + lossless merge:** `src/klanker/notes_plugin/dist/app.js` drops the shared `notes:index` record completely; each note lives under its own `note:<uuid>` row in `synced-store`, creates with `expected_rev: 0`, updates with `expected_rev: currentRev`, and resolves `409 conflict` via lossless 3-way text merge without dropping either edit.
- **Scoped `ui-state` streaming & structured errors:** `apps/web/src/plugins/host.ts` exposes `synced.list` (prefix-filtered, strictly scoped to `(workspaceId, pluginId)`), forwards `ui-state` `synced.baseline` / `synced.delta` frames into the sandboxed iframe, and preserves structured `AbiError` codes (`conflict`, `details.actual_rev`) over `postMessage`.
- **Server-mediated synced-store grant:** `src/klanker/kernel/callers.py` (`attenuate_caller(..., server_mediated=True)`) and `src/klanker/kernel/dispatcher.py` preserve the `state:synced-store` grant minted by `PluginManager.caller()` over `transport_caller` while keeping self-asserted `envelope["caller"]` fail-closed.
- **User-plane sync delta fan-out:** `src/klanker/usersync.py` (`_materialize_hooks`) emits `uistate.changed` when replicated user-plane `state:*` rows land, mirroring `src/klanker/wssync.py`.

## Live App Walkthrough

1. Opened Plugins gallery in Chrome — **Notes** appeared automatically under installed packages (`live-plugins-ui.png`) and enabled via its UI toggle (`plugin.install` + `plugin.enable`).
2. Opened **Notes** tab (`/plugins/notes@demo/dist/index.html` in `sandbox="allow-scripts"` iframe) — applied Klanker theme via `ui.context`, subscribed to `ui-state` via `synced.list`.
3. Created `note:live-shell-1` via HTTP `POST /v1/abi/call` with `plugin_id: "notes"` (`expected_rev: 0` → `200`, `rev: 1`) and `note:live-agent-2` concurrently (`expected_rev: 0` → `200`, `rev: 1`) — both survived without any shared index record.
4. Verified stale `expected_rev: 0` write on `note:live-shell-1` returned `409 conflict` (`actual_rev: 1`).
5. While the Notes tab remained open in Chrome with **no page reload**, wrote an agent edit (`rev: 2 -> 3`) to `note:live-shell-1` and added a 3rd independent note (`note:live-device-b`) via HTTP `state.set` — both the updated editor text and the 3rd sidebar entry appeared live over `ui-state` SSE (`live-notes-tab.png`), with 0 console errors.

## Evidence Files

- [live-plugins-ui.png](live-plugins-ui.png) — Notes offered and toggled ON in the live Plugins gallery
- [live-notes-tab.png](live-notes-tab.png) — Live Notes iframe after zero-reload `ui-state` SSE delta (3 independent notes + live agent rev-3 edit)
