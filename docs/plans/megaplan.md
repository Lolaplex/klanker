# Klankerd ABI + Empty-Shell Megaplan

**Status:** Rev 1 — architecture megaplan; implementation not started
**Date:** 2026-12-07
**References:** [`klanker-plugin-architecture.md`](klanker-plugin-architecture.md) Rev 4, [`klanker-ui-evolution.md`](klanker-ui-evolution.md), [`klanker-workshop.md`](klanker-workshop.md), [`../ARCHITECTURE.md`](../ARCHITECTURE.md), [`../ROADMAP.md`](../ROADMAP.md), external inspiration [`phenomenon0/eureka-engine`](https://github.com/phenomenon0/eureka-engine).

**Single source of truth:** This file is the sole canonical architecture and wave plan for the epic. Per-session agent plan files must stay slim execution ledgers referencing sections here rather than mirroring architecture prose.

### What changed in Rev 1
- Added **multi-host, lease, and storage-class semantics** (`local-ui` vs `synced-store` datoms vs `host-only` never-sync) plus multi-host error codes (`host_offline`, `wip_unpushed`, `lease_conflict`, `hop_limit`) to match [`../ARCHITECTURE.md`](../ARCHITECTURE.md) and `src/klanker/remote_dispatch.py`.
- Pinned the **`klankerd` ↔ `agents-relay` HTTP ownership seam** and the **Desktop → Daemon reverse-RPC seam** for `host.*` capabilities.
- Added the **caller auth & webview security boundary** (§4.8): remove raw `secret_get` from Tauri webview IPC, require attenuated plugin capability grants, and clarify L0 first-party Svelte vs L1 `agents-design` IR vs L2 `iframe-mcp` trust levels.
- Corrected the **`web-engine` boundary** (generic typed-delta primitives only; Klanker ABI client and `HostBridge` stay out of `web-engine`) and pinned the **dual-shell build/vendoring pipeline** (`/` + `/next/`).
- Filled the four missing wave deliverables in §8: **greenfield Chat surface**, **Tier-2 `iframe-mcp` `AppBridge` proof**, **Approvals UX**, and **Onboarding / provider setup**.
- Disambiguated **window overlay / quick-ask overlay** (floating UI surface) vs **module overlay** (`src/klanker/overlay.py` Cordis JSON overlays in `AGENTS_MODULES_DIR`).

---

This is the plan for moving Klanker from a grown application surface to a small daemon/control-plane kernel with thin projections. It is intentionally **not** “port screens until parity.” The order is:

1. pin the `klankerd` ABI;
2. make the capability graph and resolver the composition kernel;
3. project the same verbs thinly into CLI, HTTP, MCP, web, desktop, and overlay surfaces;
4. leap-frog kernel hardening and feature slices until the feature matrix is complete.

The React monorepo surface is treated as a compatibility oracle, not as sacred incumbent architecture. The original `client-host` / `client-overlay` / `client-repl` split was folded into one app and grew sideways; the future shell is a greenfield line, not a refactor of that shape.

---

## 1. Fixed direction

These are directions from Fabian. The megaplan does not reopen them.

1. **Kernel first.** Pin the base `klankerd` daemon ABI and plugin architecture before surface work.
2. **Explicit verbs.** No ambient “do the right thing” API. Every operation has a stable verb, schema, scope, cancellation/error semantics, and conformance coverage.
3. **Composable capability graph.** Providers and consumers meet through `provides` / `needs`, ranking, affordances, workspace overrides, and fail-closed resolution: `ok`, `missing`, `ambiguous`, or `forbidden`. This continues [`klanker-plugin-architecture.md`](klanker-plugin-architecture.md) Rev 4 §10.
4. **Thin projections.** Web shell, Tauri desktop, quick-ask overlay, CLI, MCP/agent bridge, and future PWA/mobile surfaces are projections of the same ABI. None owns provider logic, session history, secrets, or a parallel state machine.
5. **Greenfield web shell behind a flag.** The replacement for `apps/web` is a fresh web-engine + Svelte-custom-element shell, not a React refactor. The React app remains the temporary compatibility oracle/default until critical parity, then is retired or archived. The duplication is a deliberate migration bridge, not a permanent second UI.
6. **Dumbo port scope.** Port native resilience, overlay quick-ask, and voice/STT/TTS user flows. Do not port Dumbo's parallel provider configuration, local chat history database, or direct provider-key handling where Klanker, agents-relay, and agents-voice contracts already exist.
7. **Measured honesty.** Inherited Klanker rules apply: measured claims only, fail closed, no silent fallback, no dishonest degraded path. `unmeasured` remains a complete sentence.
8. **Epic branch isolation.** This work happens on `epic/klankerd-abi-empty-shell`. Do not commit it to `dev` until the epic is declared done by the maintainer.

**Terminology note:** In this repo, `src/klanker/overlay.py` installs Cordis *module overlays* into `AGENTS_MODULES_DIR`. Throughout this plan, “quick-ask overlay” or “window overlay” refers to the floating UI surface (Dumbo lineage), never to Cordis module overlays.

---

## 2. What to steal from eureka-engine

The inspiration is architectural discipline, not the model runtime.

1. **One engine, one contract.** Eureka's backends expose the same five verbs through the same HTTP contract. Klanker should likewise expose one daemon ABI across CLI, HTTP, web, desktop, overlay, and MCP projections.
2. **Verb-first design.** Eureka names explicit verbs (`chat`, `decide`, `see`, `hear`, `speak`) instead of leaking backend-specific shapes. Klanker needs its own controlled verb vocabulary, plus versioned domain verb packs.
3. **Server owns no engine logic.** `llb-serve` routes verbs to providers and contains no engine implementation. `klankerd` should route turns, jobs, and capabilities to harness, relay, workspace, voice, memory, keys, plugins, and host providers without reimplementing those providers.
4. **Honest unavailability.** Eureka returns explicit `503` until a sense is configured. Klanker resolution/invocation must return structured `missing`, `forbidden`, or `provider_unavailable` instead of pretending a fallback is equivalent.
5. **Backend × verb parity battery.** Eureka grades every backend on every verb with real routes, measured tolerances, stability runs, receipts, and teardown. Klanker needs a surface/provider × verb conformance matrix, with explicit expected `missing` cells.
6. **Contract-first verification.** Wire format, cancellation, streaming, health, and error shape are tested as contracts. Klanker's ABI harness should exist before broad surface expansion.
7. **Scratch-only artifacts / deterministic hygiene.** Generated assets stay out of source trees where possible; generated runtime bundles are rebuilt deterministically and checked.

---

## 3. Target architecture & runtime seams

```text
┌─────────────────────────────────────────────────────────────────┐
│ Thin projections                                                │
│ CLI │ HTTP ABI │ web shell │ Tauri desktop │ quick-ask overlay │
│ MCP/agent bridge │ future PWA/mobile                            │
└──────────────▲────────────────────────▲─────────────────────────┘
               │ versioned verb ABI     │ authenticated reverse-RPC
               │ (HTTP+SSE / in-proc)   │ (desktop host.* providers)
┌──────────────┴────────────────────────┴─────────────────────────┐
│ klankerd control-plane kernel (inside `klanker serve`)          │
│ operation dispatcher │ auth/grants │ cancellation │ idempotency │
│ event/stream sequencer │ multi-host forwarder │ audit/receipts  │
├─────────────────────────────────────────────────────────────────┤
│ Central capability graph + resolver                             │
│ builtin/core providers │ plugin providers │ workspace overrides │
│ provides/needs │ affordances │ ranks │ approvals │ collisions   │
├─────────────────────────────────────────────────────────────────┤
│ Domain providers                                                │
│ harness/jobs │ relay turns/streams │ workspace/store │ memory   │
│ voice/STT/TTS │ keys/secrets │ files/blobs │ triggers │ host OS │
└─────────────────────────────────────────────────────────────────┘
```

### 3.1 Process boundary: in-process kernel before daemon split
`klankerd` is initially a **bounded module and dispatcher inside `klanker serve`**, not a freshly split daemon process. That is the steelman: the suite already has fragile lifecycle coupling across relay, harness, sync, and desktop (`src/klanker/serve_boot.py`, `src/klanker/daemon.py`), and a premature process split would multiply Windows service/upgrade failure modes before the contract is proven. The trade-off is weaker process isolation at first. The boundary is still enforced by the dispatcher, schemas, and tests; once the ABI battery is green, extracting a separate `klankerd` process is mechanical rather than architectural.

### 3.2 HTTP ownership seam (`klanker serve` ↔ `agents-relay`)
Today `agents_relay` owns the HTTP listener (`http_adapter.py`), auth middleware, SSE loops, and static web serving (`AGENTS_RELAY_WEB_DIR` via `src/klanker/web_assets.py`), while `klanker` grafts `/v1/klanker/*` onto it via `src/klanker/mgmt.py`.

Steelman for Waves A1–P5: **mount one clean dispatch seam (`/v1/abi/*`, `/next/*`, `/plugins/*` with strict CSP headers) via `klanker`'s existing `mgmt.py` graft** rather than rewriting `agents_relay`'s HTTP server upfront. The `klankerd` dispatcher itself stays transport-agnostic so `klanker serve` can later invert ownership (owning the top-level HTTP front door and mounting relay handlers underneath) without changing any verb contract.

### 3.3 Reverse-RPC seam (Desktop → Daemon for `host.*`)
`klankerd` is the HTTP server; Tauri desktop is a client. When a plugin, CLI, or MCP caller invokes a desktop-provided host capability (`host.selection.read`, `host.overlay.*`, `host.hotkey.*`, local desktop media), `klankerd` must be able to invoke it without reviving a second unauthenticated callback bridge (`dumbo/server.rs`).

Steelman: **Desktop opens one authenticated reverse-RPC session to `klankerd`** using the same SSE-downstream + POST-response `rpc-req` / `rpc-res` pattern already proven in `agents-relay` `channel.py`. Desktop registers its `host.*` providers tagged with its `device_id`. Callers target an explicit `device_id` (or the sole active local desktop when unambiguous); if zero desktops are connected the resolver returns `missing`, and if multiple desktops match without a target it returns `ambiguous`.

---

## 4. ABI shape

The ABI is a **small kernel plus versioned domain verb packs**. This avoids both failure modes: a vague generic endpoint that hides all semantics, and an unbounded kernel that absorbs every domain feature.

### 4.1 Kernel ABI — small, stable, mandatory

These are the operations every conforming daemon implementation must understand.

| Area | Verbs | Notes |
|---|---|---|
| system | `system.health`, `system.describe` | readiness truth (`warming`/`ready`/`degraded`), ABI version, verb packs, `host_id`, device identity |
| turns | `turn.submit`, `turn.steer`, `turn.cancel` | long-running by default; honors `session:host` forwarding, run-lock leases, and `X-Klanker-Hop` loop guard |
| streams | `stream.subscribe` | one multiplexed typed event stream with topic filters, cursors, baselines, deltas (rolled out incrementally by topic: `turn` → `ui-state`/`plugin` → `presence`/`workshop`) |
| jobs | `jobs.catalog`, `jobs.call`, `jobs.get`, `jobs.cancel` | job/kernel execution; schema introspection; no hidden shell execution |
| capabilities | `capability.list`, `capability.resolve`, `capability.invoke`, `capability.pin`, `capability.unpin` | resolver is explicit and auditable |
| state | `state.get`, `state.set`, `state.patch` | scoped optimistic concurrency with explicit **storage class** (`local-ui` vs `synced-store` vs `host-only`); plugins only receive their granted scope |
| blobs | `blob.put`, `blob.get`, `blob.stat` | content-addressed; HTTP binding supports byte ranges |
| plugins | `plugin.list`, `plugin.get`, `plugin.install`, `plugin.enable`, `plugin.disable`, `plugin.uninstall`, `plugin.reload` | plugin manager is core-owned even if rendered through plugin mechanics |
| approvals | `approval.list`, `approval.get`, `approval.respond` | approval inbox is core control plane |
| triggers | `trigger.emit` | declared external event input; delivery remains at-least-once and workspace-local |

Potentially long-running verbs return an operation handle. Unary results are reserved for reads and deliberately short operations. This makes cancellation, progress, reconnect, auditing, and UI projections uniform.

### 4.2 Versioned domain verb packs — explicit but modular

Core control-plane capabilities are catalogued with schemas and availability, and invoked through `jobs.call` or `capability.invoke` rather than endlessly expanding the kernel dispatcher. Initial packs:

- `session.*`: list/get/create/archive/fork, `session:host` binding, failover/takeover.
- `workspace.*`: workspace lifecycle (create/list/get/patch/archive/restore/delete), sharing/membership, sync policy. Core control plane; surfaced by the A0 route inventory which showed workspace CRUD is too large to bury inside `session.*` or `files.*`.
- `memory.*`: query/write typed memory (`agents-memory`).
- `skills.*`: list/get/reload (`agents-harness` skill dir).
- `mcp.*`: list/describe/call external connectors.
- `usage.*`: instance ledger queries.
- `keyring.*` / `secret.*`: status and host-mediated use only; never raw private key or bearer disclosure.
- `files.*` / `docs.*`: workspace files/docs/uploads, distinct from content-addressed blobs.
- `onboarding.*`: first-run readiness, provider choices, initial host/workspace setup.
- `voice.*`: `voice.transcribe`, `voice.synthesize`, later duplex session operations.
- `host.*`: selection/clipboard/overlay/hotkey/notification/media-provider operations supplied by the active host projection over reverse-RPC.
- `workshop.*`: aggregate map/presence projections and synced `map:*` arrangement once the workshop slice lands.

### 4.3 Storage classes and multi-host sync boundary

`state.*` must respect the existing suite layering ([`../ARCHITECTURE.md`](../ARCHITECTURE.md)) instead of inventing a third state pile:

| Storage class | Backing store | Cross-host sync | Examples |
|---|---|---|---|
| `local-ui` | `<ws>/.local/workspace-state.json`, `<ws>/.local/plugins/<id>/state.json` (atomic rename; `.local/` fails `is_path_safe` — per-device by construction) | Never synced | `dev:*` keys — physical layout: window/panel geometry, overlay flags, widths |
| `synced-store` | `<ws>/store.db` `state:<scope>/<key>` datoms (`agents-store` + `agents-sync` op-log, LWW on ord) | Synced under `workspace.json` `sync_policy` | `shell:chrome` (ribbon/tabs/selection), `chat:<ws>` drafts/read-cursors, coachmarks; plus `msg:*`/`map:*`/`session:*`/`board:*`/`persona:*`/`cfg:*`/`mem:*`/`notif:*` projections |
| `host-only` | `<host>/...` (never-sync boundary) | Strictly forbidden across wire | vault secrets, `keys/`, `users.json`, pairing/hubs, provider manifests, `<ws>/run/` |

Plugins may read/write only their own `local-ui` scope and explicitly granted `synced-store` projections. No plugin may access `host-only` storage.

**Chrome-state key taxonomy (maintainer ruling, landed):** the *key prefix* declares the distribution class. `dev:*` keys bind `local-ui` at the kernel — per-device by construction, because monitors and window geometry differ. Domain namespaces bind through `agents_workspace.domain_storage_class` (`ui:*`/`plugins:*` → `synced-store`, `blobs:*` → `local-ui`, unlisted → `host-only`); every other prefix keeps the caller-declared class. Declaring a mislabeled class for a bound namespace is `invalid_request`. The local-ui file pile relocated `<ws>/ui/` → `<ws>/.local/` because the `ui` domain binds `synced-store` — a JSON pile inside a synced domain would file-sync; reads lazily rename a legacy file forward once. `state:*` datoms mint under the `state@<node>` local origin (a `LOCAL_ACTOR_KINDS` member) so the spoke drain ships them and peer copies never echo; `wssync` emits a `uistate.changed` bus event carrying the committed rows when an op batch touches `state:*`, which the kernel folds onto the `ui-state` topic as `{source:"sync", entries:[…]}` — remote chrome baselines/patches connected shells the same way a local commit does. `state:deleted` is the restorable tombstone reserved for a future `state.del`; remote tombstones already fold out of the projection and reads. See daemon-abi-v1 §5.6/§7.2.

### 4.4 Plugin-contributed vocabulary

Plugins may declare new job verbs/capabilities. Identical declarations dedupe; same id with different shape is a collision and fails install loud. Plugin vocabulary is visible in `jobs.catalog` / `capability.list`, but does not become kernel ABI merely by existing.

### 4.5 Envelope, scope, and identity

Every operation specification must pin:

- `schema`: ABI/schema version (`abi/v1` family; no product prefix in protocol tokens).
- `verb`: controlled dot-name.
- `scope`: explicit `workspace_id`, `session_id`, `host_id` / `device_id`, `persona_id` where applicable. Projections may infer conveniences, but must pass explicit scope to the daemon.
- `idempotency_key`: required for retryable mutating operations.
- `operation_id` / `turn_id` / `job_id`: returned for long-running work.
- `caller`: authenticated identity plus caller class (`operator-ui`, `cli`, `mcp-agent`, `remote-device`, `plugin-t1`, `plugin-t2`) and attenuated grant set.
- `trace_id`: every invocation emits one trace/receipt id.

### 4.6 Error taxonomy

A small shared error shape is mandatory across unary and streaming responses:

```json
{
  "error": {
    "code": "missing_capability",
    "message": "no provider satisfies speech.synthesize with affordance stream",
    "details": {},
    "retryable": false
  }
}
```

Minimum codes: `unauthorized`, `forbidden`, `not_found`, `invalid_request`, `conflict`, `missing_capability`, `ambiguous_capability`, `provider_unavailable`, `host_offline`, `wip_unpushed`, `lease_conflict`, `hop_limit`, `cancelled`, `timeout`, `internal`. HTTP status is a projection of the error code, not the source of truth. SSE error events use the same shape.

### 4.7 Cancellation, streaming, reconnect

- Every long operation has an explicit cancel verb; closing a browser/EventSource must never be the only cancellation mechanism.
- `stream.subscribe` opens with per-topic baselines (`generation`, `seq`, `cursor`), then typed deltas (`append`, `insert`, `remove`, `patch`, `replace`).
- A sequence gap, generation mismatch, overflow, or expired cursor causes an explicit baseline replace, not a silent patch attempt.
- `turn_end` / `job_end` compaction may omit already-streamed payload but must emit a terminal settled event.
- The browser/web-engine law remains `incremental == recompute`: DOM/state after delta application must equal a fresh render of final persisted state.
- Topic rollout is incremental: `turn`+`jobs` in A1/P1, `ui-state` and `plugin` in A2/P2, `presence` and `workshop` in A5. Terminals ride their owning topic (`turn_end`/`jobs`) and participate in per-topic sequencing; see `docs/spec/daemon-abi-v1.md` §8.

### 4.8 Auth, attenuated grants, and webview security boundary

- **No raw secrets in JS realms:** `apps/desktop/src-tauri/src/lib.rs` currently exposes `#[tauri::command] fn secret_get(account: String)` directly to the Tauri webview. Because Tier-1 (`shadow-wc`) elements share the document JS realm, `secret_get` MUST be removed from webview-accessible IPC before Tier-1 plugins load in desktop. Rust reads/writes the OS keyring on behalf of the host vault / `klankerd` directly and exposes only non-secret status/set/delete flows through operator-authenticated mediation.
- **Trust tiers enforced literally (Rev 4 §7):**
  - **L0 (`css-only` or first-party bundled `shadow-wc`):** CSS themes/assets, or Svelte-compiled custom elements bundled with `klanker` / `lolaplex-ui` (first-party shell components such as built-in Chat or `ws.dumbo-prompt`).
  - **L1 (workspace agent-generated `shadow-wc`):** Strictly `agents-design` `compiled-ir` with host-recomputed `irSha256` (install gate = `AcceptanceHook` policy, not manifest trust), 5 fail-closed rules passed, and zero **plugin-authored** JS — the IR is data; executable code is limited to host-pinned first-party runtime (IR `runtime` URLs resolve against a host allowlist).
  - **L2 (third-party, MCP App, or any custom-JS workspace plugin):** Mandatory `<iframe sandbox="allow-scripts">` (opaque `null` origin — NEVER `allow-same-origin`), strict CSP (`default-src 'none'; connect-src 'none'` by default), and `AppBridge` `postMessage` JSON-RPC.
- **Attenuated capability grants:** Plugins never receive the user's operator bearer token (`RELAY_WEB_TOKEN` / `RELAY_SECRET`). Every plugin call passes through a scoped grant bound to `(plugin_id, workspace_id, approved_capabilities)` enforced server-side by `klankerd`.

### 4.9 Transport bindings

Canonical transport for the first implementation is local HTTP + SSE because it matches the existing Python stdlib relay, browser shell, reverse proxies, and tests. The ABI itself remains transport-independent:

- **HTTP binding:** `/v1/abi/*` verb/operation endpoints plus SSE binding for `stream.subscribe`; legacy `/v1/*` endpoints become measured compatibility adapters.
- **CLI projection:** `klanker` subcommands call the same dispatcher/contracts.
- **MCP projection:** selected verbs/capabilities exposed as tools, with identical authorization and approval behavior.
- **Tauri/desktop:** consumes the local HTTP ABI for domain work; connects back over the authenticated reverse-RPC stream to serve `host.*` capabilities.
- **Future JSONL stdio binding:** can be added without changing verbs, modeled after eureka's engine child protocol, after HTTP conformance is green.

---

## 5. Capability graph and plugin kernel

The Rev 4 registry is the base composition layer, not a later UI feature.

1. Core services register as built-in providers in the same graph as plugins. They are non-removable and marked core; plugins cannot replace them.
2. Plugin install validates `plugin/v1`, verifies provenance/capability grants, then atomically registers `provides` rows. Any verb/capability collision aborts install before side effects.
3. `capability.resolve` is side-effect free. `capability.invoke` performs resolution, permission checks, workspace overrides, secret/media/device mediation, then dispatches to the provider.
4. Resolver results stay exactly `ok`, `missing`, `ambiguous`, `forbidden`. `ambiguous` is a picker in UI projections; non-UI callers receive structured ambiguity.
5. First use of permission-gated providers prompts once per workspace and persists the decision. Plugins never receive raw private keys, provider tokens, unrestricted filesystem, shell, network, microphone, or loopback audio.
6. Trigger delivery is declared, at-least-once, workspace-local. The trigger catalog/scheduler is core infrastructure even when trigger payloads originate from plugins.
7. Host-owned capabilities include media capture, selection/clipboard access, overlay windows, hotkeys, notifications, and secrets release. Tier-1/Tier-2 plugins consume them only through the host bridge.
8. `voice.duplex | (speech.recognize & speech.synthesize)` remains an explicit disjunction. Absence of duplex does not imply the pair.
9. Important honesty gate: SSE cannot carry live browser microphone upstream as a duplex transport. v1 voice is push-to-talk/batch unless a real duplex transport is specified. Until then `voice.duplex` is honestly `missing`, not emulated.

---

## 6. Projection model

### 6.1 Web shell & `web-engine` boundary

- New greenfield tree at `apps/web-shell/` during migration; served behind `/next/` or `KLANKER_WEB_SHELL=next`. On cutover it becomes the real `apps/web` lineage.
- `web-engine` owns generic runtime orchestration (`w-*` directives, `w-preserve`, `w-swap-oob`, `<w-stream>`). Today `web-engine`'s `<w-stream>` is HTML-fragment swap only and `ReactiveScope` has no `apply(delta)` yet; generic typed-delta primitives belong in `web-engine`, while **Klanker's ABI client and `HostBridge` stay strictly inside `apps/web-shell/`** (zero consumer concepts in `web-engine`, per `web-engine/AGENTS.md`).
- `lolaplex-ui` supplies `lx-*` / design-token custom elements. Shell chrome uses slots/contribution points rather than hardcoded product screens.
- Prefer multi-page/static entry surfaces where practical (main shell, quick-ask overlay, workshop), following the multi-entry pattern noted in [`../ROADMAP.md`](../ROADMAP.md), not one giant SPA router.
- Existing React `apps/web` is frozen for new feature work except critical fixes. It is the compatibility oracle, not the architectural future.

### 6.2 Tauri desktop

- Thin renderer of the same web shell.
- Rust owns only OS truth: serve lifecycle, keyring integration (host-vault/daemon side only, no `secret_get` to JS), global shortcuts, tray, frameless overlay windows, monitor/position math, selection capture, autostart, updater, sleep/resume, and webview watchdog.
- No provider registry, chat history database, streaming client, model abstraction, or settings duplication in Rust.
- Desktop connects to `klankerd` over the authenticated reverse-RPC stream (§3.3) to expose `host.selection.read`, `host.overlay.*`, `host.hotkey.*`, and local desktop media/voice providers where available.

### 6.3 Quick-ask overlay

- Native frameless always-on-top window/hotkey mechanics are host capabilities.
- The visible quick-ask UI is the first-party (`L0`) `ws.dumbo-prompt` overlay contribution, authored as a Svelte-compiled custom element and mounted by the shell/host.
- Submit path is exactly `turn.submit` + `stream.subscribe`; context assembly is explicit input context, not a separate provider stack.
- Selection capture uses `host.selection.read` and returns structured provenance (`uia`, `clipboard`, `none`, error), preserving Dumbo's placeholder filtering and modifier-release care.

### 6.4 CLI and MCP

These are first-class conformance surfaces. If a verb cannot be driven from CLI or MCP where appropriate, the ABI is incomplete or too UI-specific.

### 6.5 Svelte custom-element discipline

Svelte is the canonical component-authoring tool, but not the shell owner. The de-slop rules for the greenfield shell and first-party custom elements are:

- `web-engine` owns shell orchestration and synchronization; Svelte components own only their local widget state.
- Use Svelte 5 runes: `$props()` for inputs, `$state` only for genuinely mutable local UI state, and `$derived` for computed values. Do not use `$effect` as a derivation or prop-synchronization mechanism.
- Use `$effect` only for real browser/DOM side effects, subscriptions, and cleanup, and always return disposers where applicable.
- Compile components to custom elements with explicit serializable props and upward events. No hidden singleton stores, no SvelteKit router, no framework-level global state container inside a component or plugin.
- Receive ABI/host access through the host bridge or component context; never import a second copy of the daemon client or invent plugin-private endpoints.
- All network/subscription work must be abortable and must disappear with plugin teardown.
- Style through `--lx-*` tokens and scoped component CSS. No hardcoded product palette, no global selectors, no inline theme blobs.
- Render `missing`, `ambiguous`, and `forbidden` capability states explicitly. A component must not disguise absence as empty data.
- Build artifacts are versioned static bundles. The host does not run Node, Vite, or a bundler at runtime.

### 6.6 Build, vendoring, and dual-shell serving pipeline

- Node/pnpm is a **build-time tool only** (compiling `lolaplex-ui` Svelte custom elements and `apps/web-shell/` static assets), never a runtime dependency of `klanker serve`, Docker images, or Tauri.
- During migration, `scripts/vendor-web.py` continues vendoring `apps/web/dist` → `src/klanker/_web` (served at `/`) and adds an opt-in vendoring step for `apps/web-shell/dist` → `src/klanker/_web_next` (served at `/next/`, or at `/` when `KLANKER_WEB_SHELL=next`).
- **Vendored-artifact rule (pinned by `docs/research/web-shell-vendoring-pipeline.md`):** klanker vendors *prebuilt artifacts* — `web-engine.runtime.js` (committed bundle, already contains `w-delta-stream`), `lx-components` `dist/` (library-mode ES entry + `chunks/` + CSS, `npm run build` in lolaplex-ui), `w-components` plain `src/*.js` — into `apps/web-shell/vendor/` with an `ORIGINS.lock` (repo/ref/sha256 per file, lolaplex-ui schema) refreshed by a new stdlib `scripts/vendor-shell-assets.py`. Downstream vendors artifacts, never source trees (Docker build context is klanker-only). `apps/web-shell/` needs **no bundler** for the empty-shell wave: static `index.html` + `<script type="module">` importing `vendor/` directly. No SPA fallback exists in `serve_static` — the shell uses multi-page/hash navigation (no client router).
- **CSP ruling — directive-free shell v0:** `web-engine` evaluates `w-text`/`w-show`/`w-bind`/`w-on:*`/`w-class:*` directive expressions via `new Function` (`runtime/src/core.js`), which **breaks under `script-src 'self'` without `'unsafe-eval'`** — and `'unsafe-eval'` is rejected because it collapses the L1/L2 security story. Ruling: the empty shell uses compiled custom elements + explicit JS wiring only; no directive-expression attributes in shell v0 markup. A CSP-safe directive interpreter in `web-engine` is a possible later wave if directive-driven UI is wanted. `<w-stream>`/`<w-delta-stream>` and all `lx-*`/`w-*` elements are unaffected (no eval). `/next/*` serves `script-src 'self'`; `/plugins/*` serves `default-src 'none'; script-src 'self'; connect-src 'none'` (plus `connect-src 'self'` where delta-stream SSE to `/v1/abi/stream` is needed). Static serving keeps mirroring the `RELAY_WEB_TOKEN` gate; `/next/?token=` landings delegate the login leg, and `KLANKER_WEB_SHELL=next` must preserve `?token=` passthrough.
- `klanker serve` serves `/plugins/<id>/dist/*` with strict CSP headers, canonical path-jailing inside `<ws>/plugins/<id>/dist/`, and no `allow-same-origin` grant for Tier-2 iframes.
- Tauri dev/release builds can point their main and quick-ask webviews at `/next/` behind a build/config flag before P6 cutover.

---

## 7. Dumbo port mapping

| Dumbo piece | Port decision |
|---|---|
| `overlay.rs` frameless window, tray menu popup, positioning, Windows hardening, hotkeys | Adapt into Klanker desktop host overlay/tray/hotkey provider. Keep the hard-earned Windows behavior; do not bury it inside a plugin. |
| `selection.rs` UIA capture, clipboard fallback, `simulate_copy`, modifier-release handling | Port as host capability `host.selection.read` with structured provenance/errors over Desktop reverse-RPC. Windows-specific tests/oracles required. |
| `watchdog.rs` webview dead/blank detection, pulse, sleep/resume, restart-once | Port almost intact as desktop resilience supervisor, expanded to watch daemon health and shell webview truth. |
| `chat.rs` provider streaming/context assembly | Do not port provider plumbing. Replace with daemon `turn.submit` / `stream.subscribe`; keep only context assembly shape at the projection edge. |
| `providers.rs`, provider keys/settings | Do not port. Replaced by core provider configuration + keyring/secrets mediation. |
| `history.rs` SQLite chat store | Do not port. Replaced by workspace session history/control plane. |
| `stt.rs` capture/transcribe/refine/inject flow | Port user flow and hotkey semantics, but route transcription/refinement/injection through explicit daemon capabilities/jobs. No direct provider/key logic in the overlay. |
| `tts.rs` playback/state/hotkeys | Port user flow via `voice.synthesize` / `speech.synthesize` providers (agents-voice/agents-relay first; local desktop provider later). |
| `server.rs` local agent/HUD bridge | Do not port as a second HTTP bridge; absorb into agents-voice or reverse-RPC host event/notification capabilities. |
| Svelte UI (`OverlayAsk`, markdown, settings/tray fragments) | Reuse design/behavior where useful, compiled as custom elements (`L0`) against the ABI rather than a SvelteKit app shell. |

---

## 8. Leap-frog wave plan

The waves alternate kernel hardening (`A`) and projection/feature proof (`P`). A wave is not complete when code exists; it is complete when its conformance cells and falsifying checks pass. Dependencies are indicative, not permission to serialize all work forever.

| Wave | Type | Deliverable | Acceptance gate |
|---|---|---|---|
| **A0 — ABI oracle** | kernel/spec | This megaplan; `docs/spec/daemon-abi-v1.md`; machine-readable schema skeletons; inventory of all `/v1/*` and `/v1/klanker/*` routes classified as kernel/adapter/core-pack/reject; pinned HTTP graft seam, multi-host/storage-class contract, Desktop reverse-RPC wire spec, caller auth model | Every existing wire route has an explicit mapping. No unowned state, unaddressed reverse-call path, or hidden ambient scope remains in the spec. |
| **P0 — conformance harness** | verification | `tests/abi/` JSONL fixtures, schema validators, fake/reference providers, matrix runner, receipts format | Harness runs the same operation transcript against in-process dispatcher and HTTP server. Failure cells are explicit, not skipped silently. |
| **A1 — operation kernel** | kernel | dispatcher, verb registry, request/response envelopes, caller auth + attenuated grants, idempotency, cancellation registry, multi-host forwarding/lease errors, `turn` topic on `stream.subscribe`, `/v1/abi/*` graft hook in `mgmt.py`, audit/trace ids | Contract tests for system/turn/jobs/state/blob/approval envelopes and multi-host error codes pass. Legacy relay tests remain green. |
| **P1 — turn/chat parity + stream primitives** | projection | normalize `/v1/turn`, `/v1/stream`, chat stop/inject as adapters over `turn.submit`, `turn.steer`, `turn.cancel`, `stream.subscribe`; land generic typed-delta primitives in `web-engine` (if required for P2) | CLI + HTTP + existing React compatibility pass same turn/cancel/reconnect fixtures. Stream gap causes baseline replace. |
| **A2 — capability graph + state substrate** | kernel | registry/resolver, overrides, collision handling, audit; `plugins`/`ui`/`blobs` workspace domains in `agents-workspace`; `state.*` storage classes (`local-ui` vs `synced-store` vs `host-only`); `ui-state` / `plugin` stream topics; dual-shell `/next/` + `/plugins/*` CSP serving and `vendor-web.py` support | Resolver unit/property tests cover missing/ambiguous/forbidden/rank/override/collision. Atomic state crash tests, never-sync boundary tests, and blob roundtrip/range tests pass. |
| **P2 — empty web shell + greenfield Chat + Tier 0/1/2 proof** | projection | greenfield `apps/web-shell/` behind `/next/` flag: slots, ribbon, tabs, overlays, state restore; **first-party Chat surface** (composer, streaming markdown, branching, tool-call cards, end-follow, cursor pagination); Tier-0 CSS theme; Tier-1 compiled custom element; **Tier-2 `iframe-mcp` + `AppBridge` `postMessage` sandbox proof**; reversible teardown | Playwright proves install/enable/disable/uninstall reverses DOM/CSS/listeners; `incremental == recompute` passes for tabs and streaming chat; Tier-2 iframe runs under opaque `null` origin without `allow-same-origin` and fails closed on ungranted calls. |
| **A3 — host capability plane + webview hardening** | kernel | authenticated Desktop → Daemon reverse-RPC (`rpc-req`/`rpc-res` by `device_id`); host provider interface for selection/clipboard/overlay/hotkey/media/notification/secrets mediation; **remove `secret_get` from Tauri webview IPC** | Host capabilities resolve by `device_id` or return honest `missing`/`ambiguous`; plugin cannot invoke without grant; webview JS cannot invoke raw keyring reads; secrets never appear in plugin state/logs. |
| **P3 — desktop + Dumbo overlay/resilience** | projection | Tauri loads `/next/` behind flag; `watchdog.rs` resilience supervisor; quick-ask native host mechanics (`overlay.rs`) + `ws.dumbo-prompt` custom element; UIA/clipboard `host.selection.read`; Tier-2 `iframe-mcp` check under Windows WebView2 | Windows oracle: hotkey → prewarmed overlay → capture context → streamed turn → hide/reopen state. Induced webview death/blankness is detected and recovered once; no duplicate desktop business logic. |
| **A4 — voice + control-plane verb packs** | kernel | explicit schemas/catalog entries for `voice`, `session`, `memory`, `skills`, `mcp`, `usage`, `keyring`/`secret`, `files`/`docs`, `onboarding`, `approval`; provider bindings to agents-voice/agents-relay/store/memory/harness | Catalog/resolution tests pass with fake providers in CI and real local smoke where configured. `voice.duplex` remains `missing` unless a real transport exists. |
| **P4 — voice + approvals + onboarding + control-plane surfaces** | projection | push-to-talk/STT/TTS/inject flows and voice status/chooser; **Approvals UX** (HTML `<form>` bridge over `approval.*`); **Onboarding & provider setup** (`/v1/onboarding` pack); core memory/skills/MCP/usage/sessions/secrets/files screens as core-owned surfaces | Voice matrix reports pass/missing honestly per web/desktop; approval roundtrip and first-run onboarding pass over ABI only; no provider keys in plugin/browser state. |
| **A5 — workshop/event semantics** | kernel | workshop aggregate/projection pack, `presence`/`workshop` stream topics, `map:*` synced datoms in `agents-store`, trigger bus integration, board connector keyring auth mediation | Workshop S1/S2 data works without unbounded per-workspace fan-out or silent stale presence. Board token/keyring mediation proven. |
| **P5 — workshop + board projection** | projection | workshop home surface in new shell; object-action grammar; SSE liveness; early issue-board connector (`plugin.issues`, Rev 4 §12.5) | Workshop S1/S2 acceptance passes in web shell; board plugin uses keyring-released bearer and never stores it in plugin state or webview script. |
| **A6 — conformance/performance hardening** | kernel/verification | full provider × verb and surface × verb matrix, stability runs, latency/receipts, Rev 4 §15.2 control-plane decisions (updates, backup/export, scheduler, traces, personas/grants) | Every cell is pass or declared missing/forbidden with evidence. Budgets measured for shell load, stream overhead, overlay hotkey visibility, watchdog recovery. |
| **P6 — cutover / feature-complete** | projection/migration | `apps/web-shell/` becomes default; Tauri defaults to it; React tree archived/removed in a separate maintainer-approved step; compatibility adapters either retired or explicitly versioned | Critical parity matrix green. No new React screens remain. Rollback path is a flag/config change, not a code resurrection. |

---

## 9. Feature-complete matrix

“Feature complete” is a matrix, not a vibe.

**Surfaces/projections:** CLI, HTTP ABI, MCP/agent bridge, web shell, Tauri desktop, quick-ask overlay.

**Kernel verbs:** system, turn, stream, jobs, capability, state, blob, plugin, approval, trigger.

**Provider packs:** session, memory, skills, MCP, usage, keyring/secrets, files/docs, onboarding, voice, host OS, workshop/board.

Each cell is one of:

- `pass` with receipt/evidence;
- `missing` intentionally because the surface/provider does not offer it;
- `forbidden` intentionally for security/policy;
- `unsupported` only when declared in the matrix with a reason.

A cell may not be silently untested. CI uses fake providers for deterministic contracts; real-provider smoke receipts are separate measured artifacts.

---

## 10. Verification harness design

1. **Operation transcripts:** JSONL fixtures of verb requests and expected response/event shapes.
2. **Schema validation:** machine-readable request/response schemas per verb, versioned under the ABI spec.
3. **Reference backend:** in-process fake providers implementing all core verbs deterministically.
4. **Live backend:** `klanker serve` with harness/relay/workspace/voice adapters.
5. **Surface drivers:** CLI subprocess, HTTP client, MCP client, Playwright for web shell, Tauri/Desktop oracle scripts where automatable, manual oracle where not.
6. **Negative tests:** missing capability, ambiguous capability, forbidden permission, collision install, unapproved secret/media access, webview secret-read refusal, Tier-2 sandbox escape refusal, multi-host `host_offline` / `wip_unpushed` / `lease_conflict` / `hop_limit`, cancellation, stream gap/reconnect, plugin teardown, blob corruption, atomic-write crash.
7. **Differential law:** incremental DOM/state equals fresh recompute for stream/tab/plugin state sequences.
8. **Receipts:** measured latency/stability artifacts, pinned commit/hash/platform, in the spirit of Klanker's evidence discipline.

---

## 11. Migration bridge and cutover rules

1. Existing `/v1/*` endpoints remain operational through adapters while the ABI is introduced. Adapter behavior must be conformance-tested, not assumed.
2. The React app is the comparison oracle. It is not extended with new feature slices once the greenfield shell starts.
3. The web shell starts behind `/next/` / `KLANKER_WEB_SHELL=next`. Tauri can opt into it per build/config before cutover.
4. Cutover requires critical parity, not total cosmetic parity: sessions/chat/stream/cancel/branching, workspace switching, onboarding/provider configuration, approvals UX, keyring/secrets status, plugin install/enable/disable (Tier 0/1/2), quick-ask overlay, voice paths declared available, workshop home, and update/serve lifecycle.
5. After cutover, legacy React code is archived or deleted in a separate maintainer-approved step. The migration bridge is explicitly temporary.

---

## 12. Cross-repo dependencies

- `agents-workspace`: first-class `plugins`, `ui`, `blobs` domains; never-sync boundary enforcement intact.
- `agents-relay`: strict I/O boundary preserved; minimal `/v1/abi/*` + `/next/*` + `/plugins/*` mount hook, CSP/SSE/cancel compatibility only where proven necessary.
- `agents-harness`: job catalog/schema/cancellation/approval integration; no Klanker imports.
- `agents-voice` + relay voice: canonical STT/TTS providers before considering local desktop weights.
- `agents-memory`, `agents-traces`, `agents-store`, `agents-keys`, `agents-sync`: core control-plane and op-log providers.
- `web-engine`: strictly generic typed-delta stream/scope primitives only when P1/P2 proves need; zero Klanker concepts inside `web-engine`.
- `lolaplex-ui`: Svelte-compiled custom elements and token host integration.

---

## 13. Explicit trade-offs

1. **In-process kernel before daemon split:** faster and safer contract proof, weaker process isolation initially.
2. **Grafting `/v1/abi/*` onto `agents-relay`'s HTTP server before inverting listener ownership:** avoids rewriting relay HTTP/auth upfront, at the cost of keeping `mgmt.py` as the mount seam until after ABI conformance is proven.
3. **Authenticated Desktop reverse-RPC over a second HTTP listener:** keeps one auth/trust plane and retires `dumbo/server.rs`, at the cost of managing reverse-RPC reconnect/liveness inside desktop.
4. **HTTP+SSE before JSONL/WebSocket/duplex transport:** matches current stdlib architecture, but real duplex voice remains unavailable until a suitable transport is designed.
5. **Canonical verbs over pure REST elegance:** better conformance and dynamic plugin vocabulary, less idiomatic resource-oriented REST.
6. **Chat mechanics core, chat surface mounted via shell/plugin slots (`L0`):** `turn.submit` / stream / cancel must exist before plugins; the visible Chat tab still mounts cleanly as a first-party shell surface.
7. **No direct Dumbo voice/provider port:** avoids duplicate secret/provider stacks, at the cost of reimplementing some user-flow polish around agents-voice/relay contracts.
8. **Svelte custom elements without SvelteKit ownership:** preserves web-engine shell purity and plugin isolation, but gives up SvelteKit routing/data conveniences.
9. **Temporary dual UI trees:** necessary migration bridge, but strictly time-boxed by freeze/cutover rules.

---

## 14. Open decisions not closed here

- Exact final package/process name and timing for extracting a standalone `klankerd` binary (and inverting HTTP listener ownership from `agents-relay` to `klankerd`).
- Final HTTP route layout under `/v1/abi/*` versus compatibility aliases.
- Real duplex audio/video transport.
- Which Rev 4 §15.2 control-plane proposals are accepted: personas/grants, scheduler surface, traces browser, provider configuration, plugin manager screen, updates, backup/export, approvals inbox.
- Whether `apps/web-shell/` is eventually renamed in place or replaces `apps/web/` through a branch/move at cutover.

---

## 15. First concrete board decomposition

These are not implemented by this document. They are the first cards/slices to cut when starting Wave A0.

1. **A0 — ABI oracle:** write `docs/spec/daemon-abi-v1.md`, JSON schemas, legacy `/v1/*` + `/v1/klanker/*` route inventory, multi-host/storage-class table, and reverse-RPC wire spec.
2. **P0 — Conformance harness:** `tests/abi/` JSONL fixture runner, schema validator, fake reference providers, and matrix reporter.
3. **A1 — Operation kernel:** dispatcher, envelope, caller auth/attenuation, cancellation, multi-host errors, `turn` stream topic, and `/v1/abi/*` graft hook inside `klanker serve`.
4. **P1 — Turn adapter + stream primitives:** map `/v1/turn`, `/v1/stream`, chat stop/inject onto the kernel; add generic typed-delta primitives in `web-engine` if needed.
5. **A2 — Capability registry & state substrate:** implement Rev 4 §10 with collision/fail-closed tests, `agents-workspace` `plugins`/`ui`/`blobs` domains, storage-class routing, and `/next/` + `/plugins/*` CSP serving.
6. **P2 — Empty shell + Chat + Tier 0/1/2 proof:** `apps/web-shell/` skeleton behind `/next/`, first-party Chat surface, Tier-0/1 demo plugins, and Tier-2 `iframe-mcp` `AppBridge` proof.
7. **A3 — Host capability plane & webview hardening:** Desktop reverse-RPC, remove `secret_get` from webview IPC, host provider mediation.
8. **P3 — Desktop + Dumbo overlay/resilience:** Tauri `/next/` flag, `watchdog.rs`, `overlay.rs` + `ws.dumbo-prompt`, `host.selection.read`.
9. **A4/P4 — Voice, approvals, onboarding, and control-plane screens:** PTT/STT/TTS/inject, HTML `<form>` approvals, `/v1/onboarding`, core control-plane tabs.
10. **A5/P5 — Workshop & board:** aggregate/presence pack, `map:*` synced datoms, workshop home, `plugin.issues`.

---

## 16. Risks

- **Re-creating the React monolith inside Svelte/custom elements.** Guardrail: web-engine owns shell orchestration, Svelte components stay local custom elements, and all domain access goes through ABI verbs.
- **Maintaining two UI trees too long.** Guardrail: React feature freeze plus explicit cutover matrix.
- **ABI sprawl.** Guardrail: small kernel + versioned domain packs + plugin vocabulary confined to jobs/capabilities.
- **Plugin/webview secret & capability leakage.** Guardrail: remove `secret_get` from webview IPC, default-deny attenuated grants, no raw secrets/devices, opaque-origin iframe isolation for L2/custom JS, and conformance negative tests.
- **Multi-host regression.** Guardrail: preserve `session:host` forwarding, leases, loop guard, and `store.db` vs never-sync boundaries in A0/A1 fixtures from day one.
- **Fake duplex.** SSE cannot be stretched into honest duplex audio. If duplex matters early, design a real transport as its own hardening wave.
