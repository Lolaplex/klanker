# Klankerd ABI + Empty-Shell Megaplan

**Status:** Rev 0 — architecture megaplan; implementation not started
**Date:** 2026-12-07
**References:** [`klanker-plugin-architecture.md`](klanker-plugin-architecture.md) Rev 4, [`klanker-ui-evolution.md`](klanker-ui-evolution.md), [`klanker-workshop.md`](klanker-workshop.md), [`../ROADMAP.md`](../ROADMAP.md), external inspiration [`phenomenon0/eureka-engine`](https://github.com/phenomenon0/eureka-engine).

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

## 3. Target architecture

```text
┌─────────────────────────────────────────────────────────────────┐
│ Thin projections                                                │
│ CLI │ HTTP ABI │ web shell │ Tauri desktop │ quick-ask overlay │
│ MCP/agent bridge │ future PWA/mobile                            │
└──────────────▲──────────────────────────────────────────────────┘
               │ same versioned verb ABI, no business duplication
┌──────────────┴──────────────────────────────────────────────────┐
│ klankerd control-plane kernel                                   │
│ operation dispatcher │ auth/scope │ cancellation │ idempotency │
│ event/stream sequencer │ audit/receipts │ conformance registry │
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

`klankerd` is initially a **bounded module and dispatcher inside `klanker serve`**, not a freshly split daemon process. That is the steelman: the suite already has fragile lifecycle coupling across relay, harness, sync, and desktop, and a premature process split would multiply Windows service/upgrade failure modes before the contract is proven. The trade-off is weaker process isolation at first. The boundary is still enforced by the dispatcher, schemas, and tests; once the ABI battery is green, extracting a separate `klankerd` process is mechanical rather than architectural.

---

## 4. ABI shape

The ABI is a **small kernel plus versioned domain verb packs**. This avoids both failure modes: a vague generic endpoint that hides all semantics, and an unbounded kernel that absorbs every domain feature.

### 4.1 Kernel ABI — small, stable, mandatory

These are the operations every conforming daemon implementation must understand.

| Area | Verbs | Notes |
|---|---|---|
| system | `system.health`, `system.describe` | readiness truth, ABI version, verb packs, build/instance identity |
| turns | `turn.submit`, `turn.steer`, `turn.cancel` | long-running by default; returns a turn/operation handle |
| streams | `stream.subscribe` | one multiplexed typed event stream with topic filters, cursors, baselines, deltas |
| jobs | `jobs.catalog`, `jobs.call`, `jobs.get`, `jobs.cancel` | job/kernel execution; schema introspection; no hidden shell execution |
| capabilities | `capability.list`, `capability.resolve`, `capability.invoke`, `capability.pin`, `capability.unpin` | resolver is explicit and auditable |
| state | `state.get`, `state.set`, `state.patch` | scoped optimistic concurrency; plugins only receive their granted scope |
| blobs | `blob.put`, `blob.get`, `blob.stat` | content-addressed; HTTP binding should support byte ranges |
| plugins | `plugin.list`, `plugin.get`, `plugin.install`, `plugin.enable`, `plugin.disable`, `plugin.uninstall`, `plugin.reload` | plugin manager is core-owned even if rendered through plugin mechanics |
| approvals | `approval.list`, `approval.get`, `approval.respond` | approval inbox is core control plane |
| triggers | `trigger.emit` | declared external event input; delivery remains at-least-once and workspace-local |

Potentially long-running verbs return an operation handle. Unary results are reserved for reads and deliberately short operations. This is what makes cancellation, progress, reconnect, auditing, and UI projections uniform.

### 4.2 Versioned domain verb packs — explicit but modular

Core control-plane capabilities are catalogued with schemas and availability, but invoked through `jobs.call` or `capability.invoke` rather than endlessly expanding the kernel dispatcher. Initial packs:

- `session.*`: list/get/create/archive/fork, session host binding.
- `memory.*`: query/write typed memory.
- `skills.*`: list/get/reload.
- `mcp.*`: list/describe/call external connectors.
- `usage.*`: instance ledger queries.
- `keyring.*` / `secret.*`: status and host-mediated use only; never raw private key or bearer disclosure.
- `files.*` / `docs.*`: workspace files/docs/uploads, distinct from content-addressed blobs.
- `voice.*`: `voice.transcribe`, `voice.synthesize`, later duplex session operations.
- `host.*`: selection/clipboard/overlay/hotkey/notification/media-provider operations supplied by the active host projection.
- `workshop.*`: aggregate map/presence projections once the workshop slice lands.

### 4.3 Plugin-contributed vocabulary

Plugins may declare new job verbs/capabilities. Identical declarations dedupe; same id with different shape is a collision and fails install loud. Plugin vocabulary is visible in `jobs.catalog` / `capability.list`, but does not become kernel ABI merely by existing.

### 4.4 Envelope, scope, and identity

Every operation specification must pin:

- `schema`: ABI/schema version (`abi/v1` family; no product prefix in protocol tokens).
- `verb`: controlled dot-name.
- `scope`: explicit workspace/session/host/device/persona where applicable. Projections may infer conveniences, but must pass explicit scope to the daemon.
- `idempotency_key`: required for retryable mutating operations.
- `operation_id` / `turn_id` / `job_id`: returned for long-running work.
- `caller`: authenticated identity plus surface kind, so audit and approval policy can distinguish human UI, CLI, MCP agent, plugin, or remote peer.
- `trace_id`: every invocation emits one trace/receipt id.

### 4.5 Error taxonomy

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

Minimum codes: `unauthorized`, `forbidden`, `not_found`, `invalid_request`, `conflict`, `missing_capability`, `ambiguous_capability`, `provider_unavailable`, `cancelled`, `timeout`, `internal`. HTTP status is a projection of the error code, not the source of truth. SSE error events use the same shape.

### 4.6 Cancellation, streaming, reconnect

- Every long operation has an explicit cancel verb; closing a browser/EventSource must never be the only cancellation mechanism.
- `stream.subscribe` opens with per-topic baselines (`generation`, `seq`, `cursor`), then typed deltas (`append`, `insert`, `remove`, `patch`, `replace`).
- A sequence gap, generation mismatch, overflow, or expired cursor causes an explicit baseline replace, not a silent patch attempt.
- `turn_end` / `job_end` compaction may omit already-streamed payload but must emit a terminal settled event.
- The browser/web-engine law remains `incremental == recompute`: DOM/state after delta application must equal a fresh render of final persisted state.

### 4.7 Transport bindings

Canonical transport for the first implementation is local HTTP + SSE because it matches the existing Python stdlib relay, browser shell, reverse proxies, and tests. The ABI itself remains transport-independent:

- **HTTP binding:** verb routes or an operation endpoint plus SSE binding for `stream.subscribe`; legacy `/v1/*` endpoints become measured compatibility adapters.
- **CLI projection:** `klanker` subcommands call the same dispatcher/contracts.
- **MCP projection:** selected verbs/capabilities exposed as tools, with identical authorization and approval behavior.
- **Tauri/desktop:** consumes the local HTTP ABI for domain work; Rust implements only OS-host capabilities and window/process supervision.
- **Future JSONL stdio binding:** can be added without changing verbs, modeled after eureka's engine child protocol, but should not be built before HTTP conformance is green.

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

### 6.1 Web shell

- New greenfield tree, proposed as `apps/web-shell/` during migration; served behind a flag/path such as `/next/` or `KLANKER_WEB_SHELL=next`. On cutover it becomes the real `apps/web` lineage.
- `web-engine` owns runtime orchestration, directives, fragment swaps, streams, and state synchronization. Svelte is a compile-time authoring tool for custom elements and complex widgets; no SvelteKit router/store becomes a second owner of shell state.
- `lolaplex-ui` supplies `lx-*` / design-token custom elements. Shell chrome uses slots/contribution points rather than hardcoded product screens.
- Prefer multi-page/static entry surfaces where practical, following the multi-entry pattern already noted in [`../ROADMAP.md`](../ROADMAP.md), not one giant SPA router.
- Existing React `apps/web` is frozen for new feature work except critical fixes. It is the compatibility oracle, not the architectural future.

### 6.2 Tauri desktop

- Thin renderer of the same web shell.
- Rust owns only OS truth: serve lifecycle, keyring integration, global shortcuts, tray, frameless overlay windows, monitor/position math, selection capture, autostart, updater, sleep/resume, and webview watchdog.
- No provider registry, chat history database, streaming client, model abstraction, or settings duplication in Rust.
- Desktop registers host capabilities (`host.selection.read`, `host.overlay.*`, `host.hotkey.*`, media/local voice providers where available) with the daemon.

### 6.3 Quick-ask overlay

- Native frameless always-on-top window/hotkey mechanics are host capabilities.
- The visible quick-ask UI is the `ws.dumbo-prompt` overlay contribution, authored as a Svelte-compiled custom element and mounted by the shell/host.
- Submit path is exactly `turn.submit` + `stream.subscribe`; context assembly is explicit input context, not a separate provider stack.
- Selection capture uses host capability invocation and returns structured provenance (`uia`, `clipboard`, `none`, error), preserving Dumbo's placeholder filtering and modifier-release care.

### 6.4 CLI and MCP

These are first-class conformance surfaces. If a verb cannot be driven from CLI or MCP where appropriate, the ABI is incomplete or too UI-specific.

### 6.5 Svelte custom-element discipline

Svelte is the canonical component-authoring tool, but not the shell owner. The de-slop rules for the greenfield shell and Tier-1 plugins are:

- `web-engine` owns shell orchestration and synchronization; Svelte components own only their local widget state.
- Use Svelte 5 runes: `$props()` for inputs, `$state` only for genuinely mutable local UI state, and `$derived` for computed values. Do not use `$effect` as a derivation or prop-synchronization mechanism.
- Use `$effect` only for real browser/DOM side effects, subscriptions, and cleanup, and always return disposers where applicable.
- Compile components to custom elements with explicit serializable props and upward events. No hidden singleton stores, no SvelteKit router, no framework-level global state container inside a plugin.
- Receive ABI/host access through the host bridge or component context; never import a second copy of the daemon client or invent plugin-private endpoints.
- All network/subscription work must be abortable and must disappear with plugin teardown.
- Style through `--lx-*` tokens and scoped component CSS. No hardcoded product palette, no global selectors, no inline theme blobs.
- Render `missing`, `ambiguous`, and `forbidden` capability states explicitly. A component must not disguise absence as empty data.
- Build artifacts are versioned static bundles. The host does not run Node, Vite, or a bundler at runtime.

---

## 7. Dumbo port mapping

| Dumbo piece | Port decision |
|---|---|
| `overlay.rs` frameless window, tray menu popup, positioning, Windows hardening, hotkeys | Adapt into Klanker desktop host overlay/tray/hotkey provider. Keep the hard-earned Windows behavior; do not bury it inside a plugin. |
| `selection.rs` UIA capture, clipboard fallback, `simulate_copy`, modifier-release handling | Port as host capability `host.selection.read` with structured provenance/errors. Windows-specific tests/oracles required. |
| `watchdog.rs` webview dead/blank detection, pulse, sleep/resume, restart-once | Port almost intact as desktop resilience supervisor, expanded to watch daemon health and shell webview truth. |
| `chat.rs` provider streaming/context assembly | Do not port provider plumbing. Replace with daemon `turn.submit` / `stream.subscribe`; keep only context assembly shape at the projection edge. |
| `providers.rs`, provider keys/settings | Do not port. Replaced by core provider configuration + keyring/secrets mediation. |
| `history.rs` SQLite chat store | Do not port. Replaced by workspace session history/control plane. |
| `stt.rs` capture/transcribe/refine/inject flow | Port user flow and hotkey semantics, but route transcription/refinement/injection through explicit daemon capabilities/jobs. No direct provider/key logic in the overlay. |
| `tts.rs` playback/state/hotkeys | Port user flow via `voice.synthesize` / `speech.synthesize` providers (agents-voice/agents-relay first; local desktop provider later). |
| `server.rs` local agent/HUD bridge | Absorb into agents-voice or host event/notification capabilities; avoid a second bridge. |
| Svelte UI (`OverlayAsk`, markdown, settings/tray fragments) | Reuse design/behavior where useful, but compile as custom elements/plugins against the ABI rather than a SvelteKit app shell. |

---

## 8. Leap-frog wave plan

The waves alternate kernel hardening (`A`) and projection/feature proof (`P`). A wave is not complete when code exists; it is complete when its conformance cells and falsifying checks pass. Dependencies are indicative, not permission to serialize all work forever.

| Wave | Type | Deliverable | Acceptance gate |
|---|---|---|---|
| **A0 — ABI oracle** | kernel/spec | This megaplan; `docs/spec/daemon-abi-v1.md`; machine-readable schema skeletons; inventory of current `/v1/*` and `/v1/klanker/*` routes classified as kernel/adapter/core-pack/reject | Every existing wire route has an explicit mapping. No unowned state or hidden ambient scope remains in the spec. |
| **P0 — conformance harness** | verification | `tests/abi/` JSONL fixtures, schema validators, fake/reference providers, matrix runner, receipts format | Harness can run the same operation transcript against in-process dispatcher and HTTP server. Failure cells are explicit, not skipped silently. |
| **A1 — operation kernel** | kernel | dispatcher, verb registry, request/response envelopes, auth/scope context, idempotency, cancellation registry, structured errors, audit/trace ids | Contract tests for system/turn/jobs/state/blob/approval envelopes. Legacy relay tests remain green. |
| **P1 — turn/chat parity** | projection | normalize `/v1/turn`, `/v1/stream`, chat stop/inject as adapters over `turn.submit`, `turn.steer`, `turn.cancel`, `stream.subscribe` | CLI + HTTP + existing React compatibility pass same turn/cancel/reconnect fixtures. Stream gap causes baseline replace. |
| **A2 — capability graph + state substrate** | kernel | registry/resolver, overrides, collision handling, audit, `plugins`/`ui`/`blobs` workspace domains, `ui-state/v2`, plugin state/blob verbs | Resolver unit/property tests cover missing/ambiguous/forbidden/rank/override/collision. Atomic state crash tests and blob roundtrip/range tests pass. |
| **P2 — empty web shell proof** | projection | greenfield shell skeleton behind flag; slots, ribbon, tabs, overlays, state restore; Tier-0 theme and one Tier-1 compiled custom-element plugin; reversible teardown | Playwright proves install/enable/disable/uninstall reverses DOM/CSS/listeners; `incremental == recompute` law passes for tabs/stream shell state. |
| **A3 — host capability plane** | kernel | host provider interface for selection/clipboard/overlay/hotkey/media/notification/secrets release; approval mediation; desktop provider registration | Host capabilities are visible/resolvable or honestly missing per platform. Plugin cannot invoke without grant; secrets never appear in plugin state/logs. |
| **P3 — desktop + Dumbo overlay/resilience** | projection | Tauri loads same shell behind flag; watchdog port; quick-ask native host mechanics + `ws.dumbo-prompt`; UIA/clipboard selection capture | Windows oracle: hotkey → prewarmed overlay → capture context → streamed turn → hide/reopen state. Induced webview death/blankness is detected and recovered once; no duplicate desktop business logic. |
| **A4 — voice/control-plane verb packs** | kernel | explicit schemas/catalog entries for voice, memory, skills, MCP, usage, sessions, keyring/secrets, files/docs; provider bindings to agents-voice/agents-relay/store/memory/harness | Catalog/resolution tests pass with fake providers in CI and real local smoke where configured. `voice.duplex` remains missing unless a real transport exists. |
| **P4 — voice + control-plane surfaces** | projection | push-to-talk/STT/TTS user flows, injection path, voice status/chooser, core memory/skills/MCP/usage/sessions/secrets/files screens as core-owned built-in surfaces | Voice matrix reports pass/missing honestly per web/desktop. No provider keys in plugin/browser state. Control-plane screens operate through ABI only. |
| **A5 — workshop/event semantics** | kernel | workshop aggregate/projection verbs or capability pack, presence/liveness events, trigger bus integration, board connector auth semantics | Workshop data needed by S1/S2 is available without per-workspace unbounded fan-out or silent stale presence. Board token/keyring mediation proven. |
| **P5 — workshop + board projection** | projection | workshop home surface in new shell; object-action grammar; SSE liveness; early issue-board connector per Rev 4 §12.5 | Workshop S1/S2 acceptance passes in web shell; board plugin uses keyring-released bearer and never stores it in plugin state/webview script. |
| **A6 — conformance/performance hardening** | kernel/verification | full provider × verb and surface × verb matrix, stability runs, latency/receipts, update/backup/approvals decisions from Rev 4 §15.2 | Every cell is pass or declared missing/forbidden with evidence. Budgets measured for shell load, stream overhead, overlay hotkey visibility, watchdog recovery. |
| **P6 — cutover / feature-complete** | projection/migration | new shell becomes default; Tauri defaults to it; React tree archived/removed; compatibility adapters either retired or explicitly versioned | Critical parity matrix green. No new React screens remain. Rollback path is a flag/config change, not a code resurrection. |

---

## 9. Feature-complete matrix

“Feature complete” is a matrix, not a vibe.

**Surfaces/projections:** CLI, HTTP ABI, MCP/agent bridge, web shell, Tauri desktop, quick-ask overlay.

**Kernel verbs:** system, turn, stream, jobs, capability, state, blob, plugin, approval, trigger.

**Provider packs:** session, memory, skills, MCP, usage, keyring/secrets, files/docs, voice, host OS, workshop/board.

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
6. **Negative tests:** missing capability, ambiguous capability, forbidden permission, collision install, unapproved secret/media access, cancellation, stream gap/reconnect, plugin teardown, blob corruption, atomic-write crash.
7. **Differential law:** incremental DOM/state equals fresh recompute for stream/tab/plugin state sequences.
8. **Receipts:** measured latency/stability artifacts, pinned commit/hash/platform, in the spirit of Klanker's evidence discipline.

---

## 11. Migration bridge and cutover rules

1. Existing `/v1/*` endpoints remain operational through adapters while the ABI is introduced. Adapter behavior must be conformance-tested, not assumed.
2. The React app is the comparison oracle. It is not extended with new feature slices once the greenfield shell starts.
3. The web shell starts behind a flag/path. Tauri can opt into it per build/config before cutover.
4. Cutover requires critical parity, not total cosmetic parity: sessions/chat/stream/cancel, workspace switching, onboarding/provider configuration, approvals, keyring/secrets status, plugin install/enable/disable, quick-ask, voice paths that are declared available, workshop home, and update/serve lifecycle.
5. After cutover, legacy React code is archived or deleted in a separate maintainer-approved step. The migration bridge is explicitly temporary.

---

## 12. Cross-repo dependencies

- `agents-workspace`: first-class `plugins`, `ui`, `blobs` domains.
- `agents-relay`: strict I/O boundary preserved; only stream/cancel/compatibility changes that are proven necessary.
- `agents-harness`: job catalog/schema/cancellation/approval integration; no Klanker imports.
- `agents-voice` + relay voice: canonical STT/TTS providers before considering local desktop weights.
- `agents-memory`, `agents-traces`, `agents-store`, `agents-keys`: core control-plane providers.
- `web-engine`: typed deltas/host bridge additions only when shell proof requires them.
- `lolaplex-ui`: Svelte-compiled custom elements and token host integration.

---

## 13. Explicit trade-offs

1. **In-process kernel before daemon split:** faster and safer contract proof, weaker process isolation initially.
2. **HTTP+SSE before JSONL/WebSocket/duplex transport:** matches current stdlib architecture, but real duplex voice remains unavailable until a suitable transport is designed.
3. **Canonical verbs over pure REST elegance:** better conformance and dynamic plugin vocabulary, less idiomatic resource-oriented REST.
4. **Chat mechanics core, chat surface plugin-like:** `turn.submit` / stream / cancel must exist before plugins; the visible chat tab can still be mounted through shell/plugin mechanics.
5. **No direct Dumbo voice/provider port:** avoids duplicate secret/provider stacks, at the cost of reimplementing some user-flow polish around agents-voice/relay contracts.
6. **Svelte custom elements without SvelteKit ownership:** preserves web-engine shell purity and plugin isolation, but gives up SvelteKit routing/data conveniences.
7. **Temporary dual UI trees:** necessary migration bridge, but strictly time-boxed by freeze/cutover rules.

---

## 14. Open decisions not closed here

- Exact final package/process name and timing for extracting a standalone `klankerd` binary.
- Final HTTP route layout for canonical verb operations versus compatibility aliases.
- Real duplex audio/video transport.
- Which Rev 4 §15.2 control-plane proposals are accepted: personas/grants, scheduler surface, traces browser, provider configuration, plugin manager screen, updates, backup/export, approvals inbox.
- Whether `apps/web-shell/` is eventually renamed in place or replaces `apps/web/` through a branch/move at cutover.

---

## 15. First concrete board decomposition

These are not implemented by this document. They are the first cards/slices to cut when the megaplan is accepted.

1. **ABI oracle:** write `docs/spec/daemon-abi-v1.md`, schemas, and legacy route inventory.
2. **Conformance harness:** `tests/abi/` fixture runner and matrix reporter.
3. **Operation kernel:** dispatcher/envelope/cancellation/error/audit implementation inside `klanker serve`.
4. **Turn adapter:** map `/v1/turn`, `/v1/stream`, chat stop/inject onto the kernel.
5. **Capability registry:** implement Rev 4 §10 with collision/fail-closed tests.
6. **Workspace domains:** add `plugins`, `ui`, `blobs` to agents-workspace.
7. **Empty shell proof:** greenfield `apps/web-shell/` skeleton behind flag.
8. **Desktop host capabilities:** selection/overlay/hotkey/watchdog provider boundary.
9. **Dumbo quick-ask slice:** `ws.dumbo-prompt` against ABI only.
10. **Voice slice:** push-to-talk batch first; duplex remains explicitly missing until transport design.

---

## 16. Risks

- **Re-creating the React monolith inside Svelte/custom elements.** Guardrail: web-engine owns shell orchestration and all domain access goes through ABI verbs.
- **Maintaining two UI trees too long.** Guardrail: feature freeze plus explicit cutover matrix.
- **ABI sprawl.** Guardrail: small kernel + versioned domain packs + plugin vocabulary confined to jobs/capabilities.
- **Plugin/host capability leakage.** Guardrail: default-deny mediation, no raw secrets/devices, iframe isolation for untrusted JS, and conformance negative tests.
- **Fake duplex.** SSE cannot be stretched into honest duplex audio. If duplex matters early, design a real transport as its own hardening wave.
