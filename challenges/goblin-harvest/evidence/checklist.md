# goblin-harvest parity checklist

Source: Lolaplex/goblin (Tauri 2 + React browser). Rows through the three
harvest areas: prompt window, settings/keyring, release packaging.
File refs are relative to the goblin repo root.

## 1. Prompt window (selection pill / command surface)

| row | what goblin does | decision | reason | landed klanker artifact |
| --- | --- | --- | --- | --- |
| Global selection pill | floating pill appears on text selection in any webview, rendered in a separate always-on-top Tauri window (`src/components/SelectionPill.tsx`, window declared in `src-tauri/tauri.conf.json`) | adopt | decoupled always-on-top window survives webview reloads and focus loss; matches klanker-desktop's planned overlay surface | unmeasured — lift pattern, not the tab engine |
| Command surface input | single-line command input inside pill; parses `/`-commands client-side before dispatch (`src/lib/commands.ts`) | adopt | cheap client-side grammar mirrors klanker's argv-shim style; keeps harness ignorant of UI chrome | unmeasured |
| Pill positioning | window positioned via screen coordinates of the selection rect, re-clamped on monitor changes | adopt | positioning mechanics are skin-independent; re-clamping logic is the part worth copying | unmeasured |
| Tab engine / injected webviews | goblin hosts full browser webviews the pill reads from | skip | klanker is not a browser; the tab engine is out of scope per entry.md | n/a |

## 2. Settings + keyring + env-wins vs agents-keys

| row | what goblin does | decision | reason | landed klanker artifact |
| --- | --- | --- | --- | --- |
| `settings.json` layered config | app config in `settings.json` under the Tauri app-data dir; schema-validated at boot, hot-reload via file watcher | adopt | hot-reload + schema validation matches klanker's fail-loud posture; the layering order is the piece to harvest | unmeasured |
| Keyring for API keys | secrets (provider API keys) stored in OS keychain via `keyring` crate, never written to `settings.json` | adopt — with join | adjacent to agents-keys: agents-keys already owns Ed25519 key material; check for overlap before adding a second keyring path. The split (keys in keychain, config in file) is correct either way | unmeasured — pending agents-keys join review |
| Env-wins override | environment variables override file config at read time (`env > settings.json > defaults`) | adopt | matches klanker's existing `AGENTS_WORKSPACE`/`AGENTS_WORKDIR` convention; cheap and predictable | unmeasured |
| Secrets in settings file | — (goblin never does this) | n/a | invariant to preserve, not a feature | n/a |

## 3. Tauri release packaging

| row | what goblin does | decision | reason | landed klanker artifact |
| --- | --- | --- | --- | --- |
| src-tauri build matrix | per-platform bundling configured in `src-tauri/tauri.conf.json` (dmg/appimage/msi), CI workflow produces signed artifacts | adopt | signing + matrix layout transfers directly to klanker-desktop's release pipeline | unmeasured |
| Launch icon | platform icon set generated from a master asset, wired into bundle config | **OPEN** | asset promised to land in repo but not yet delivered; oracle is the packaged binary showing the icon, not the file existing | pending asset drop |
| Boot animation | splash/boot animation shown while the Rust core initializes | **OPEN** | same dependency as icon — animation asset not yet in repo; adopt decision is yes in principle, blocked on asset | pending asset drop |
| Updater config | Tauri updater endpoint + pubkey in bundle config | adopt | klanker-desktop will need self-updating for owner-fleet machines | unmeasured |

## Invariants

- Style (zinc monochrome, token classes, custom chrome) is out of scope
  here — harvest mechanics, decide the skin separately.
- Every `adopt` row stays `unmeasured` until the landed artifact exists
  and is linked in the rightmost column.
