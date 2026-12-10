# Wave P2 prep: `apps/web-shell/` build/vendoring pipeline — research report

Read-only research. **Repo states pinned:** klanker @ `epic/klankerd-abi-empty-shell`; lolaplex-ui @ `main` @ `650f434c`; web-engine @ `feat/typed-delta-stream`; agents-relay on disk.

**Headline:** `apps/web-shell/` does not exist yet. Everything else needed already exists: the mgmt graft seam, a working `serve_static` fallthrough, an lx-components lib build, and a committed web-engine bundle that **already contains `<w-delta-stream>`**. The one hard blocker is `new Function` inside web-engine's directive evaluator vs the strict CSP the plan mandates.

## 1. Current vendoring contract

**`scripts/vendor-web.py` (29 lines):** dead simple copy — `apps/web/dist` → `src/klanker/_web` (`vendor-web.py:13-14`). No build invocation, no manifest, no hashing; errors if `apps/web/dist/index.html` missing. `_web` is gitignored, shipped in the wheel via `pyproject.toml:53`.

**Serving chain:**
- `src/klanker/web_assets.py:14-16` — `default_web_dir()` → `src/klanker/_web` iff `index.html` exists.
- `src/klanker/serve_boot.py:187-192` — sets `AGENTS_RELAY_WEB_DIR` when unset.
- `agents-relay/src/agents_relay/config.py:179` — `static_dir` reads `AGENTS_RELAY_WEB_DIR` (alias `RELAY_STATIC_DIR`).
- `agents-relay/src/agents_relay/web.py:351-365` — `web_root()`/`static_root()`; `serve_static()` (`web.py:620-647`) serves `root/<path>`, dir→`index.html`, root-jailing, `_MIME` map (`:39-50`, **no `.mjs` entry**), `no-cache` for html/js/css.
- Routing `agents-relay/src/agents_relay/http_adapter.py`: `GET /` → token-query login then `serve_static("index.html")` (`:5331-5338`); **catch-all** at `:5368` — any file under web root reachable incl. hypothetical `next/`+`plugins/` subtrees. `web_enabled` requires `RELAY_WEB_TOKEN` (`web.py:347-348`); under `--no-auth` no static surface served. Static files are **public**; auth lives on `/v1/*` + login cookie.

**Graft seam:** `src/klanker/mgmt.py:1660-1667` — `install()` replaces `TurnHandler`; `do_GET` runs `_dispatch(self,"GET")` first (`:1637-1639`), falls through on `False`. `_dispatch` (`:1536-1610`) already owns `/v1/abi/*` (`:1549-1552` → `abi_http.dispatch`, the A1 pattern `/next/` mirrors), `/v1/klanker/*`, `/v1/onboarding`, etc. Jailing helpers exist: `_safe_rel` (`:658-664`) and `_safe_write_rel` symlink/reparse-denying (`:683-705`) — reusable for `/next/*` + `/plugins/<id>/dist/*`.

**Spec mount contract:** `docs/spec/daemon-abi-v1.md:34-35` — `/next/*` serves vendored `apps/web-shell/dist` → `src/klanker/_web_next` behind `KLANKER_WEB_SHELL=next`; `/plugins/<id>/dist/*` serves workspace plugin bundles with strict CSP + path-jailing.

## 2. lolaplex-ui build reality

**`packages/lx-components/` — build already exists:**
- `package.json:7` — `"build": "vite build"` (npm; `package-lock.json` committed).
- `svelte.config.js:5-7` — `compilerOptions.customElement: true` ✅.
- `vite.config.js:27-43` — **library mode**: `lib.entry = src/main.js`, `formats: ["es"]`, `outDir = ../../dist/lx-components`, `entryFileNames: "lx-components.js"`, `chunkFileNames: "chunks/[name]-[hash:8].js"`.
- `src/main.js:6-38` — 33 side-effect imports (`LX_COMPONENT_TAGS` at `:40-74`).
- Artifact shape: **ESM entry `lx-components.js` + hashed `chunks/*.js` + `katex.min.css` + `lx-components.css`** (copy-katex-css plugin `vite.config.js:12-25`). No `external` → katex + mermaid inlined into chunks (self-contained, heavy — mermaid multi-MB). `chunks/` relative layout must be vendored intact.
- CI builds exactly this (`.github/workflows/ci.yml:50-54`). **Plain `npm ci && npm run build` yields a servable bundle — no new build target required.**

**`packages/w-components/` — zero-build plain ESM:** no scripts/deps; `exports["."] = ./src/index.js`. `src/index.js:34-46` exports classes + `registerWComponents()`, auto-registers on `window`. Vendor `src/*.js` + `styles/w-components.css` as-is. Caveat: `index.js:7` depends on `window.WebEngine.findScope` — requires web-engine runtime loaded first.

**Root has no package.json/workspace** — packages built individually.

**`vendor/origins.lock`**: pins `Lolaplex/web-engine` @ `882d7e1` v0.3.0, artifact `runtime/web-engine.runtime.js`, sha256 `5341…e025` — **predates `<w-delta-stream>`**; re-pin after feat branch merges. `scripts/verify-origins-lock.mjs` is the schema+sha verifier — pattern to reuse in klanker.

## 3. web-engine runtime packaging

- **Committed bundle:** `runtime/web-engine.runtime.js` (1642 lines, classic IIFE, `version: '0.3.0'`). On `feat/typed-delta-stream` it **already contains `WDeltaStream`, `DeltaStreamStore`, `customElements.define('w-delta-stream')`** (`web-engine.runtime.js:1605-1630`). No build needed to vendor — copy the file.
- **Build step:** `scripts/build-runtime.mjs` — zero-dep deterministic bundler concatenating `RUNTIME_MODULES` (`:26-32`: math, core, sse, w-stream, w-delta-stream), stripping import/export, emitting IIFE + `window.WebEngine` boot. `npm run build` regenerates; `--check` verifies no drift (CI gate). AGENTS.md mandates committing the bundle — current bundle in sync.
- **Python-side precedent:** `setup.py:18-25` vendors `runtime/web-engine.runtime.js` → `engine/_vendor/runtime/` at wheel build; `engine/runtime_assets.py:28-51` resolves `WEB_ENGINE_HOME` → repo `runtime/` → wheel `_vendor`. Exactly the "committed prebuilt artifact + copy step" pattern.

## 4. Tauri + Docker implications

**Tauri** (`apps/desktop/src-tauri/tauri.conf.json`):
- `frontendDist: "../../web/dist"`, `beforeBuildCommand: "pnpm --dir ../web build"`.
- Webview loads bundled assets (`tauri://localhost/`), calls spawned `klanker serve` **cross-origin**: `serve.rs:925-941` sets `RELAY_CORS_ORIGINS` covering `tauri://localhost`, `http://tauri.localhost`, `http://localhost:1420`.
- CSP at `tauri.conf.json:16`: `script-src 'self'`, no eval — consistent with plan (reinforces `new Function` blocker).
- **Dual-shell:** only ONE frontendDist bundled. Options for P3: (a) merge `apps/web-shell/dist` into `apps/web/dist/next/` pre-build so `tauri://localhost/next/` resolves — zero conf change; (b) point webview at remote `http://127.0.0.1:8787/next/` — same-origin with API, no CORS, loses bundled-offline. (a) is smaller delta.
- `_web_next` must be wheel package-data for desktop serve to offer `/next/`.

**Docker** (`Dockerfile.alpine`; `Dockerfile` same shape):
- Stage 1 (`Dockerfile.alpine:11-18`): `node:22-alpine` + corepack + `pnpm install --frozen-lockfile` + `pnpm build` of `apps/web/` only; node discarded. Stage 2 `:68` copies `/web/dist` → `src/klanker/_web`.
- Dual-shell: extend stage 1 with `COPY apps/web-shell …` + its build, add `COPY --from=web /shell/dist ./src/klanker/_web_next` near `:68`.
- **Build context is klanker repo only** — lolaplex-ui/web-engine sources unreachable inside Docker unless artifacts are vendored into klanker's tree beforehand (decisive argument for vendored-prebuilt) or fetched via `github_token` BuildKit secret (`:56-62`).

## 5. CSP serving requirements

- **Precedent hooks (narrow):** `agents_relay/artifacts.py:144-158` `safe_serving_headers()` — nosniff + `CSP: sandbox`; `remotes.py:44` `_PROXY_CSP = "sandbox; default-src 'none'"`. **No generic static-CSP hook** — `serve_static` sends only Content-Type/Length/Cache-Control.
- **Injection point:** klanker mgmt graft `do_GET` intercepts before static fallthrough; `_dispatch` branches for `/next/*` + `/plugins/<id>/dist/*` can `send_header("Content-Security-Policy", …)` themselves — no agents-relay change needed. Reuse `_MIME` semantics (fix `.mjs` klanker-side) and `_safe_write_rel` jailing.
- **Required CSP:** `/next/*` → `script-src 'self'` (no eval, no inline); `/plugins/*` → `default-src 'none'; script-src 'self'; connect-src 'none'` baseline, `connect-src 'self'` where `<w-delta-stream>`/shell JS calls `/v1/abi/stream` (SSE via fetch — `w-delta-stream.js:68-72`).
- **⚠️ HARD BLOCKER — `new Function` in web-engine directives.** `runtime/src/core.js:62,72,89` evaluate `w-text`/`w-show`/`w-bind`/`w-on:*`/`w-class:*` via `new Function`/`with()`. Under `script-src 'self'` **without `'unsafe-eval'` every directive expression throws** — baked into the committed bundle. `<w-stream>`, `<w-delta-stream>`, and all `lx-*`/`w-*` custom elements unaffected. Options: (a) directive-free shell v0 — compiled CEs + explicit JS wiring (viable for empty-shell P2, constrains later directive-driven UI); (b) web-engine ships a CSP-safe mini-interpreter for the directive grammar; (c) `'unsafe-eval'` — REJECTED, collapses the L1/L2 security story. **Decision must land before P2 HTML is written.**
- Minor: `?token=` cookie login only handled at `GET /` (`http_adapter.py:5333`); `/next/?token=` landing must pass through `/` first or graft must delegate to `handle_token_query`. `KLANKER_WEB_SHELL=next` serving `_web_next` at `/` must delegate `?token=` to `super().do_GET()`.

## Build-pipeline recommendation (steelman — ADOPTED for megaplan)

**Build in lolaplex-ui and vendor artifacts into klanker.** `apps/web-shell/` stays a thin committed klanker-local app (index.html + shell JS + `vendor/` subtree) whose inputs are prebuilt artifacts committed under `apps/web-shell/vendor/`:

```
apps/web-shell/vendor/
  web-engine/web-engine.runtime.js        # copied from web-engine runtime/ (already committed there)
  lx-components/lx-components.js          # npm run build in packages/lx-components
  lx-components/chunks/*.js               #   → dist/lx-components/ wholesale
  lx-components/katex.min.css, lx-components.css
  w-components/src/*.js                   # plain ESM — no build needed
  w-components/styles/w-components.css
  ORIGINS.lock                            # repo, ref, sha256 per file (lolaplex-ui schema)
```

New `scripts/vendor-shell-assets.py` (stdlib, mirroring `verify-origins-lock.mjs`) refreshes the vendor tree from sibling checkouts and verifies hashes. `apps/web-shell/dist` needs **no bundler** for the empty-shell wave — static `index.html` + `<script type="module">` importing `vendor/` directly; `vendor-web.py` gains the `_web_next` copy step.

**Why over alternatives:**
- vs building inside klanker with `file:` paths: Docker build context is klanker-only; couples to sibling toolchains. Downstream vendors artifacts, never source trees (origins.lock precedent; JupyterLab lesson in `klanker-plugin-architecture.md:58`).
- vs klanker-side Vite bundle: adds build graph + lockfile drift + chunk-hash churn for zero benefit — every input is already browser-ready ESM/IIFE.
- Runtime stays Node-free trivially.

## Exact files to edit in Wave P2

| File | Change |
|---|---|
| `scripts/vendor-web.py` | Add `_web_next` leg: `apps/web-shell/dist` → `src/klanker/_web_next` |
| `scripts/vendor-shell-assets.py` (new) | Pull web-engine bundle + lx dist + w-components src into `apps/web-shell/vendor/`; sha256 vs ORIGINS.lock |
| `apps/web-shell/` (new) | `index.html`, shell JS, `vendor/`, minimal `package.json` (no bundler) |
| `src/klanker/web_assets.py` | `default_next_web_dir()` → `_web` sibling `_web_next` |
| `src/klanker/mgmt.py` | `_dispatch` GET: `/next/*` → `_web_next` jailed + CSP; `/plugins/<id>/dist/*` → `<ws>/plugins/<id>/dist/` jailed + strict CSP; `KLANKER_WEB_SHELL=next` → `_web_next` at `/` preserving `?token=` passthrough |
| `pyproject.toml:53` | add `"_web_next/**/*"` to klanker package-data |
| `.gitignore` | `src/klanker/_web_next/`, `apps/web-shell/dist/` (vendor/ committed — recommended) |
| `Dockerfile.alpine` + `Dockerfile` | copy `apps/web-shell` stage 1; `COPY --from=web …/dist ./src/klanker/_web_next` |
| `apps/desktop/src-tauri/tauri.conf.json` | P3 only: merge `next/` into frontendDist or remote-URL; document flag now |
| `agents-relay/src/agents_relay/web.py` (optional) | `.mjs` in `_MIME` if needed; else graft owns mime map |
| `lolaplex-ui/vendor/origins.lock` + `web-engine` | Re-pin web-engine ref+sha after `feat/typed-delta-stream` merges |

## Blockers

1. **`new Function` vs strict CSP (hard, pre-HTML):** `runtime/src/core.js:54-89` — eval-based directive expressions break under `script-src 'self'`. **Ruling adopted: (a) directive-free shell v0** — compiled CEs + explicit JS wiring; option (b) CSP-safe interpreter is a possible later web-engine wave if directive-driven UI is wanted.
2. **`apps/web-shell/` absent** — expected.
3. **lx-components no committed bundle** — `npm ci && npm run build` → `dist/lx-components/`; vendor wholesale preserving `chunks/` layout.
4. **origins.lock stale for delta-stream** — re-pin post-merge.
5. **`web_enabled` gate:** fallthrough statics require `RELAY_WEB_TOKEN`; `--no-auth` serves no UI. Graft mirrors that rule — same origin, same token.
6. **No SPA fallback:** `serve_static` has no catch-all-to-index — shell uses multi-page/hash navigation (aligned with megaplan multi-entry, no router).

Actions not performed: no builds, no vendoring, no git mutation. Verify `node scripts/build-runtime.mjs --check` in web-engine before vendoring.
