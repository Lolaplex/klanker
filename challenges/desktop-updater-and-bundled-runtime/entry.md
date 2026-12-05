---
name: desktop-updater-and-bundled-runtime
area: serve
needs: []
accept: cargo test in apps/desktop/src-tauri passes the python-resolution tiers; pytest tests/test_bundle_runtime.py passes offline; pnpm --dir apps/web test passes the w21b updater tests; .github/workflows/desktop-release.yml parses and wires tauri-action includeUpdaterJson with the minisign pubkey
surface: any
status: landed
evidence: M
provenance: klanker#170 / dumbo release.yml + updater.rs mirror
---

# desktop-updater-and-bundled-runtime

The desktop shell used to depend on whatever python happened to be on the
host (`py`/`python`/`python3`, then the `uv tool` fallback) and shipped
with an updater pubkey placeholder, so installs could never self-update.
This wave closes both legs: a bundled python-build-standalone runtime
staged by `apps/desktop/scripts/bundle-runtime.py` (pure stdlib, pinned
release tag + sha256 verification channel, lockstep agents-* wheels,
manifest), deterministic resolution in `serve.rs`
(`KLANKER_PYTHON` override → bundled runtime → system fallbacks, with
`PYTHONNOUSERSITE=1` + `PYTHONUTF8=1` on bundled launches), and the
Dumbo-style updater: signed release artifacts via
`.github/workflows/desktop-release.yml` (`tauri-action`,
`includeUpdaterJson`, NSIS-preferred updater json) plus the web-side
`check_for_updates`/`install_update` wiring — silent delayed startup
check, dismissible banner, and the Settings → Host & Desktop Updates
section.

## Acceptance

Measured oracles, each able to fail: `cargo test` (47 passed — 7 new
python-resolution/env tests included), `pytest tests/test_bundle_runtime.py`
(17 passed — target detection, URL construction, sha256 pass/fail,
dependency order from pyproject, pruning, manifest, dry-run, offline
fetch verify), `pnpm --dir apps/web test` (w21b updater tests: non-Tauri
no-op, startup banner, dismiss, install error path, settings flow),
`pnpm --dir apps/web build` (tsc + vite green), and a structural parse of
the release workflow YAML. Evidence transcripts in `evidence/`.

## Notes

- The minisign private key never enters the repo: signing happens in CI
  from `TAURI_SIGNING_PRIVATE_KEY`; only the public key lives in
  `tauri.conf.json` (`plugins.updater.pubkey`).
- `resources/runtime` is gitignored except `.gitkeep`; the release config
  (`tauri.release.conf.json`) owns `bundle.resources` +
  `createUpdaterArtifacts` so dev builds never require a staged runtime.
- macOS/Linux matrix rows are documented in the workflow but Windows
  NSIS/MSI is the active leg; dumbo proved the same shape upstream.
- The bundled runtime is a compute shell for `klanker serve`; host
  user-site contamination is pinned off via `PYTHONNOUSERSITE=1`.
