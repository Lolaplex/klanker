# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- Remote scrub ops are now capability-gated at the ws hub (klanker#325): pre-fix the hub ingest gate for `op='scrub'` was membership-only, so any admitted ws member that could craft frames could trigger physical redaction of arbitrary entities on every peer. Hub member workers now ingest scrub envelopes only when the authenticated sender device reads role `host` in the hub's device registry (owner fleet); the check resolves live at ingest time and fails closed on unknown/unpaired/unreadable roles. Refusals are loud (warning log + auditable `scrub_capability` refusal row via the new agents-store `allow_scrub` ingest hook), purge nothing, and never blackhole a later authorized redelivery. Owner-fleet scrubs — including legitimately minted pre-fix ones — pass unchanged.

### Fixed
- Artifact deletion now propagates (klanker#293): the artifact lane mirrors the ufile deleted-flag pattern — live projections carry `artifact:host`/`artifact:deleted` facets, and an artifact vanished from the producing host's `index.json` is tombstoned (live facets retracted at the tombstone ord, `artifact:deleted=true` asserted), converging on every peer so the artifact is no longer listed or resolvable there. Ownership is pinned so replica-only peers never mass-tombstone; re-creating the artifact resurrects it in one tx. Tombstones cover the metadata surface only — already-fetched payload bytes remain in peer blob caches until cache GC evicts them; there is deliberately no remote byte-erasure channel.
- The `<ws>/blobs` object cache is now size-budgeted (klanker#292): `sweep_blob_cache` evicts oldest-mtime-first until the cache fits `KLANKER_BLOB_CACHE_BYTES` (default 1 GiB); cache hits refresh mtimes so ordering tracks real use, objects still referenced by the live artifact index are kept, the single newest object is never evicted, and every eviction is loud. Placement sweeps after every verified write; evicted blobs re-fetch digest-verified on demand.

### Added
- Web plugin host (docs/plans/klanker-plugin-architecture.md Rev 4, shell half): `plugin/v1` manifests drive real mount points — an Obsidian-style ribbon on the far right (drag-reorderable, auto-icons for tab/overlay contributions unless `sidebarDefault: false`), a VSCode-style center tab strip, and floating overlay windows. `PluginScope` owns every mount's disposer stack (stylesheet/element/iframe/listener/RPC teardown is atomic); tier dispatch follows abi/v1 §3.4 (L2 → `allow-scripts`-only iframe, never `allow-same-origin`). The `AppBridge` hands each surface `state.*` (local-ui pile) / `synced.*` (synced-store scope) / `stream.subscribe` / `jobs.call` / `capability.invoke` over the new `/v1/abi/call` + `/v1/abi/stream` web client — no operator credentials ever reach a plugin. `builtin.probe` (shadow-wc tab in `public/builtin/`) is the end-to-end instrument exercising all three bridge lanes.
- `klanker plugin` CLI tooling: `validate` (manifest + contribution/tier contract + entry presence), `list`, `install`, `enable`, `disable`, `uninstall`, `reload` — in-process over the same `PluginManager` the abi dispatcher owns.
- `builtin.workshop`: the workshop map is now a plugin — an L0 first-party manifest contributing a `workshop` tab that mounts through the host like any plugin tab (ribbon auto-icon, strip close/activation, PluginScope lifetime). Its surface is the first **native mount**: `registerNativeTab(pluginId, tabId)` binds a shell React factory that `PluginTabSurface` resolves before `mountSurface`, and the keyed prop bundle (`pluginNativeProps`) is the `host.*` bridge for first-party plugins — the workshop keeps all twelve verbs (Open/New chat/Inbox/Share/Settings/Archive/New+Join workspace/plate drag-assign/close) unchanged. The `mainView === "workshop"` special case is gone: `mainView` itself is deleted, Chat is the implicit base tab, and workshop open/toggle/deep-link all route through the plugin tab keys.
- Eleven challenge entries under `challenges/plugin-*` seed the plugin wave: the host itself plus workshop migration, issue-board connector, calendar view, terminal, voxry/remote-desktop, browser, notes, design-studio, DWA, and world-map ports — the eureka-engine design/work-window set as composable plugins.
- Channel sort mode for the sidebar: sessions group by origin channel (alphabetical, unknown last), newest first inside each group — grouped and All Chats views; picked up from klanker#225.
- USER.md identity backfill: `klanker serve` folds stored questionnaire answers (`- Name:`, `- DID:`, `- Channels:`) into blank `## Who` rows on boot, so installs that onboarded before the fold existed stop rendering `USER`. Filled rows are never overwritten.
- Channel-aware synced sessions: the `msg:*` projection now also writes a `session:channel` datom from trace metadata (back-filled on rescan even for already-projected messages), and the session list/detail API surfaces `channel` on synced rows.
- Cross-host portable notification preferences (klanker#242): notification category/event toggles and quiet hours now replicate through synced workspaces and merge by newest `updated_at`, while host-local channel master switches, chat targets, bot tokens, webhook URLs, VAPID material and vault secrets remain strictly device-local.
- Mobile PWA next-level pack (klanker#239/#240/#241): installed Klanker PWAs now own OS share sheets and `web+klanker://` links, folding shared title/text/URL or prompt payloads into the composer without overwriting typed drafts. Offline launches keep a clearly badged metadata-only navigation shell with honest device-offline, host-starting, host-unreachable and retry states; Android/browser Back closes the topmost mobile sheet, dialog or drawer first; and deliberate pull-to-refresh with reduced-motion-aware haptics refreshes the sidebar, notifications and team inbox without ever hooking the chat transcript.
- Workshop map (`docs/plans/klanker-workshop.md`, slice 1): a home surface for the whole fleet — the center pane swaps chat for a room where every workspace is a placed plate (persona face, label, live/unread/sync state) and every machine is a dock ("This machine" plus one per paired hub, offline-dimmed). CUA object-action: click a plate for its verb menu (Open, New chat, Inbox, Share, Settings, Archive); dragging a plate across a dock boundary *is* the `default_host` assign verb. Plate positions persist per instance in localStorage, unplaced workspaces land on an explicit arrival mat, and a one-shot coachmark teaches the drag rule. Entry: header map button, `⌘M`, palette, and `?view=workshop` deep link.
- PWA deep links and manifest hardening: the manifest now pins an explicit `id` so app identity survives `start_url` query changes, and ships real `shortcuts` (`Quick Ask` → `?view=quick-ask`, `Inbox` → `?view=inbox`). The app consumes launch params `?workspace`/`?ws`, `?persona`, `?session`, `?view=inbox` once the workspace list loads — notification taps that cold-open a window at a `?workspace=…&session=…` URL now land on that session instead of silently falling back to the last stored selection.
- Alpine (musl) runtime variant `Dockerfile.alpine`: same contract as the Debian `Dockerfile` at ~47% smaller image size (121 vs 227 MB measured on sigmanas). `entrypoint.sh` now falls back across busybox gaps (`awk` for `getent`, `addgroup` for `usermod`/`groupadd`, `su-exec` for util-linux `setpriv`), and both Dockerfiles bake `.pyc` for the serve-path import closure at build time (~4.5 MB for ~5 s off cold boot). Deploys opt into the alpine base via `KLANKER_BASE_DOCKERFILE=Dockerfile.alpine` in `self-deploy.sh`.
- The alpine variant carries no docker CLI layer: the client binary is host-mounted read-only like devin/buildx (~43 MB saved, ~81 MB image). `self-deploy.sh` resolves the suite ls-remote probes in parallel and short-circuits to a no-op when the checkout, suite resolutions, and image inputs match the last successful deploy (stamp under `$AGENTS_HOST_DIR/run`).
- Wave 30 desktop boot and serve polish (klanker#178/#179/#180/#116/#194/#176): `klanker serve` lazy-imports the heavy module graph, binds `/health` immediately, finishes sync/ticker/persona setup on a background init thread, and reports an explicit warming state through desktop and web status surfaces; desktop Quit now leaves the resident serve warm while tray and Settings expose an explicit Stop serve action; foreign same-host serves can be adopted by token or replaced through a two-click confirmation; the active persona face can be pushed into the desktop tray icon; and opt-in startup tracing plus `scripts/bench-startup.py` measure process, health, readiness, and bundle-size baselines.
- Wave 30 web performance and mobile quality batch (klanker#181/#194/#234): the web entry bundle now lazy-loads markdown, math/KaTeX, and the workbench rail; touch and pen menus adapt into Base UI bottom sheets with 44px rows, in-place model-effort drilling, scroll-safe long-press cancellation, and coarse-pointer sidebar/workbench overflow controls; the active Klanker persona face becomes a live favicon with activity-state badging and a tray-ready rasterization helper.
- Chat transcript copy/export integration (klanker#135): the web shell tries relay-native session export first, falls back to client-side Markdown/JSON reconstruction on older relays, supports clipboard copies with legacy browser fallback, and exposes download/copy actions in the command palette, session overflow menus, and a mobile-accessible header menu.
- Persona consultation and handoff surfaces (klanker#67): `klanker persona ask`, positional `klanker persona handoff <to> <title> --wake`, and `persona list --json` now expose isolated ask sessions, synchronous wake execution, task status/reply persistence, and machine-readable peer policy metadata; the web composer autocompletes addressable `@persona` mentions and turn timelines render compact inline `persona.ask`/`persona.handoff` cards.
- Turn-stream approval activity (klanker#191): the web activity machine consumes `approval_wait`/`approval_resolved` frames instantly, keeps stream-open approvals independent of the 3-second approval poll, refreshes the approval card from the turn stream, and flashes done when a watched turn settles without an attach stream.
- Legacy provider migration (klanker#233): `klanker serve` now rewrites `openrouter.local` references to `openrouter` across workspace configs, personas, relay sessions, and favorites, deduplicating favorite collisions while respecting an explicit `<host>/providers/openrouter.local.json` manifest.

### Changed
- Sidebar IA reverted to the workspace-centric layout (reverts klanker#174): the workspace list is the primary section again — workspaces with their Klankers and sessions, last-chatted sort, drag reorder, All Chats view, and the footer workspace switcher. The sessions-first layout (implicit-workspace threads on top, no `default` row) is dropped; the literal `default` workspace name shows in header and workbench rail again.
- Fresh-install environment documentation (klanker#232): `.env.example`, `compose.example.yaml`, README, and the runbook now separate zero-env local startup, Docker/VPS settings, optional integrations, and legacy CLI overrides; the bundled web UI and relay token behavior are documented against the actual serve contract.

### Fixed
- Offline banner Retry now restarts the managed serve: when the unreachable instance rides the desktop-managed serve (the local instance, or a remote mounted through it via relay/channel), the button invokes the same `serve_restart` path as the tray's Restart serve instead of a bare re-probe that could never succeed — the serve respawns, the status poll flips back to running, and the banner clears itself. While the restart runs the button disables with a spinner ("Restarting…"); a directly-addressed remote keeps the plain re-probe ("Retry now").
- Sidebar gear (mobile nav) opened the settings dialog with no tab selected — an empty panel: `openSettings` was passed bare as a click prop, so the MouseEvent landed in `settingsInitialTab`. The prop is wrapped like the header's and `openSettings` now degrades non-string arguments to the default tab.
- Composer control strip stays one row at every width: it carries attach, the icon-only agent-mode control, and the model picker on the left, then mic and send pinned right — no second row at phone width. The strip is a CSS size container, so collapse is driven by the strip's own width, identical on phone and on a cramped desktop column: below ~480px of strip room the model pill drops its bot icon and agent prefix, keeping the model name (ellipsing) and reasoning-effort tag. Agent mode is its own icon-only control carrying a keyword-matched lucide icon per mode (plan/accept-edits/ask/smart/bypass distinct, neutral fallback for unknown ids); its dropdown rows pair icon + mode name with a one-line description (auto-accept file edits, auto-approve all tool calls, …) and the check on the right edge, and it stays hidden entirely for providers without modes. Every control in the strip is a uniform 40px target (attach/mic/send circles included) on a consistent 6px gap, icon glyphs normalize to 16px for icon-only buttons and 14px inside labeled pills, and the picker stays content-sized (55vw cap on phone, 220px cap on desktop) — it can shrink below its label at every width, so a cramped composer row truncates the pill label instead of pushing mic/send out of view. ACP thinking/speed and per-model reasoning live in the model picker's drill-in: right-click or long-press any capable row opens the drill sections (thinking before speed) — ACP rows list the agent's advertised `thought_levels`/`speeds` (e.g. medium/high/max, standard/ultrafast), LLM rows carry Off/Low/Medium/High, effort families their exact wire variants — and on touch the drill replaces the sheet content in place with titled sections. Hovering the composer pill on desktop raises the same drill options as a viewport-fixed preview card without opening the list (350ms dwell, 220ms leave grace), so thinking/speed are reachable listless. Any non-standard execution speed renders a permanent compact badge on the pill (UF for ultrafast) — it costs more, so it never hides in a menu.
- Execution options (agent mode, thought level, speed, reasoning) ride the server model pick: per-user session picks persist against the execution host via `/v1/model`, drill selections on the active row patch the running pick in place, and everything else activates with merged options — there is no parallel local state; retired per-model/agent localStorage memory is a read-only migration seed for older relays. The pill effort tag never contradicts the wire: suffixed variants tag their own effort and non-suffixed ACP picks tag the effective session thought level (explicit option → agent-probed current → first advertised — the exact turn-payload fallback chain). Workspace-default/(default)/recent provenance copy is gone everywhere in model selection; the unset pick simply reads Auto.
- Touch message action buttons (copy/regenerate/fork/read-aloud) shrank from `h-11 w-11` (44px) to `h-8 w-8` (32px) so they fit the compact 10px meta row instead of towering over it.
- ACP agent sign-in no longer auto-launches the browser flow when the agent has an API-key path: the panel opens with the PAT field plus an explicit "Sign in with browser" button, so headless hosts don't flash "can't open browser" before the user can paste the key they intended. The onboarding setup rail collapses below `sm` so the first-run dialog fits phone-width screens.
- Settings/desktop-shell UX batch: the duplicate "App version" block inside Settings → Desktop & advanced is gone (the Host-tab Updates card is the single surface), the card now always shows `current x.y.z` via a new local `app_version` bridge call instead of waiting on the first network check, and saving settings keeps the dialog open with a saved note instead of closing it.
- Header and rail squeeze on narrow windows: the desktop breadcrumb nav moved to the left edge and the header controls are pinned `shrink-0`, so the nav truncates tail-first instead of being squeezed to zero or overlapped; the sidebar and workbench rail cap at `min(420px,30vw)` / `min(640px,46vw)` so an enlarged rail can no longer push the chat column to zero width or clip its own close button off the window edge (800px minimum window).
- Workbench rail collapse motion: the rail now glides in/out on the same 0.34s width transition as the left sidebar (staying mounted through the close animation), replacing the instant pop mount/unmount.
- Host labels resolve across every host id scheme (klanker#229 follow-up): origin/provenance surfaces (archived-workspace rows, device panel header) now render the machine's real `host_label` ("sigmanas", "SCHINDI-GAMING") instead of a shortened id stub. The new `originHostLabel` resolver checks the caller's own host, then the ws hosts map matching on `device_id` OR `host_id`, and `friendlyHostName` shortens bare `did:key` ids to `did·<6>` rather than truncating them. Live `session:host` datoms bound under the stale legacy `host_<hex>` scheme were re-bound to the canonical `did:key` host id on both hub and spoke — corrupt stored state rewritten per the member-ids frag, not papered over in the view.
- Header nav collision on narrow windows: the centered breadcrumb now sits between two `flex-1` zones — a shrinkable left spacer and a min-content-floored controls zone — so the nav truncates instead of overlapping the controls.
- Desktop updater channel split: the base config tracks the rolling `canary` prerelease (`releases/download/canary/latest.json`), and `tauri.release.conf.json` pins stable builds to `releases/latest/download/latest.json` — dev/local installs no longer 404 against a `latest` release that does not exist yet.
- Service worker cache poisoning: the runtime cache rule admitted any `res.ok` response, which spans 200-299 — a 206 partial could be cached and replayed as a complete file. Only full same-origin responses (`status === 200`, `type === "basic"`) are cacheable now, install is tolerant per item so one missing file can't fail the whole install, and the hashed bundle named by `index.html` is precached at install so install→offline is one pass.
- Notifications settings push enablement (klanker#220): every permission, service-worker, push-manager, and relay step is timeout-bounded, Tauri desktop returns an explicit native-notification reason, and failures surface in settings instead of leaving the button stuck on `"..."`.
- Windows upgrade blocked mid-copy by `Can't write: …\DLLs\*.pyd`: the bundled-runtime `python.exe` serve child survives `Klanker.exe` exiting and keeps its DLLs mapped, while the stock NSIS template only registers the main binary with the Restart Manager. `installer-hooks.nsh` now kills the main exe first (same `CheckIfAppIsRunning` UX — the app respawns dead serve children, so order matters), then sweeps bundled-runtime pythons via a `Win32_Process` CIM query on the `resources\runtime\python\python.exe` path suffix + `Stop-Process -Id`. The CIM path is required because the 32-bit installer spawns 32-bit PowerShell, where `Get-Process .Path` silently fails on the 64-bit child; Restart Manager's graceful path also stalls ~30s on console children and still reports failure.
- Update/compatibility banner UX batch: the amber "unknown version" relay-compat hint no longer flashes for ~1 frame on boot (its latch moved from a render-time ref mutation into state set inside the probe callback); the update toast no longer bleeds through the open settings dialog (kept mounted — dismissed state survives — but hidden while settings is open); toast and updater card now read `Klanker v0.x.y available` with a `(dev)`/`(canary)` suffix; and the canary release body puts the short summary first since the toast renders only `body.split("\n")[0]` (the `v*.*.*` tag explainer moved to line two).
- Canary installers bundled a broken serve: `desktop-canary.yml` cloned the lockstep suite on `main`, where agents-relay is still 0.1.0 — the bundled serve answered `/health` but 404'd every `/v1/` route, so the desktop reported `incompatible relay` permanently. The suite now clones `dev` for canary builds (matching the docker/dev-suite lockstep convention); the release lane keeps `main`.
- Stale site-packages layer surviving upgrades: NSIS `File /r` only adds and overwrites, so older wheel layers (PyPI `klanker 0.2.1`/`agents-relay 0.1.0` leftovers, plus their whole dep tree) lingered next to the fresh payload and could win imports — the installed serve ran 0.1.0 code under a 0.2.0 dist-info. `installer-hooks.nsh` now `RMDir /r`s `resources\runtime\python\Lib\site-packages` after killing the lock holders, so the payload's packages are exactly what runs.
- Dev builds no longer get channel update offers: `check_for_updates` returns no-update when the running bundle is `0.0.1` (the unstamped local-build version — canary/release exes carry `0.3.0-N`/semver stamps), and the settings Updates card explains "dev build — updates come from local rebuilds, not a channel" instead of offering a canary artifact over a local tree.

### Changed
- Dev install is one command: `python scripts/dev-suite.py` installs every `agents-*` dependency from source (sibling checkout or `SUITE_REF`, default `dev`), then installs klanker editable. The lockstep floors are not on PyPI yet, so that order is what a clean venv can resolve. `agents-workspace`, `agents-harness`, `agents-relay`, `agents-sync`, `agents-traces`, and `agents-calendar` are pinned `>=0.2.0,<1`, matching the rest of the suite.
- `klanker.__version__` is the installed distribution version, taken from package metadata. That metadata is `[project].version` on a release build (`0.3.0`) and the same base plus a PEP 440 local segment on every other build (`0.3.0+g<sha>`, or `0.3.0+dev` when git is unavailable). The local version sorts above the base, so a dev install is never offered a PyPI release at or below that base, and a newer release is reported as information with the dev install left in place. The health endpoint and the update check both read this version.

### Added
- Wave 25-06 assistant artifact rendering (klanker#219): the web shell now renders relay artifact refs inline on assistant messages — images as authenticated lazy thumbnails with captions, click-to-open and compact download controls, non-image files as icon chips with human-readable sizes. Missing or expired artifacts surface as loud inline error boxes with retry instead of silent broken frames, and `file://`/raw filesystem paths are rejected at the URL boundary. Stream frames (`artifact`, `artifacts`, `tool_end`, `trailer`) merge deduped by id onto the live turn, and session-history reloads hydrate artifacts from message events, legacy `metadata.binary_refs`, and the session-detail top-level list. The temporary browser-specific fallback example in the system prompt is removed now that native `agents-browser` instructions surface per-domain guidance; the generic capability fallback contract stays.
- First-launch frame: desktop cold start still paints the static mark, then the web shell can open one centred card for a once-per-user flow (intro, questionnaire, setup, persona). The done flag and the resume step live on the host store and are mirrored into workspace stores. A tray open does not start the splash or the intro. Settings can show the steps again. Questionnaire fields, setup checks, and the persona page are placeholders in this change.
- First-persona name step: when the first persona has no user-given name, the web shell asks for a name and an optional short goal. The goal is stored as the persona instruction (`system_append`) through the existing relay persona update. Skip hides the card for the browser session and asks again on a later visit. After a name is saved, the sidebar, the header breadcrumb, and the chat show that name. The reserved label is not used for the persona. A `contactFollowOn` hook is left for the later user-knowledge interview. Creating another persona opens the same card and does not save an unnamed persona. Skip on that card does not save it, and the skip lasts for the browser session. The persona editor can still save the reserved name.
- Multi-user chat parity (Chat W4): routine/reminders can address canonical `platform:space:channel[:thread]` targets through the unified relay `chat send` surface, turn context propagates `KLANKER_USER`/`KLANKER_CHAT_TARGET` to routine children, and web chat folds first-party trace events into attributed speaker badges and feedback-only reaction pills while keeping identical text from two humans distinct.
- Wave 14 lean deployment pipeline: pushes to `dev` and `main` now build a public `ghcr.io/lolaplex/klanker` image with GitHub Actions layer caching, branch/scoped SHA tags, fresh suite-ref cache busting, optional Devin CLI baking, and a guarded Coolify deploy trigger for the dev VPS.
- Wave 13C multi-host pairing and thinking controls: local workspaces now keep local turn leases on hub-connected spokes, workspace host maps and guest invites accurately proxy through paired hubs, generated QR codes follow ISO/IEC 18004 format placement, device linking and hub joining use role-clear QR/code flows, sharing separates paired devices from restricted guest access, and the composer exposes persisted reasoning plus ACP thinking/speed controls.
- Wave 12D turn-start prompt cache: valid per-workspace system-prompt artifacts now skip the full host probe on warm turns, with version/workspace/git/deploy/memory fingerprints, atomic writes, a 300s TTL, and `KLANKER_NO_PROMPT_CACHE=1` as an explicit bypass.
- Wave 11B provider operations: inline provider editing with display labels and model-list preservation, hide/restore controls for env-managed built-ins (with relay hidden-state API plus local fallback), ACP detection restart guidance, and a one-click local relay restart in Host & Desktop settings.
- Wave 9B zero-wait UI cache and turn-mode control: the web shell now uses a universal SWR cache kernel with single-flight dedupe, stale-while-revalidate reads, bounded storage mirrors, quota eviction, malformed-envelope tolerance and secret-field stripping; workbench panes stay alive across tab switches with preserved scroll/grep/navigation state and inactive refresh suspension; sidebar sessions, session history and provider catalogs hydrate from cache with hover/pointer prefetch; session rename/delete use exact-rollback optimistic mutations; inline rename inherits row typography without layout shift; and the composer gains a persisted Auto/Fast/Agent selector that sends `turn_mode` and renders relay `fast`/`agent`/`deep` tier frames on assistant turns.
- Wave 9A Omnus UX mechanics transfer: dialogs, popovers and selects now use a reduced-motion-aware monochrome motion grammar; the desktop sidebar collapses through a 340ms animated 52px icon rail with workspace monograms, narrow-window auto-collapse and preserved manual width resize; right-click context menus cover workspaces, personas, sessions, chat messages and workbench files/changes with keyboard navigation and viewport clamping; session rows support double-click inline rename plus deep-link scroll/highlight; the header uses a one-click dark/white toggle while Settings keeps the full theme switcher; composer file dragging uses a nested-depth highlight counter; and workbench rows can insert `@path` mentions directly into the composer.
- Wave 8C provider and agent catalog: curated one-click setup for OpenRouter, OpenAI, Gemini, LM Studio and Ollama; auto-detected Devin/Claude/Codex ACP agents with graceful fallback on older relays; centralized filtering hides echo/scripted fixtures and broken legacy ACP stubs behind a persisted operator toggle; and the local system-prompt memory probe now distinguishes empty from populated memory so greetings avoid pointless memory-search roundtrips.
- Synara-grade chat craft polish (klanker#172 U20): user and assistant prose now render in editorial 14px sans with comfortable line height while code, tables, timestamps and chrome stay monospace; assistant answers use the full readable stream width. Per-message hover actions expose copy, regenerate, fork-from-here and speak controls, live tool timelines stay inline before their assistant reply and auto-expand only while streaming, the Workbench rail shortens raw session ids with full-id tooltips, and a `?` / command-palette shortcuts sheet documents navigation, chat and desktop accelerators.
- Workspace-level git inspection (klanker#172 U20): the operator-only `GET /v1/klanker/git?workspace=<id>` endpoint exposes branch, dirty rows and file-confined 128 KiB-capped diffs for a workspace checkout even before a session is active, so the Workbench Changes tab shows real repository state on empty/new-chat screens. Session worktree inspection continues to use `/v1/klanker/sessions/<sid>/git`, and fork-from-here can truncate copied history at a selected message.
- Desktop quick-ask spotlight (klanker#121-#124): a pre-warmed frameless always-on-top overlay toggled by a live-configurable global hotkey (default `Alt+Space`) with Esc/blur hide, workspace/persona selectors, in-panel streamed Markdown answers, copy/new/open-in-main actions, and persisted enable/hotkey controls in Desktop settings. Startup paints an embedded monochrome splash while serve and the webview initialize (React close plus a 6s Rust safety timeout), and native focus/open-session intents bridge into the web shell as DOM events.
- Workbench right rail (klanker#167): Ctrl/Cmd+J and the header toggle open a workspace-scoped operator rail with six areas — session git Changes (dirty rows plus unified diff patches, non-git and truncation states), workspace Files (browse, grep, read into Detail), Traces & Usage with doctor diagnostics, BG Terminal session logs/kill controls, Data & Memory editors for memory files/skills plus approval-allowlist cleanup, and a shared Detail slot for contextual file/diff/log inspection. The rail uses the U14 `/v1/klanker/*` wires and mounted-remote auth without adding chat-surface dependencies.
- Unified web shell navigation (klanker#171): one exact 44px header owns the workspace/persona/chat breadcrumb, host/provider pickers, approval count, command palette, theme, devices, settings and workbench toggle. The sidebar gains search, desktop resize persistence, collapse state, primary new-chat CTA, branch/repo/WIP session metadata, inline title editing and session fork actions. A zero-dependency Ctrl/Cmd+K palette exposes chat navigation, new/fork/export/stop commands, sidebar/workbench/theme toggles and shortcut help; shell notices now use a toast stack, empty chats render workspace-aware onboarding with starter prompts, and the transcript is centered at readable width. Pending approvals are consumed as a FIFO `1/N` queue instead of dropping rows behind the first match.
- Chat operations surface (klanker#172 U18): live and historical tool timelines preserve tool/file/model/error trace rows with duration, status, arguments and results; typed thought frames feed the reasoning accordion; the power composer adds slash commands, workspace/memory/skill mentions, image thumbnails, mid-turn steer, voice controls with clean degradation, token/cost readout, ACP mode selection, and a jump-to-latest control.

### Fixed
- Multi-peer trace-event sync now uses per-peer cursor, pending and quarantine files (with legacy state migration), bounded 100-row/256 KiB batches, shrunk-file offset rewind, malformed-row quarantine, hub fan-out without origin echo, and `session.changed` SSE invalidation on accepted replicated rows. Replicated trace rows no longer project duplicate `msg:*` entities under the receiver host.
- Persona resolution follows relay two-way last-write-wins: a strictly newer synced persona is served without writeback, while an equal-or-newer local manifest remains authoritative.
- Routine and reminder delivery never maps a bare numeric Discord user id to `telegram:dm:<id>`; legacy jobs also no longer inherit an ambient `KLANKER_CHAT_TARGET`, while explicit canonical chat targets continue to deliver.
- `python scripts/dev-suite.py --refresh-local` treats an editable install with a PEP 440 local segment (`0.3.0+g<sha>`) as current when its base version matches the checkout, avoiding a reinstall on every refresh.
- The public-hygiene gate now catches single/double-escaped and bare workstation home paths, Coolify API deploy coupling outside workflows, and `user@<public-ip>` literals across scripts, tests, desktop runtime files and deploy entrypoints; `CHANGELOG.md` remains covered by the operator denylist, and raw exploration `icons/` PNGs are untracked and ignored.

### Changed
- Wave 14 web bundle slimming: approval and workbench diffs now render through a zero-dependency unified diff component, Mermaid fences degrade to safe ordinary code blocks, Prism uses the common grammar bundle, and production builds skip compressed-size reporting. The measured web asset output drops from 524 files / 464 JavaScript chunks / 18.92 MiB to 62 files / 2 JavaScript chunks / 2.40 MiB.
- Wave 12D provider and agent separation: Settings now presents Klanker model providers separately from one unified Coding Agents · ACP list, the composer picker exposes searchable expandable agent-owned models with an explicit Bot-trigger shape, ACP sessions replace turn-mode radios with a monochrome ACP mode selector, Settings/Workspace dialogs keep fixed tab-frame heights, and the header/sidebar rail remove duplicate brand, theme, expand and settings controls.
- Wave 11B mainstream chat composer: provider/model selection moved from the header into a rounded composer bottom bar with compact model-first picker rows, clean vendor badges, grouped/search/free-id modes, manage-providers footer, circular send/stop/steer control, quieter empty-state onboarding, and a Search-led command palette trigger.
- Web shell visual hierarchy (klanker#172 U19): Tailwind preflight borders now default to the quiet semantic hairline in both themes; structural chrome, centered composer, sidebar and workbench controls use subtle monochrome borders with stronger treatment reserved for hover/focus. Workbench tabs use concise non-clipping labels, both sidebar and rail widths drag-resize within bounded ranges and persist locally, duplicate desktop branding is suppressed while the sidebar is open, and mobile onboarding/palette spacing is cleaned up.
- U18 control wiring (klanker#172 U19): Enter during a streaming turn now invokes the steer path instead of dead-ending, `/fork` and `/clear` resolve through shell-owned session intents, provider refresh notifications update picker state without a refresh loop, ACP mode selections persist per chat/host and ride forward in turn payloads, and detail-inspection events open the controlled workbench Detail tab. `/v1/inject` now sends only the relay's measured numeric `chat_id` + `text` contract and fails loudly for non-numeric web users instead of smuggling session/workspace keys into the injected prompt.

### Removed
- Wave 14 heavyweight web visualization dependencies: the Shiki-backed diff renderer and diagram runtime no longer ship in the web bundle, eliminating hundreds of lazily generated grammar/diagram chunks from production artifact uploads and Docker builds.
- Wave 12D end-user test fixtures: `scripted*` rows and the reversible test-fixture toggle no longer reach the provider UI; `echo` survives only as an empty-catalog fallback and stale `klanker.showTestProviders` flags cannot re-expose fixtures.
- Dead opt-in OpenUI GenUI prompt instructions (`genui_block` / `KLANKER_GENUI`) after the OpenUI runtime removal; the prompt no longer advertises ```openui blocks even when the stale environment flag is set.

### Added
- Workspace-first sidebar IA (klanker#150): the sidebar roots on workspaces — never devices — with a per-workspace sync badge (`local` / `synced N hosts` / `hub` / `offline`), persona rows carrying role + unread/handoff counts from `GET /v1/workspaces/<ws>/inbox`, and session rows showing `session:title` plus a bound-host pill resolved from `/v1/workspaces/<ws>/hosts` bindings and live leases. Chat buckets, selection and titles re-key from `klanker.chats.<inst> <ws> <persona>` to `klanker.ws.chats.<ws> <persona>` with a one-time lossless boot migration (every instance's copy unions into one bucket, richer history wins collisions, unparseable keys are kept). Turn busy/hold state keys `${ws}::${session}` so parallel sessions in one bucket never lock each other. Header headlines `Workspace > Persona` + chat title; the status pill opens the devices panel.

### Added
- Workspace sync honours `sync_policy` (agents-workspace#18): `local` workspaces get no spoke worker, no hub ingest and no fan-out; the hub drops ops for unknown/local workspaces instead of ingesting them.
- Session message domain (klanker#136): trace `message` events project into synced `msg:<session>:<content-hash>` datoms (`msg:session/role/text/ts/host`). Entities are content-addressed and ingest actors are host-scoped (`proj@<host>:<session>`, origin_seq continues from the store), so a session that switches hosts keeps every host's messages; projection reads only trace lines appended since the last tick (per-file byte cursor in `<ws>/msg_cursors.json`). Requires agents-store `ops_since(local_origins=...)`.
- `klanker migrate --to-store [--workspace <id>] [--archive]` imports `personas/*/persona.json`, top-level `config.json` and `memory/**/*.md|yaml|yml` into `<ws>/store.db` (`persona:*`, `cfg:*`, `mem:*`), idempotent per file mtime with host-scoped actors (`import@<host>:...`). Secrets are scrubbed recursively: secret-named keys at any depth (matched on word tokens, so `author`/`tokenizer`/`max_tokens` survive), credential-shaped values dropped, and credentials inside other strings and memory text redacted in place (`sk-`, `ghp_`, `xox*`, `AKIA`, JWT, Bearer, private-key blocks, URL passwords, high-entropy tokens, secret-named `key: value` lines and YAML block scalars); only env-variable names are recorded. Only the store copy is scrubbed: source files keep any raw tokens (`--archive` moves the originals unchanged), and the CLI says so. Memory notes above 1 MiB (`--memory-max-bytes` / `KLANKER_MIGRATE_MEMORY_MAX_BYTES`, 0 = no limit, negative or non-integer values are an error) are skipped with a warning. Sources are kept by default because the runtime still reads them; `--archive` moves them to `<ws>/archive/pre-store/`.
- Session host binding mechanics (klanker#136): `session:host/branch/repo/wip_unpushed` datoms (card-one LWW, host-scoped `bind@<host>:<session>` actors), per-session git worktrees on `klanker/s-<session-id>` (full id, so sessions sharing a prefix never share a worktree or branch) kept outside the repo (`$KLANKER_WORKTREE_DIR` or `<host>/worktrees`), WIP checkpoints that commit only inside the session worktree (the user's checkout is never switched) and push with timeouts, and `switch_host()` flagging unpushed work. Session ids are validated (full match of `[A-Za-z0-9_-]{1,128}`, no trailing newline) before they reach a branch name or path; worktree paths are resolved, must stay inside the worktree root and may not pass through symlinks below it, re-checked after `git worktree add` (a checkout made through a swapped link is removed again). A checkout of the session branch outside the worktree root is never reused, checkpointed or committed to (`ensure_worktree` raises, `checkpoint` refuses, so `switch_host` does not rebind). `remove_worktree()` drops a session worktree at session/PR end (only inside the worktree root, never the main tree; refuses dirty trees unless forced, keeps the branch unless asked). Hub fan-out honours the workspace `sync_hosts` allowlist (hub device ids).
- Unified provider/model surfaces (klanker#114/#137/#141/#142, agents-relay#36/#39): one `ProviderModelPicker` in the chat toolbar — flat {provider,model} rows for every host provider incl. ACP agents, favorites on top (host-side `/v1/favorites` with localStorage fallback on older relays), free-id `provider:model` input, optional group-by-provider, and a stale badge when the last fetched `/v1/providers` came from the offline cache. The instance sheet gains a "providers" tab (Zed-style rows: name, kind, source, models, probe + delete) with an add form for OpenAI-compatible endpoints and ACP agents (`command` e.g. `devin acp`); env-managed rows are labeled and cannot be deleted. Chat picks persist per session on the relay (`session` on `/v1/model`), overriding the workspace last-used pick; a cleared pick falls back to the workspace last-used again.
- Recents and the fixed {inherit,echo,lmstudio,openrouter} provider taxonomy are gone: `openrouterModels.ts`, `ModelControl`, the four-button fallback grid, the native provider `<select>`, and the desktop `provider`/`model` settings keys were removed. Provider configuration is host-only (providers tab); model selection is chat-only (picker); app settings keep workdir + autostart.

### Added
- Unified connect flow (klanker#138): the sidebar "Discover" button is now "Connect" and the add sheet takes ONE field — a pair link `https://host/#pair=<token>` (scanned/pasted) or typed `CODE@host` — redeems it against `/v1/pair/redeem` and stores the returned remote secret (no more manual url+secret as the primary path; LAN scan stays, manual fields survive behind an "old relay" disclosure). Pair modal: remote mode QR now encodes the absolute pair link (was: bare code with no relay address), shows a copyable link, and warns when the link resolves to loopback (dead for other devices). New `pairLink.ts` parser + tests.

### Fixed
- Wave 11B chat/provider UX regressions: repeated short messages and detached streams no longer vanish (detached turns reconcile once then surface a loud retryable error), pre-stream status reads `Thinking…` instead of a misleading connection state, configured providers offer `Update key` while missing keys stay prominent, the test-fixture toggle remains reversible, and built-in providers such as `openai.default` render clean names instead of undeletable raw slugs.
- Wave 8C chat and shell reliability: semantic Tailwind colors now use RGB channels so opacity modifiers such as `bg-main/95` compile in both themes; thinking chunks concatenate into readable paragraphs, reset per turn and stay attached to their completed assistant message; non-zero or errored turns render loud danger-styled failures instead of being masked as `(no reply)`; streaming shows an immediate animated connecting/status indicator; settings uses the wide dialog, tabs no longer grow a vertical scrollbar, online health uses the semantic success dot, and the composer footer removes the duplicate provider-refresh button while truncating/auto-clearing transient notes.
- Web chat survives mobile stream drops: a dead send stream (iOS "Load failed", app backgrounded, screen lock, network switch, early EOF, 45s without events or keepalive pings) no longer paints an "Error executing turn" bubble. The client re-attaches to the same run via `/v1/runs/stream` (which replays from the start, so the bubble resets first) with bounded backoff and waits until the app is visible again. Returning to the app with a quiet stream forces the re-attach immediately. If the run is gone (404) the bubble heals from the session history. Only real turn failures (server `error` event, rejected POST) still show an error. Needs agents-relay#64 so the server keeps the turn running after the drop. New `turnStream.ts` + tests; `streamChat`/`attachRun` surface keepalive pings.
- Web sidebar: the per-persona `new chat` row now renders first (above the session list) instead of last, so the newest action is always reachable without scrolling.
- Web settings push toggle: the "Enable push on this relay" button gave no persistent state feedback — it stayed labeled "Enable" after a successful subscribe. It now hydrates from the real `PushManager` subscription, shows an enabled state line, and toggles to "Push on — disable" (unsubscribe is device-local; the relay prunes the dead endpoint on next send).
- Web pins the local serve's `host_id` (set only after the loopback bearer authenticates) and the 8s health poll silently repoints `localServePort` onto whichever candidate port answers `/health` with the pinned `host_id` — a foreign or leaked serve on the last-known port can no longer be adopted blindly; candidates come from `serve_status`, remembered ports and 8787, and a miss degrades to the existing `lost` state.
- Hardened desktop `serve.rs` port-scan reclaim (`can_reclaim_by_port` requires an explicit non-empty matching `host_id` on `/health`), fast-pathed `turn.resolve_actor_did` when `.ed25519` keys are absent, made `klanker pair` refuse non-TTY stdout with exit `2` before minting credentials, set `RELAY_SECRET` alongside `RELAY_WEB_TOKEN` in `_maybe_generate_web_token`, added `AGENTS_NO_AUTOSPAWN` daemon guard (enabled in `tests/conftest.py`), and absorbed the IDE-grade approval UX note into `docs/ROADMAP.md` (`#80`).

### Added
- Shared serve contract: `discover_live_serve()` reuses a live relay via `serve.json` + `/health.host_id`, `klanker serve` resolves the deterministic entry workspace, doctor checks Host Vault provider keys (#126).
- Per-workspace dynamic turn prompt, workspace-scoped routines + `mgmt` endpoints, `:workspace` REPL switching with workdir propagation (#119).
- `klanker remote list|add|rm` + `--remote <id>` backed by canonical `<host>/clients/remotes.json` + Host Vault `REMOTE_<ID>_TOKEN` (#129).
- Web: live `localServePort` discovery, `klanker:serve-state` event + 10s `serveStatus()` poll, `inherit` default provider (#127); relay-backed `/v1/model` workspace picks + `WorkspaceSettingsModal` (#128); canonical `/v1/remotes` on Desktop, workspace-scoped approvals/traces, sidebar refresh, `cookie_warning` (#120).

### Added
- Chat-level provider+model picker: the chat toolbar's old model-only `<select>` (desktop-only, taxonomy-mapped) is replaced by a popover that picks provider AND model as a pair — real provider names straight from `/v1/providers`, including `acp.*` agent rows carrying their own probed model lists, plus freeform model entry, settings favorites/recent for mapped kinds, and a clear-to-inherit action. Visible on mobile too. Picks flow through `provider`/`model` on the turn request, so one thread can run `acp.devin:swe-2` while the instance stays on its default loop.
- `src-tauri` `[[bin]]` name `Klanker`: debug builds now produce `Klanker.exe` matching `mainBinaryName`, so Windows firewall prompts (which display the file name when no version info exists) stop showing `klanker_desktop.exe`.
- Mobile WebKit E2E suite (klanker#56): `web/playwright.config.ts` + `web/e2e/mobile.spec.ts` run the real built UI against a fully stubbed relay (`page.route`) on two mobile viewports — chat send/stream-receive, sidebar drawer, settings open/cancel, approval allow/deny. Icon-only header controls now carry `aria-label`s so the flows (and screen readers) have stable selectors.
- Relay version compat (klanker#106): `web` probes each running instance's public `/health` once and compares the reported `version` against the bundled `MIN_RELAY` constant. Local managed instance below the floor shows an inline banner with an "upgrade klanker" button (`klanker_upgrade` invoke, `caps.spawn` gated, re-probes after); a remote instance below the floor shows a warning banner but keeps working; relays too old to report a version get a single hint per session, never a nag.
- `klanker serve` grafted handler reports `klanker_version` (klanker `__version__`), surfaced by the relay as `klanker_version` on `GET /health` (pairs with agents-relay's version report).
- `klanker serve` inherits the relay's persistent handoff wake queue (agents-relay): in-flight `?wake=1` handoffs are crash-marked under `<ws>/relay/handoffs/` and unfinished ones replay on boot, honoring `accepts_messages`/`allow_peers` at wake time (klanker#93 — shared local-serve path, no desktop-only code).
- `scripts/gate-remote.py` — phone-equivalent phase gate: boots `agents-relay serve` on the host's non-loopback address with a throwaway `AGENTS_HOST_DIR` and drives the remote client path (POST `/v1/workspaces`, `.../personas`, `.../sessions`, `/v1/turn` via the echo provider, session listed back). Exit 0 = PASS; runnable in CI like `gate-container.sh`.

### Fixed
- Composer losing focus after the first typed character on a fresh bucket: the first keystroke created the draft chat, which changed the `ChatConsole` remount key and dropped the keyboard mid-word (mobile lost every char after the first). Each bucket now always keeps an open draft so the key is stable from boot.

### Changed
- `web/src/App.tsx` split (1667 → ~830 LOC) along existing seams — zero behavior change: `chatBuckets.ts` (bucket types + localStorage helpers), `chatSync.ts` (event merge + reconcile), `hooks/useKeyboardViewport.ts` (iOS keyboard geometry), `components/AuthGate.tsx` (token gate), `hooks/useInstances.ts` (boot/auth + health poll), `hooks/usePersistChats.ts` (dirty-scoped persistence), `hooks/useSidebarTree.ts` (ws/persona/session tree), `hooks/useChatSync.ts` (reconcile + foreign-run SSE attach), `hooks/useApprovals.ts` (approval poll + decide).
- `Dockerfile` `INSTALL_DEVIN` build arg: `=1` bakes `devin-cli` into the image (`/opt/devin-home`, symlinked to `PATH`) so `agents-relay acp-run` can spawn `devin acp` as the turn agent — the route for hosts that build a single Dockerfile (Coolify on the VPS; the NAS keeps its untracked overlay). Off by default; release images unchanged.
- `klanker serve` secure-by-default web auth: when `RELAY_WEB_TOKEN` is unset an ephemeral token is generated per serve and printed once (`klanker serve -> http://host:port/?token=…`, Jupyter-style). `GET /?token=…` on the relay mints the HttpOnly cookie and redirects to `/`, so the pasted URL is the whole login flow. `--no-auth` (or `RELAY_NO_AUTH=1`) is the explicit opt-out.
- Prompt evidence rules: the system prompt now forbids asserting git state (clean tree, empty diff, committed, merged) or file contents without a successful read in the same turn, and requires reporting the failure + re-reading actual state when an edit's `old` text misses or a run is denied — 'verworfen'/'diff leer'/'committed' without a matching tool result is a fabricated claim.
- Shell `/usage` (alias `:usage`): per-session token, cost, tool and error stats sourced from agents-traces — uses the live gateway session when one is active, today's aggregate otherwise.
- Shell `/insights [days]` (alias `:insights`): sessions, turns, tool calls, costs and error rates aggregated over the last N days (default 7) from agents-traces.
- `klanker doctor`: one-shot health check — python/suite versions, runtimes, workspace writability, mcp.json validity + per-server probes, provider keys, agent keys, disk space, relay secret — with pass/warn/fail per row, a fix hint on problems, `--json`, and exit 1 on any failure.
- Shell `/plan` (alias `:plan`): plan mode — bare toggles (status line shows `plan`), `/plan <goal>` runs one planning turn without toggling. Plan-mode turns instruct the agent to inspect read-only and write a markdown implementation plan to `plans/<slug>.md` instead of editing code.
- Shell `/persona [id]` (alias `:persona`): switch the persona mid-session — the choice is persisted to shell prefs, so it becomes the default for that channel; bare `/persona` shows the active persona and workspace roster.
- `klanker update`: one command updates the whole suite — editable checkouts get `git pull --ff-only`, PyPI installs `pip install -U`, and a uv-tool klanker `uv tool upgrade`; `--check` prints the plan without running it.
- `klanker import`: migration importer for `~/.claude`, `~/.codex` and `~/.cursor` — previews rules/instruction files (`<ws>/rules/imported/<src>`), skills (`<ws>/skills`) and `mcpServers` (merged into the workspace `mcp.json` overlay) per source, and only writes with `--apply`.
- Dashboard/PWA management surfaces: `klanker serve` grafts `/v1/klanker/*` routes onto the relay handler (skills list/delete, routines list/create/pause/resume/run/remove, memory list/read/delete — relay-secret authed), and the web app gets a Manage panel (Header button) with skills, routines and memory tabs scoped to the selected workspace.
- The add-instance modal lists signed presence offers from the serving relay (`/v1/presence/offers`) — valid roads are one-click picks, forged/expired entries show their refusal reason. A "publish this host" form signs a `road-declaration/1` via `agents_keys` through `POST /v1/presence/publish`.
- Cross-device live streaming (#92): when the trace-tail poll marks a foreign turn active, the open chat now attaches the relay's `GET /v1/runs/stream` fan-out (lookup by workspace/persona/session) and renders status + token deltas into a transient `klanker` bubble as they happen; the trailer drops the bubble and the normal reconcile converges to server truth. Old relays without the route keep the 2s/12s poll path — attach failure is silent.
- Auto-recall (#53): `klanker.turn` now registers an agents-memory recall provider (`search_memory` → fenced hits) via `register_harness_hooks`, so `AGENTS_RECALL=1` or workspace config `recall.enabled: true` injects memory + bounded repo notes before each turn with the switchable light prompt line. `GET/POST /v1/klanker/recall` reads/writes the flag in the serving workspace's `config.json` (other keys preserved), and Settings gains an "Auto-recall memory + repo before each turn" toggle — works on web/PWA too since the flag lives server-side.
- OS autostart (desktop): `tauri-plugin-autostart` registers the app for login launch (LaunchAgent on macOS, registry/autostart entry elsewhere); Settings gains a "Launch klanker on login" checkbox that hydrates from the real OS state and applies on save via `autostart_set`/`autostart_is_enabled` commands. Web/PWA hosts hide the row — no spawn capability there.
- OS notifications wired up: the existing `notify()` helper now fires on a newly pending tool approval (deduped per approval id across the 3s poll) and when a chat turn finishes while the window is hidden or unfocused — desktop webview and browsers use the same Notification permission flow.
- Sent attachments echo back as filename chips on the user bubble instead of disappearing into a bare `[attach]` path.
- The system prompt tells the agent that a `<page .../>` line marks only the first page of tool output and to continue it with `read_content` before counting or summarizing.
- `klanker bg "<task>"`: detached background runner — spawns the turn as a fire-and-forget hidden child under `<ws>/bg-sessions/` (`bg_<ts>.json` meta + `.log`), `klanker ps` lists live/exited sessions, `klanker logs <id> [-f]` prints or tails the log, `klanker kill <id>` stops the process tree and marks the session `killed`.
- `?kbdebug=1` keyboard forensics overlay: opt-in readout of `innerHeight`, `visualViewport.height`/`offsetTop`, `data-kb`/`data-kb-lock` state, `env(safe-area-inset-bottom)` probe, composer rect.bottom and `--vvh` — dynamically imported on the flag only, mounted as its own root (pointer-events: none), so the default path carries no debug code.
- Web Push client half: `sw.js` handles `push` (shows the relay's `{title, body, tag, url}` payload) and `notificationclick` (focuses an open window or opens one), and Settings gains "Enable push on this relay" — it probes `GET /v1/push/vapid-key`, subscribes the service worker and POSTs the subscription to `/v1/push/subscribe`. On relays without the routes it reports "no push endpoint" instead of pretending a subscription was stored; the send path itself is agents-relay work.
- Web UI chat export: an `export` select in the console toolbar downloads the open chat as Markdown (`<session>-<ts>.md`, roles/timestamps/attachment names) or JSON (stable schema with `elapsed_ms`/`attachments`) — client-side only, no relay round-trip.
- `klanker chat --resume <session-id>` continues an existing thread; adding `--fork` branches it: the session's trace events are re-appended under a fresh `ses_fork_*` id (append-only, parent history untouched) and the turn runs `--detached-session`, so the exploratory branch never steals the user's active session.
- `klanker cron add`: koru schedule synthesis — one command turns a description into a `runner/schedules/*.json` flow manifest (`--natural "every morning 8"`, `--cron`, `--cadence`, `--verb`, `--text`/`--prompt`, `--one-shot`). Default is dry-run: the manifest is built and validated by the real `runner.schedule` code path against a throwaway schedules dir, nothing registers; `--apply` writes it into the live workspace `schedules/` dir where the serve ticker picks it up.
- GitHub capability surface: `klanker sense` probes the `gh` CLI (`has_gh`), `klanker doctor` gains a `github` row (pass = `gh` + `GH_TOKEN`/`GITHUB_TOKEN` in env, warn with install/set hints otherwise), and the coding-workspace prompt block documents the PR path — branch off `dev` -> commit -> push feature branch -> `gh pr create --base dev` -> `gh pr checks` -> squash only after approval — with a hard never-push-to-`main` guard and the rule that tokens pass through env, never into workspace or repo files.
- Pluggable feelers: new overlay manifests `mcp.docs.search` (`python -m agents_docs search`, query/docset/top) and `mcp.gateway.send` (`python -m agents_relay send`, user/text) join the bundled traces plugs in `<ws>/modules/`; memory tools come from the harness-bundled `mcp.memory.*` manifests — all declarative JSON plugs, no hard coupling, a missing feeler fails loudly at call time.

### Fixed
- Web UI streaming performance: SSE deltas now merge into one state update per animation frame (timer fallback in background tabs) instead of one per token, and localStorage persistence writes only the chat buckets that changed, debounced ~800ms and flushed on turn end, pagehide and hidden-tab visibility — previously every token re-rendered the whole list and re-serialized every bucket. Assistant bubbles and Markdown config are memoized/hoisted so steady chunks skip re-render.
- Web UI touch targets: on devices where the primary input cannot hover, interactive elements (buttons, selects, inputs) now enforce 44px minimum hit area via a base CSS rule — previously icon buttons like code-fence copy, attachment remove, the sidebar `auth` chip and panel refresh sat well under 44px. Message text stays selectable and replies render as Markdown with copy buttons (already in place).
- Mobile chats healed from dead streams: when the SSE fetch dies client-side (iOS suspend / "Load failed"), the app re-pulls the session's trace events (brief retry window) and merges them over localStorage state — stranded empty bubbles and stale error text converge to server truth. The open chat also reconciles on open and when the app regains visibility, so replies recorded on other devices appear without a manual restore.
- Live cross-device sync: the open chat polls the session's newest trace ts every 12s (one raw JSONL line) and only pulls full events on change — turns from Telegram/other devices surface without a reload.
- A stream that goes silent without erroring (suspended fetch, dead network) no longer pins the spinner and busy-lock forever: a 5-minute idle watchdog fails the turn and the reconcile path heals the bubbles.

### Fixed
- `serve_restart` actually restarts: an owned serve is killed and the respawn waits for the pid to die — previously the health probe re-adopted the still-running process, so a new agents-relay build or changed env was never picked up. Foreign serves are still never killed.

### Changed
- README rebuilt around the real product surface: lockup + real `klanker serve` screenshots under `.github/img/` (dashboard, manage panel, 390px PWA chat), a verified ~30-line quickstart (pip/uv → `klanker serve` → minted `?token=` URL → PWA), an ASCII layer diagram with the no-direct-import rule, a feature matrix that names the pending halves honestly (web-push send path), and a commands table covering the actual parser verbs (`persona`, `workspace`, `bg`/`ps`/`logs`/`kill`, `doctor`, `update`, `import`, `audit`, `stop`). Stale claims trimmed (hardcoded version badge, unlisted verbs).
- Live cross-device turns: while a foreign turn is active for the open chat (`remoteActive`), the session's trace-tail check tightens from 12s to 2s — tool_call and message records appended mid-turn surface near-live on watching devices, and the reply appears ~2s after landing. True token-level fan-out still needs the relay subscribe route (agents-relay side); this is the honest client slice over existing endpoints.
- The desktop file registry reconciles with the managed local relay's `remotes.json`: remotes added via PWA merge into the desktop instance list (deduped by endpoint host), saves mirror into the relay, and deletes remove relay rows for the same endpoint so instances added on either surface appear on both.
- The sidebar `auth` chip is clickable and opens the instance sheet for re-authentication; the sheet flags a rejected secret inline, and saving re-probes the relay immediately instead of waiting for the health poll.
- Remote keyring secrets are stored under the endpoint host (`relay.<host:port>`) instead of the volatile instance id — renaming, slug changes and re-adding the same server no longer orphan the stored token. Legacy `relay.<id>` entries are adopted on first read; deletion cleans both accounts.

### Fixed
- Dashboard iOS PWA bottom gap and keyboard jump: standalone mode now keeps the document at `100vh` with a constant `translateZ(0)` shell (avoiding the 47px WebKit clip and compositor teardown), intercepts first-tap input focus via `touchend` + `focus({ preventScroll: true })` to prevent native viewport panning, starts opening/closing spring transitions immediately at `t = 0`, anchors the message scroll container across keyboard animations, unlocks PWA landscape orientation, and balances `.composer` padding (`sw` cache `v11`).
- Dashboard composer uses a 16px font below the `md` breakpoint so mobile browsers do not zoom the page when the field is focused. Desktop stays at the smaller size.
- Editing a local instance persisted nothing — `save()` hardcoded `kind: "remote"` so every local save died at the empty `base_url` check. The sheet keeps the real kind and hides the cookie "authed" pill on desktop (bearer is the only auth path there).
- Deleting a chat removes it from the sidebar immediately (optimistic removal, refetch on failure) and asks for confirmation first — same for archived workspaces/personas and removed instances.
- Switching instances showed an open-but-empty workspace tree until a manual collapse: sidebar expansion sets outlived the instance while its caches were cleared. The list remounts per instance and re-opens the saved selection.
- Racing instance starts (React StrictMode double-effects in dev) could both spawn `klanker serve` on the same port; probe/spawn is serialized so the loser adopts the winner.
- Saving a local instance whose picked workdir does not exist yet creates the directory instead of leaving a dead path.

### Fixed
- Desktop no longer gates the whole dashboard on the managed local serve: the window renders immediately from the registry while the serve spawns in the background — usable even when the local relay is down.
- Remote instances showed as "down" and never loaded their workspace tree on reload: the status poll hits `/health`, which the relay never CORS-echoed, so every cross-origin fetch died before the load effect ran (agents-relay#50).
- Managed local serve died silently once the host held more than one workspace: `klanker serve` requires an entry workspace and refused to guess. The spawn now passes `AGENTS_WORKSPACE` (`default` first, else the first workspace).
- The stale-secret probe checked `/v1/auth/status`, which is a public route and answers 200 for everyone — unauthorized remotes looked healthy. The probe now hits the protected `/v1/workspaces`, so a bad secret marks the row `auth` for real.

### Added
- Desktop shell rewritten as a thin lifecycle adapter: the bundled `web/dist` dashboard talks to `klanker serve` over explicit HTTP+Bearer, and Rust owns only native concerns (one managed local serve on `127.0.0.1`, OS keyring, tray, Alt+Space hotkey, notifications, updater, uv provisioning).
- Desktop boots straight into the dashboard: on startup the app spawns or attaches the managed local serve and hands the webview `{instance, base_url, secret}` via `desktop_bootstrap` — the token prompt only exists for remote/web relays.
- Frameless window: in-DOM titlebar controls (minimize/maximize/close) with a preserved drag region; hidden in the web/PWA build.
- Per-chat model picker in the console toolbar (favorites + recent of the instance's effective provider) overrides the instance default for that chat.
- Remote instance onboarding asks for the secret in the same form as the URL, so `workspaces failed to fetch` no longer means "secret was missing from step one".
- Instance sheets show a `saved` / `save: <error>` line and an explicit Save button — autosave used to swallow failures into the console. Job rows open their session directly.
- Settings panel is an app-defaults surface: it edits the default workdir (native folder picker on desktop via `tauri-plugin-dialog`) and labels provider/model explicitly as the fallback used when an instance or chat sets nothing.
- Sidebar separates the managed local instance from the rest: the spawned instance on top, connected remotes under "connected".
- Local serve lifecycle: the app adopts an already-running serve (never kills it) or spawns a single tracked `klanker serve` with a generated `RELAY_WEB_TOKEN` stored in the keyring; close-to-tray keeps it alive, tray Quit kills only app-owned children, and one bounded respawn follows an unexpected death.
- Settings gains an Updates section on desktop: app update check/install via `tauri-plugin-updater`, plus guided `uv`-based `klanker` install/upgrade when the CLI is missing.
- Host secrets and the OpenRouter key are stored in the OS keyring on desktop (`secret_get`/`secret_set`/`secret_delete`); localStorage keeps only `has_secret` markers there. Browser/PWA storage is unchanged.
- In-window dialogs replace native `prompt()`/`confirm()` everywhere (workspace/persona creation, delete/archive confirmations): the same styled modal renders on desktop webview, browser and PWA, with Enter/Escape/backdrop handling and a danger style for destructive actions.
- One-time import of the legacy `~/.klanker` store on desktop: pre-thin-shell instance configs and app settings merge into the new localStorage registry (`legacy_state` command); remote bookmarks keep working because secrets already live in the OS keyring under the same `relay.<id>` accounts.
- Durable instance registry on desktop: connected remotes persist to `~/.klanker/instances/<id>/instance.json` — the same files the legacy build wrote — so bookmarks survive reloads, origin/port changes, and webview-data resets. New remotes get slug-stable ids (`vps`, not a uuid) so the keyring account `relay.<id>` stays attached across renames. Browser/PWA keeps localStorage until the relay hosts the registry.
- Health poll probes `/v1/auth/status` after `/health`: a stale or missing remote secret marks the sidebar row `auth` instead of looking like an empty instance.
- Dev builds load `tauri-plugin-mcp-bridge` (`debug_assertions` only) for webview automation; release artifacts do not link it.
- Tailnet peer discovery on desktop (`discover_peers`): `tailscale status --json` provides the roster, each peer is probed for `klanker serve` on ports 8787/8000 — the "discover" flow in Add Instance finds relays again (stdlib TCP probe, no new deps). Browser/PWA has no local tailscale access and returns an empty list.
- Web/PWA remotes mount through the serving relay (agents-relay#49): the registry and remote secrets live in the relay's `remotes.json`, every remote call proxies via `/v1/remote/<id>/…` with the bearer injected server-side — no plaintext secrets in browser storage, remote relays without browser CORS work through the mount, and the connected graph is shared across devices. One-time migration moves localStorage bookmarks (with their secrets) onto the relay; relays predating the API fall back to localStorage.

### Changed
- `TELEGRAM_BOT_TOKEN`, `GITHUB_TOKEN`/`GH_TOKEN` resolve through `agents_workspace.resolve_secret`: `<ws>/secrets.json`, then `<host>/secrets.json`, then the environment. Shell env behaviour is unchanged when no secrets file defines the key.
- `src-tauri` shed ~2,800 lines of the legacy multi-instance manager (`commands.rs`, `models.rs`, `presence.rs`); the dead same-origin auth gate is skipped on desktop. The window is frameless again with in-DOM titlebar controls.
- The managed local serve's host root is `~/.klanker/instances/default` (`AGENTS_HOST_DIR`) — the instance dir is the host root with `workspaces/<id>` inside, no `.agents` nesting; `~/.agents` stays untouched. The settings workdir is passed as `AGENTS_WORKDIR` (created if missing).
- UI and code say "instance" consistently: `HostSheet` became `InstanceSheet` and "ADD HOST / Host settings / Host URL / Host secret" labels read "instance" — genuine network-host terms (`AGENTS_HOST_DIR`, `window.location.host`) keep the word.

### Added
- Suite packages `agents-keys`, `agents-docs`, `agents-voice` and `agents-store` are core dependencies and are installed in the Docker image (overridable via `KEYS_REF`, `DOCS_REF`, `VOICE_REF`, `STORE_REF`). The `keys` extra was dropped (now a core dep). Klanker instances can mint did:key identities and prove them to board.lolaplex.org out of the box.

### Fixed
- Dashboard iOS PWA bottom gap (root cause): the app shell used `fixed inset-0`, and in installed standalone PWAs `bottom: 0` pins to a fixed-position viewport that excludes phantom bottom chrome — the shell ended ~50px above the real screen edge. The shell (and `body`) now size to `100dvh` from `top: 0`, which is the real visible height; sibling PWAs using `100dvh` flow layouts never had the gap. The `kbBox` keyboard override still sets explicit top/height.
- Dashboard iOS PWA bottom gap: `env(safe-area-inset-bottom)` is inflated in installed standalone PWAs (WebKit counts phantom browser chrome that is never rendered, ~80px instead of the ~34px home indicator), which padded the composer/sidebar/sheets ~46px too far off the screen edge. All bottom-inset consumers now use a `--sab` variable that is clamped to the real inset size in `display-mode: standalone`; browser mode keeps env as-is.
- Dashboard iOS PWA keyboard handling rebuilt on the real full-height probe: `window.innerHeight` permanently shrinks after the first keyboard open in installed PWAs and `visualViewport` under-reports by the safe-area insets, so the keyboard box could go stale and leave a fixed gap under the composer. The shell now tracks `visualViewport` only while an editable element is focused (`focusin`/`focusout` + settle timer + rotation re-probe), covers both iOS shrink and pan modes, and no longer calls `scrollTo`, which caused stale viewport pans in standalone mode.
- Dashboard composer uses a 16px font below the `md` breakpoint so mobile browsers do not zoom the page when the field is focused. Desktop stays at the smaller size.
- Dashboard chat sessions: the last open chat (workspace, persona, thread, and even the half-typed composer text) is restored on reload. Sidebar rows no longer show raw `ses_…` ids — names are prefetched from session history when a persona expands and cached across reloads. "new chat" is now a single per-persona draft that only becomes a real session on first send, so clicking it no longer stacks empty chats, and reopening a session can no longer spawn a duplicate.

### Changed
- Dashboard chat text can be selected. Assistant replies render as Markdown (raw HTML stays text; links are limited to http, https, mailto, and relative URLs). Each message and each code block has a copy control. Buttons are at least 44px. On a coarse pointer, Enter inserts a newline and only the send button submits.

### Added
- `web/` — the Klanker dashboard, extracted from klanker-desktop as a standalone React/Vite PWA. It talks to `agents-relay` over `/v1/*` (chat SSE stream + stop, workspaces, personas, auth cookie login, approvals, traces) and stores the instance list/settings in the browser. Installable on phone (manifest + service worker + safe-area layout).
- `klanker serve` serves the vendored dashboard automatically: `src/klanker/_web` (via `scripts/vendor-web.py` or the Docker build) becomes `AGENTS_RELAY_WEB_DIR` when no static dir is configured. `RELAY_WEB_TOKEN` still gates the web surface, so API-only operation stays the default.
- Dashboard tree sidebar mirrors the real hierarchy: host -> workspace -> persona -> sessions. Sessions come from the relay (`GET .../sessions`), restore their trace-event history on open, and can be deleted server-side (`DELETE .../sessions/<s>`). Chat state is cached in the browser per host+workspace+persona. The add-host modal carries network discovery; the mobile sidebar is a drawer.
- Dockerfile is now multi-stage: a throwaway node stage builds `web/dist`; the final image stays Python-only.
- `src-tauri/` — the Tauri 2 desktop shell moved in from `klanker-desktop`. Same `web/` frontend (`frontendDist: ../web/dist`), same Rust layer (instance sidecars, keyring secrets, tray, presence). Root `package.json` carries `desktop:dev` / `desktop:build`; `klanker-desktop` repo is superseded.

### Fixed
- `klanker chat` no longer crashes on inline `--system` prompt text: the stale-path guard only refuses path-like values (single line, <500 chars, missing file). Long inline prompts caused `OSError: File name too long` instead of reaching `runner.loop`.
- Dashboard: first message on a fresh host/workspace/persona bucket silently vanished — `handleSendMessage` returned early when no chat item existed. A chat is now minted on send, so a brand-new console just works.
- Dashboard jobs tab: the persona picker listed personas of the *config* workspace instead of the selected job workspace, leaving the select empty and Run job disabled. Personas are fetched per selected workspace; an inline create appears when a workspace has none.
- PWA service worker could serve a poisoned cached asset (0-rule stylesheet → unstyled app). `sw.js` is now `v3` with stale-while-revalidate for immutable `/assets/*`, so a bad entry self-heals on next load.
- Desktop shell loads the shared frontend in a frameless window: the header now declares `data-tauri-drag-region`, and service-worker registration is skipped inside Tauri (`__TAURI__` guard) so the app can't self-cache a stale bundle.
- `klanker workspace` subcommand was parsed as a prompt (`KNOWN_SUBCOMMANDS` missing `workspace`); multi-workspace hosts crashed `Host.from_env()`/sense paths — resolved with explicit host-dir resolution.

### Changed
- `.mailmap` maps legacy `Klix`/`Felix Kempf` author names to `Klix927` (no history rewrite; display only).

### Added
- `klanker persona list|add <id> [--workspace <id>] [--role ..] [--system-append ..]` — manages equal workspace-scoped personas (`<ws>/personas/<id>/persona.json`). Bad ids (paths, labels) are rejected.
- `klanker chat ... --persona <id>` — threads the persona into the spawned `runner.loop` (`--persona` argv + `AGENTS_PERSONA` in the child env). `klanker shell --persona` already reaches the relay `/v1/turn` body.
- `klanker persona inbox <id>`, `klanker persona task <id> <title>`, `klanker persona handoff <task> --to <id> [--from <id>] [--note ..]` — explicit task handoffs between equal personas; a `--from` mismatch is refused (no silent steals, no default-persona privilege). Backed by `agents_workspace.inbox` and the relay inbox routes.

### Fixed
- `test_stop_daemon_kills_pidfile_process` is platform-aware: POSIX
  `stop_daemon` signals the process group via `os.killpg`, it never calls
  `subprocess.run`/`taskkill`.

### Changed
- Docs (README, AGENTS.md, prompt/routine strings, `.env.example`) now name
  the Host > Workspace layout (`AGENTS_HOST_DIR`, `AGENTS_WORKSPACE=<id>`,
  `AGENTS_WORKDIR`, `<ws>/…`). Historic entries below document the old
  `~/.agents` layout and stay untouched.

### Added
- `tests/test_gate_workspaces.py`: P1 gate — two workspaces in one process and
  over real `serve_http` stay isolated (domains, env, memory/traces/relay
  state, members, tick iteration, serve legacy refusal, HTTP `/v1/turn`
  workspace routing + traversal 400).
- `scripts/gate-container.sh`: container variant of the gate.

### Changed
- Deploy scripts take every host-specific value via env/args: `NAS_HOST`,
  `NAS_PROJECT`, `REMOTE_REPO`, `PROJECT_DIRS`, `SEED_SRC`/`SEED_DST` —
  no personal defaults (registry, user@host, volume paths) remain.
- README/`RELAY_WEB_USER` example uses `web`; `.agents` memory files and
  generated metadata no longer carry absolute local paths.
- `klanker serve` refuses a legacy host layout and points at
  `agents-workspace migrate` instead of silently bridging.
- Container `entrypoint.sh` auto-migration (`AGENTS_AUTO_MIGRATE=1`) fails
  the entrypoint on migration errors instead of `|| true`.

### Changed
- Container host layout: `entrypoint.sh` exports only `AGENTS_HOST_DIR=/data/.agents` and creates `workspaces/`, `run/`, `cache/`, `keys/`, `logs/`. No process-global `AGENTS_WORKSPACE`, workdir, home/root aliases, or `AGENTS_*_DIR` domain overrides — every workspace owns its memory/traces/schedules. `AGENTS_AUTO_MIGRATE=1` runs `agents-workspace migrate` on boot (container only).
- `Dockerfile`: `RELAY_HOST`/`RELAY_PORT` instead of legacy `GATEWAY_HOST`/`GATEWAY_PORT`; no docs/memory/traces dirs in the image.
- `compose.nas.yaml` replaced by `compose.example.yaml` with `<placeholders>` — no personal values, no domain overrides.

### Changed
- `klanker serve` pid file moves from `~/.klanker/daemon.pid` to `<host>/run/serve.pid`; `stop`/`status` read the new path first and the legacy file once with a `DeprecationWarning`. Two hosts now keep independent pid files.
- `save_system_prompt` writes `<host>/run/klanker_prompt_<workspace-id>.txt` instead of `<workspace>/klanker_prompt.txt` — generated prompts are host artifacts and differ per workspace.

### Fixed
- POSIX `klanker stop`/`stop_daemon` now signals the daemon's whole process group (SIGTERM, SIGKILL after a 5s timeout) instead of only the leader pid — in-flight `runner.loop` children can no longer be orphaned.

### Added
- 'home' terms removed: dead `agents_home()` helper deleted, sense field `has_agents_home` -> `has_workspace`.
- `mcp_config_path()` matches the harness resolver contract: `<host>/mcp.json` (`AGENTS_MCP_CONFIG_FILE`; `AGENTS_MCP_CONFIG` deprecated alias), with `<ws>/mcp.json` as per-server overlay. REPL prefs move to `<host>/clients/shell/prefs.json` (legacy `<cwd>/.agents/repl/prefs.json` read once). Update-check cache under `<host>/cache/updates/`.
- `agents-workspace` is a hard dependency: one root resolves memory, rules, skills, modules, schedules, traces, routine runs, relay state, personas, identity, and config. `AGENTS_WORKSPACE_ROOT` is the canonical root; `AGENTS_HOME` stays readable as a legacy alias.
- Multi-workspace: `klanker serve` hosts the default workspace plus every workspace under `AGENTS_WORKSPACES_DIR`. `GET /v1/workspaces`, `POST /v1/workspaces {"label": ...}`, and a `"workspace"` field on `/v1/turn` and `/v1/stream`. `klanker routine add|say --workspace <ref>` pins a routine to a workspace; the ticker ticks every workspace.
- `agents-workspace` CLI: `info`, `path`, `init`, `migrate`, `list`, `create`.
- `compose.nas.yaml` + `scripts/nas-{deploy,sync}.ps1`, `publish-registry.ps1`, `nas-pull-latest.sh`: private-registry deploy flow (env-configured host) (build → save → scp → NAS-side load/push → `pull-latest.sh` recreate). Container listens on 8000, host maps 8787 — the port klanker-desktop discovery probes first.
- `scripts/nas-seed.py`: one-time NAS seed — inherits `.agents` (memory/docs/rules/skills/traces/identity, missing files only) from the assistant project, writes a filtered `.env` (keeps `TELEGRAM_*` — klanker takes over the bot on cutover, replacing the assistant), and ingests `assistant.db` `messages` as `origin:"ingested"` agents-traces `message` events into daily JSONL.

### Changed
- `--workspace <id>` now selects the data workspace (`AGENTS_WORKSPACE=<id>`); the new `--workdir <dir>` flag carries the old directory meaning (`AGENTS_WORKDIR`, plus `AGENTS_WORKSPACE_LOCK=1`). A directory passed to `--workspace` still works for one release with a deprecation warning. `klanker routine add|say --workspace` takes a workspace id. A chat turn without `--workdir` runs in the current directory.
- Module overlay is per-workspace: `klanker serve` installs bundled modules into each workspace's `modules/` and turns receive `AGENTS_MODULES_DIR` via `ws.env()`. `publish_modules_dir` and the process-global `KLANKER_CHANNEL` default under `serve` are removed — `klanker.turn` derives its module dir and channel per turn.
- `nucleus.run_turn` accepts `workspace=` and `workdir=` and spawns the child with the explicit `ws.env()` instead of inherited process state.
- `--workspace` now also sets `AGENTS_WORKSPACE_LOCK=1`, so pointing a turn at a repo confines it to that repo. A server that only sets `AGENTS_WORKSPACE_DIR` keeps its previous reach. It sets `AGENTS_WORKDIR` (and the legacy `AGENTS_WORKSPACE_DIR`).
- Routine ticker ticks each workspace with an explicit `tick(workspace=ws)` (requires agents-harness >= the workspace-aware tick). The process env is no longer mutated per workspace, so a concurrent turn on another workspace can never see ticked paths. Routine turns spawn with `ws.env()`; the handler accepts `workspace_obj` injected by the harness scheduler. `save_system_prompt` and `record_routine_run` accept `workspace=...`.
- Dockerfile installs `agents-workspace` from git before the rest of the suite; `CACHE_BUST=3`.

### Fixed
- Dockerfile ran `useradd` twice; the second invocation failed the build.
- `compose.nas.yaml` starts the container as root (`user: "0"`) so `entrypoint.sh` can chown the bind-mounted `/data` before dropping to the `klanker` user — otherwise mkdir fails and the container restart-loops.

### Added
- `--workspace PATH` on `klanker` (REPL), `klanker chat`, and `klanker prompt`. It resolves the path, requires an existing directory (exit 2 otherwise), and sets `AGENTS_WORKSPACE_DIR` for this process and the spawned `runner.loop`.
- System prompt: file edits use `mcp.terminal.edit` for existing files and `mcp.terminal.write` for new ones, never `mcp.terminal.run`. A git workspace adds a coding block with the repo path, the root `AGENTS.md`, the read → edit → test flow, and no `git push`.
- Root `AGENTS.md` for coding agents: role, stack, commands, and the layering rule (no harness internals, suite via CLIs).
- `klanker routine say "<sentence>"` creates a routine from one sentence plus `--at` (`+10m`) or `--cron`. `pause` and `resume` keep that job and stop it from firing; `list` shows `paused`.
- Finished routine runs (including `NO_UPDATE` and failures) are recorded under `routine-runs` (`index.jsonl` and one markdown file per run) so a later turn can find scheduled output that was never added to memory.
- `klanker evidence --from YYYY-MM-DD --to YYYY-MM-DD` lists routine-run and workspace files for every day in the range. Memory and traces stay separate tool checks.
- System prompt rules: name each source checked and keep a miss distinct from non-existence; cover every day of a requested range; do read-only investigation without asking; retrieve truncated text before summarizing; claim a side effect only after a successful tool call in that turn.
- Routine-run files are replaced atomically. Retention keeps the newest 2000 runs from the last 90 days (`AGENTS_ROUTINE_RUNS_KEEP_COUNT`, `AGENTS_ROUTINE_RUNS_KEEP_DAYS`).
- `klanker.turn` registers `agents-traces` `read_content` as the harness content backend when traces is installed, and registers the evidence side-effect check as the harness final check. A memory save counts only with `agents_memory.write_receipt.v1`.
- Generated tool manifests honor declared `side_effects`. Read-only terminal verbs (`list`, `read`, `grep`, `stat`) stay non-mutating when the package says so.

### Changed
- The system prompt sends clipped trace text to `read_content` and workspace reads to `mcp.terminal.list|read|grep|stat` instead of a shell or a permission ask.
- The evidence policy names `mcp.terminal.edit` and `mcp.terminal.write` beside the read-only verbs. Mutating file edits need an approval only when the host sets `AGENTS_APPROVAL_MODE` to `ask` or `strict`.

### Fixed
- On Windows, `klanker serve` starts its help-json probes without opening a console window.
- README no longer lists `agents-docs` as an integrated package. It is not a dependency.
- `klanker.turn` refuses a `--system` that is not a readable file. `runner.loop` would otherwise keep the path string as the system prompt.
- The running-daemon warning about `AGENTS_WORKSPACE_DIR` fires only when `--workspace` was passed, not when the variable happens to be exported.
- The `repl` extra depends on `agents-relay>=0.1.1` instead of a git URL. A direct reference cannot be resolved from an index and does not belong in published metadata.

## [0.2.1] - 2026-10-21

### Removed
- Removed deprecated `suite` optional extra and all references to suite / monorepo. Use individual feelers or `klanker[all]`.

## [0.2.0] - 2026-10-21

### Added
- `agents-sync>=0.1.0` integrated as fixed core dependency and autonomous sensing feeler.
- Autonomous self-equipping and direct execution directives in dynamic system prompt (`prompt.py`). Klanker immediately installs missing packages via `mcp.terminal` using `{caps.python_executable} -m pip install <pkg>` instead of passively instructing users to run pip commands.
- `python_executable` field recorded in `HostCapabilities` and dynamically probed via `probe_host()`.
- Dynamic capability re-probing (`self.caps = probe_host()`) on each conversational turn in `Nucleus.run_turn()`.

### Changed
- `agents-docs` transitioned from core dependencies to optional extras (`klanker[docs]`), keeping the default installation lightweight.
- Docker build configuration sets default `SUITE_REF=dev` on dev branch.
- `klanker serve` no longer sets `AGENTS_APPROVAL_MODE=ask` or `AGENTS_APPROVAL_CMD`. Unset mode stays ungated. Opt in with `AGENTS_APPROVAL_MODE=ask` or `strict`; serve then fills the default approve command when `AGENTS_APPROVAL_CMD` is unset.
- `klanker serve` sets `LOOP_CMD` using `sys.executable` to prevent Python interpreter mismatches.

## [0.1.0] - 2026-10-06

### Added
- Hard rules from agents-memory appear in the harness system prefix (`<memory_rules>`); the Klanker prompt notes that block. Cordis memory tools are unchanged.
- In-process schedule ticker in `klanker serve` (60s, `KLANKER_TICK=0` disables) with `.tick.lock`, plus `klanker routine add|list|remove|run`. Routines run a full turn in `routine:<name>` and drop `NO_UPDATE` replies.
- `mcp.schedule.add` prompt mode (routine) beside fixed-text reminders.
- Startup overlay generation from suite `--help-json`, with read/mutate classification. Hand-written manifests win. `agents-browser` is installed in the image; keys stay read-only unless `KLANKER_KEYS_WRITE=1`.
- `klanker sense` reports `~/.agents/mcp.json` servers and `~/.agents/skills`. Example config at `examples/mcp.json`.
- Telegram serve defaults `AGENTS_APPROVAL_MODE=ask` and `AGENTS_APPROVAL_CMD` for `agents-relay approve`.
- Auto-derive Git user identity and email via `git_identity` module from GitHub API or environment, setting up `/data/.gitconfig` and credentials with secure file permissions.
- Configurable Dockerfile build arguments (`HARNESS_REF`, `RELAY_REF`, `MEMORY_REF`, `TRACES_REF`, `DOCS_REF`, `TERMINAL_REF`, `CALENDAR_REF`, `BROWSER_REF`) defaulting to `dev` to allow building from custom feature branches or tags.
- `klanker audit` CLI subcommand to run integrity verification and replay analysis via `agents-traces`.
- `--seal` CLI flag on `klanker chat` and REPL to forward cryptographic turn sealing to `runner.loop`.
- System prompt section on Observability, Integrity & Sealing guiding Klanker to use `mcp.traces.audit` and `mcp.traces.seal`.
- CLI (and MCP, when present) check PyPI at most once per day for a newer release and print one stderr / tool-response line (`uv tool upgrade …`). Disabled with `AGENTS_NO_UPDATE_CHECK=1` or when `CI` is set; offline/timeout stays silent.

### Changed
- Requires `agents-docs>=0.45.0`, `agents-terminal>=0.0.5`, and `agents-browser>=0.45.0` (optional browser extra).
- System prompt uses the package version, describes approvals and untrusted tool data, and no longer says to execute mutating tools directly.
- `mcp.schedule.add` sets `approval_ask: false`. The ticker runs each `tick()` on a worker thread. One-shot routines delete their `.json.last` and `.lock` sidecars.
- Routines and reminders store channel and user. Relay delivers Telegram chat ids; other channels, including HTTP `anonymous`, stay local.
- Ask-mode approvals apply when an approver is configured, not only while Telegram is polling.
- Telegram polling refuses to start without `TELEGRAM_ALLOWED_CHAT_IDS` unless `KLANKER_TELEGRAM_OPEN=1`.
- Docker socket access uses the socket group instead of mode `666`. Skills directory is created on the data volume.
- Ground system prompt in Local Agent Memory terminology, document file_id parameters for mcp.memory.read, and explicitly forbid tool-failure content hallucination.
- Requires `agents-harness[mcp]>=0.1.0`, `agents-relay>=0.1.0`, `agents-memory>=1.2.0`, `agents-traces>=0.1.0`, `agents-calendar>=0.1.0`, `agents-docs>=0.45.0`, and `agents-terminal>=0.0.5`. The Docker image builds from `main` by default instead of `dev`; `SUITE_REF` and the per-package `*_REF` build args override it.

### Removed
- Unused `morph.py` schedule synthesizer.
- Stale `klanker[memory]` extra from the system prompt (memory is a core dependency).

### Fixed
- `save_system_prompt` respects `AGENTS_HOME` (same as the rest of the suite) instead of the unused `AGENTS_DIR`.
- Set `AGENTS_MODULES_DIR` so harness loads overlay modules (including `mcp.schedule.add`). Skip Klanker's `.tick.lock` when harness locks `tick.lock` inside `tick()`.
- `KLANKER_TELEGRAM_OPEN=1` sets `AGENTS_RELAY_ALLOW_ANYONE=1`. Routine delivery passes `allow_anyone`.
- `klanker routine add` defaults the timezone from the harness / `AGENTS_TIMEZONE` / `TZ`. Routine turn timeout sits under the job timeout.
- Routine default timeout covers the harness approval wait plus 330 seconds (645 with the default approver) instead of 300, which was shorter than the 315-second approval wait. `mcp.schedule.add` routines without a timeout get the same default.
- `klanker sense` expands `${VAR}` in MCP config before probing. Image installs `agents-harness[mcp]` and accepts `CACHE_BUST` / `SUITE_REF`.
- Clean up plaintext token `insteadOf` configs from `.gitconfig` in favor of secure `credential.helper store` with 0600 file permissions.
- Forward `SIGTERM` and OS signals cleanly in `entrypoint.sh` using `setpriv` instead of `su`, preventing dual-polling 409 conflict errors on container restart.

## [0.0.2] - 2026-09-27

### Added
- Cordis modules `mcp.calendar.list|add|update|delete|calendars` (calendar is core, not an extra).
- Forward `agents-terminal` as core suite module and preserve container environment variables across `su` in `entrypoint.sh`.
- Auto-configure git authentication and `/data/.git-credentials` from `GITHUB_TOKEN` / `GH_TOKEN` on startup.
- Telegram reminders: `mcp.schedule.add` overlay writes a one-shot verb that calls `agents-relay send` instead of an LLM turn. Host must tick `python -m runner.schedule tick`.
- Explicit workspace filesystem grounding (`/data/workspace` or `~/.agents/workspace`) and inbox directory initialization in `entrypoint.sh`.

### Changed
- CI runs only on pull requests to `main`.
- PR-only CI added (ubuntu-latest `pytest` on pull requests to `main`/`dev`). Feature-merge notifications on squash into `dev`. No publish pipeline.
- `agents-calendar` is a core dependency (same as terminal/memory). Extra `[calendar]` stays as an install alias. VPS/container uses Coolify env `CALDAV_*`.
- System prompt treats the clock as the calendar (weekday + local date) and drops the slimemold greeting.
- System prompt instructs autonomous multi-step tool execution without early turn stops on partial outputs.
- Telegram replies: human prose (no CLI status / ASCII boxes / checkmark glyphs). `mcp.memory.add` is documented as `fact`, not `text`.
- Product copy drops the slimemold analogy. Klanker is an adaptive agent distribution on the suite.
- System prompt instructs proactive memory persistence for scheduled briefings and recommendations via `mcp.memory.add`.

## [0.0.1] - 2026-09-05

### Added
- Initial setup and alignment with Autonomous GitHub Standard.
- Universal, adaptive AI agent shell and terminal companion.

[Unreleased]: https://github.com/Lolaplex/klanker/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/Lolaplex/klanker/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Lolaplex/klanker/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Lolaplex/klanker/compare/v0.0.2...v0.1.0
[0.0.2]: https://github.com/Lolaplex/klanker/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/Lolaplex/klanker/releases/tag/v0.0.1

### Fixed

- Per-instance provider selections of real host manifests (`acp.cursor`,
  `openai.default`, `scripted.tool`, …) were silently dropped: the send path
  gated on the UI provider taxonomy, which maps unknown names to "inherit".
  The raw manifest name is now sent; ""/"inherit" still means host default.
- The web app no longer shows desktop-local settings (default workdir, the
  Echo/LM Studio/OpenRouter fallback tri-toggle, LM Studio base URL) — they
  only exist for the managed local serve in the desktop build.
- A turn still running on another device/channel now shows the thinking
  indicator instead of looking idle: the session sync reads the newest trace
  event type, not just completed replies.

### Changed

- The "Echo" fallback provider is labelled "Echo (test)" — it is the scripted
  replay provider, not the env-configured default. The instance provider
  picker labels its empty choice "host default (env)" and only offers
  "inherit app setting" on desktop.

### Removed

- "publish this host" in Add Instance. Hosts now announce themselves: the
  relay self-publishes a signed road declaration at serve start when
  `AGENTS_PRESENCE_LABEL`/`KEY`/`ADDR` are set (agents-relay dev 2d4d23b).
  Signed-offers discovery stays as the read side.

### Changed

- Discovery scans now run server-side too: on the web surface the rescan
  button asks the serving relay (`GET /v1/discover`, agents-relay dev
  656e9db) instead of returning nothing. Desktop keeps the native probe.

### Removed

- Signed presence offers (list, publish UI, types). Remotes mount by URL;
  same-network hosts come from the health-probe scan. The shared
  road-declaration registry had no consumer.
