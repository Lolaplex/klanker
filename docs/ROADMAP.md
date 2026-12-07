# klanker roadmap (maintainer direction, keep current)

## Direction (fixed)

- **One UI**: `apps/web/` is the single frontend source of truth. Desktop =
  thin Tauri 2 shell (`apps/desktop/src-tauri/`, ~1.5k LOC) that renders the web
  bundle and adds OS glue only: tray, hotkey, keyring, serve
  lifecycle, provisioning, updater. NO standalone desktop logic.
- The old full desktop app (window-model, ~4k LOC Rust,
  `feat/desktop-window-model`) was discarded Nov 2025 — branch
  deleted. Do not resurrect it or port its instance-manager model.
- klanker = adaptive shell: prompt + CLI + serve + desktop glue over
  suite CLIs (`runner.loop`, `agents_relay`, `agents_terminal`,
  `agents_memory`, `agents_traces`). Never import harness internals.
- Board = board.lolaplex.org project `klanker` (single source for all
  klanker-repo cards incl. web/desktop/CLI).

## Card-verification rule (every agent)

Board status ≠ code truth. Agent waves commit continuously.
**Before starting any card: check `dev` first.** If the code already
exists, mark the card done with an evidence comment — do NOT rebuild.
If partially built, implement only the missing slice. A card marked
done must name commit/file evidence.

## Wave map (Dec 2025 refresh)

**This file holds direction, not state.** Board state changes faster
than any doc — per-card status lives ONLY on the board. The previous
edition of this section listed cards as "open" that had landed weeks
earlier (#37, #53, #59, #61, #92, #93, #94, the IDE-grade approval UX
as #164) — a stale doc is worse than no list. What follows is direction.

Landed since Nov 2025: workspace-first IA + host picker + session-host
binding (W-series), multihost pairing/QR/ACP options (W13), sync
reliability (W15 partial — rest in backlog), shell/navigation overhaul
(U17), theme system (U16), live-UI bugfixes (U15), IDE-grade approval
review card (#164), bundled-runtime + auto-updater + sidebar UX
(W21/W22), UX cleanup + unified model/effort picker (W23).

Active direction:

- **Wave 24 — slimming**: docker image diet (measured: own code is
  under 2% of the image; the rest is devin binary, perl-via-git,
  docker-ce-cli, pip-in-runtime, and the FastMCP dep tree) plus making
  the `mcp` SDK an optional extra across the feelers behind a stdlib
  shim. Cards on board under label `wave-24`, epic in this project.
- **Onboarding cluster** (#88 in progress, #195–#210 backlog): first
  contact, provider choices, keyring/secrets, capability model.
- **Sessions-first sidebar + workspace spec refinements** (#140, #143,
  #145, #173, #174 backlog).
- **Umbrella/packaging** (#24 monorepo question, #84 PyPI/self-host
  templates) — maintainer-gated decisions.

Descoped inspiration (do NOT build without a maintainer decision):
runtime rewrite away from Python (measured non-bottleneck; control-
plane/worker split already exists), Eureka-style local fast-tier
routing (tracked in the #196/#202 provider cluster). Alpine base
image graduated from this list 2026-12-07: musl wheels resolved for
the full suite, ~47% smaller measured (121 vs 227 MB), shipped as
`Dockerfile.alpine` — opt-in via `KLANKER_BASE_DOCKERFILE`, the
Debian `Dockerfile` remains the public default.

Deferred PWA surface (noted from the eureka-engine client read,
PR #201 landed `id` + shortcuts + launch-param consumption; rest is
maintainer-gated): `protocol_handlers` would let the installed PWA own
`web+klanker://` links without the Tauri shell; `share_target` is the
cheap path to "share text/file → new turn"; OPFS is the right home for
artifact/blob caching when it lands (Range-capable — Cache API can't
serve partials, which is also why sw.js now caches `status === 200`
only); and eureka's multi-page pattern (one HTML entry per surface,
no router) maps naturally onto `w-*` directive pages in the
web-engine convergence — revisit when the shell port starts
(`docs/plans/klanker-plugin-architecture.md`).

## Working rules

- `dev` only. NEVER push to `main` (release = maintainer merge).
- One commit per card, English, `CHANGELOG.md` [Unreleased] entry.
- After each card: `POST /projects/klanker/issues/<n>` `verb=move`
  `status=done` — or a comment if partial/blocked.
