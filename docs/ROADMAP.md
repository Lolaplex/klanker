# klanker roadmap (maintainer direction, keep current)

## Direction (fixed)

- **One UI**: `apps/web/` is the single frontend source of truth. Desktop =
  thin Tauri 2 shell (`apps/desktop/src-tauri/`) that renders the web bundle
  and adds OS glue only: tray, hotkey, keyring, serve lifecycle,
  provisioning, updater. NO standalone desktop logic.
- The old full desktop app (window-model, ~4k LOC Rust,
  `feat/desktop-window-model`) was discarded Nov 2025 — branch deleted. Do
  not resurrect it or port its instance-manager model.
- klanker = adaptive shell: prompt + CLI + serve + desktop glue over suite
  CLIs (`runner.loop`, `agents_relay`, `agents_terminal`, `agents_memory`,
  `agents_traces`). Never import harness internals.
- Board = board.lolaplex.org project `klanker` (single source for all
  klanker-repo cards incl. web/desktop/CLI).

## Card-verification rule (every agent)

Board status ≠ code truth. Agent waves commit continuously. **Before
starting any card: check `dev` first.** If the code already exists, mark the
card done with an evidence comment — do NOT rebuild. If partially built,
implement only the missing slice. A card marked done must name commit/file
evidence.

## Wave map (Dec 2026 refresh)

**This file holds direction, not per-card state.** Board state changes faster
than any doc — per-card status lives ONLY on the board. What follows is the
current architecture and sequencing direction, not a claim that every named
card is open.

### Landed foundation

The cryptographic and interactive substrate is now real on `dev`:

- `agents-wire`: canonical op-log wire format, canonical JSON/HLC, Ed25519
  frame/A2A signing, signed workspace grants, ACL trust rules, signer
  revocation, snapshots, and E2E frame sealing primitives.
- `agents-attest` pairing (#378): paired host devices mint/verify signed
  identity-graph `operates` statements. `agents-attest` remains claims-only —
  zero authorization logic.
- Inter-Persona A2A end-to-end (#348–#350): autonomous dispatcher, workspace
  HTTP API, CLI, harness `persona.send`, Agent Threads UI, workspace/thread
  Kill-Switch, signed store envelopes, fenced claims, retries, and dead-letter
  handling.
- Adaptive `LoopGovernor` (#382) in `agents-harness`: productive rounds
  auto-extend by quanta, repeated/no-progress rounds are nudged then stopped,
  consecutive errors trip the circuit breaker, and checkpoint sideband events
  expose continuation state.
- Desktop right-edge `PluginRibbon` restoration plus Model Switcher polish:
  docked desktop rail, mobile `More` sheet, readable raw model ids, centered
  picker rows, and long-name wrapping.
- User-plane split and unified notifications: personal memory/rules/skills
  live under `<host>/users/<uid>/`, workspace and user planes replicate under
  separate ACLs, and portable notification preferences ride the user plane.

### Wave 0 — Foundation & slimming

Finish the core before expanding surfaces:

- #379 `[W0-ATT2]` — verify `agents-attest` statements in sync/board flows;
  use attestations as portable identity-graph evidence while wire grants stay
  in `agents-wire`/relay.
- #380–#381 — slim klanker by extracting reusable infrastructure into the
  owning suite packages:
  - `agents-workspace`: actor/user-plane/path-safety root logic.
  - `agents-store`: canonical store domains plus file→datom projectors.
  - `agents-sync`: op-log auth/E2E/blob transport and generic sync runtimes.
  - `agents-relay`: remote dispatch, leases, notification delivery, hub RPC.
  - klanker keeps only product shell, CLI, prompt, onboarding, routines,
    plugin host, thin management glue, `apps/web`, and `apps/desktop`.
  Extract in vertical slices with temporary re-export shims; no big-bang
  rewrite and no product-feature freeze.
- #383 `[LG-2]` — Continuous Endless-Chat and mid-turn hierarchical
  compaction. Continuum is a memory/conversation architecture, not a bigger
  prompt string.
- #384 `[LG-3]` — Interactive Checkpoint Card and explicit Unbounded toggle.
  The operator must see round quantum, progress/stall state, checkpoint
  status, and the exact continuation control.

### OS-evolution order — `H0 → C → B → A`

#### Lane C — Design & generative surfaces

First surface-expansion lane after Wave 0:

- Extend `agents-design` additively. Preserve Cypoe's existing core intact:
  IR/token model, fail-closed checker, acceptance hook, canonical hashes, MCP,
  and current emitter.
- Add the zero-dependency Web Standards `shadow-wc` emitter and optional
  concise DSL as new lanes into the same verified IR. No destructive rewrite.
- Build generative work surfaces on public web standards inside `apps/web`:
  composable plugin panes, one-prompt micro-apps, spatial canvas, parallel
  agent jets, pin-on-anything comments, frozen share snapshots, and visual
  workflow graphs.
- Keep the Spatial Canvas in klanker/plugin surfaces, not inside
  `agents-design`; the design package remains the compiler/verifier.

#### Lane B — Continuum chat & onboarding

After the generative surface contract is stable:

- Continuous endless persona threads as the default conversational shape.
- Temporary side-threads / scoped missions for isolated work; closing one
  folds a compact, inspectable summary back into the persona continuum.
- Hierarchical memory compaction with lossless zoom back to `agents-traces`.
- Multi-source memory-ingest onboarding wizard: detect local AI exports and
  tool histories, present explicit include/exclude choices, seed memory on
  day one.
- Cross-persona awareness remains symmetrical and opt-in; no hard-coded boss
  persona.

#### Lane A — Embodied / Computer Use & compute

Last because it depends on the memory, surface, approval, and operations
substrate:

- `agents-ears` — local audio input: microphone/loopback capture, VAD,
  streaming STT, wake/dictation input. Audio input only.
- `agents-eyes` — read-only visual perception: cross-OS screen capture, OCR,
  accessibility trees, per-app privacy masks. No clicks, ever.
- `agents-hands` — mutating OS control: Guide/Dry-run/Background/Drive modes,
  deterministic command grammar, hard kill, human-input precedence, approval
  gates. Separate from `agents-browser`, which remains the zero-Node CDP web
  automation feeler.
- `agents-compute` — external compute broker for Eureka Engine, Ollama,
  LM Studio, MLX, local perception/STT, and cloud tiers. Klanker never grows
  CUDA/Vulkan/Metal kernel implementation inside the shell.

### Ecosystem boundaries

- `dumbo` remains a standalone overlay app. Klanker Desktop may implement
  comparable ambient-pill/hotkey/dictation UX through `agents-ears` and
  `agents-voice`, but Dumbo is not retired or absorbed by this roadmap.
- `lolaplex-engine` and `lolaplex-ui` stay private and decoupled from public
  klanker. Public klanker uses standard Web APIs/React/Shadow DOM and must
  not gain a runtime dependency on Felix's private web stack.
- Internal lab repos are renamed in direction to `lolaplex-sandbox`,
  `lolaplex-bench`, and `lolaplex-engine`; `agents-*` names are reserved for
  portable runtime primitives, protocols, feelers, and agent-facing
  infrastructure.

## Working rules

- `dev` only. NEVER push to `main` (release = maintainer merge).
- One commit per card, English, `CHANGELOG.md` [Unreleased] entry.
- After each card: `POST /projects/klanker/issues/<n>` `verb=move`
  `status=done` — or a comment if partial/blocked.
