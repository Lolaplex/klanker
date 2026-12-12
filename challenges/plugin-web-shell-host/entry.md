---
name: plugin-web-shell-host
area: serve
needs: []
accept: node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/plugins.test.ts
surface: web
status: landed
evidence: M
board: klanker#311
provenance: docs/plans/klanker-plugin-architecture.md Rev 4 + docs/spec/daemon-abi-v1.md Rev 1.1
---

# plugin-web-shell-host

The web-shell half of the plugin architecture: manifest-driven mount
points (far-right ribbon, VSCode-style center tab strip, floating
overlays), PluginScope disposer lifecycle, and the AppBridge
(`state.*`/`synced.*`/`stream.subscribe`/`jobs.call`/`capability.invoke`
over `/v1/abi/call` + `/v1/abi/stream`). Kernel side landed earlier
(`src/klanker/kernel/plugins.py`, `state.py`, dispatcher verbs, jailed
`/plugins/<id>/dist/*` mount) — the web app had no abi client and no
mount machinery (measured: zero `abi/call` callers under `apps/web/src`
at `74bdc53`). `builtin.probe` is the end-to-end instrument.

## Acceptance

`src/plugins.test.ts` passes: manifest validation mirrors
`PluginManager.validate_manifest`, contribution views build
ribbon/tab/overlay entries (incl. `sidebarDefault: false` opt-out),
PluginScope runs LIFO disposers idempotently, asset URLs resolve
first-party vs workspace mounts. Manual oracle: open Probe from the
ribbon → counter persists via `state.set` (local-ui pile) and ui-state
frames tick.

## Notes

Chrome state (ribbon order, open tabs, overlay bounds) persists per
instance+workspace in localStorage — the `ui-state` synced lane is a
later wave, matching the WorkshopMap precedent. `retainWhenHidden`
parking and `nativeMount` slots land with the first plugin that needs
them.
