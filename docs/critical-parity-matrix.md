# Critical parity matrix — P6 cutover gate (megaplan §11.4)

> **Archived.** The `apps/web-shell` surface was retired as a rejected
> experiment (epic `klankerd-abi-empty-shell`, kept on that branch as
> frozen archaeology). This document is the record of the cutover gate
> that was never asked to accept; the verb-level evidence pointers it
> cites (kernel tests, transcripts) remain live.

**Scope:** the §11.4 critical-parity cells — parity between the legacy React
app (`apps/web`, served at `/legacy/*` or under `KLANKER_WEB_SHELL=legacy`)
and the new shell (`apps/web-shell`, default at `/` and `/next/*`) plus the
desktop projection. This is the **cutover acceptance matrix**, not the
verb-level conformance battery — that lives in
[`abi-conformance-matrix.md`](abi-conformance-matrix.md) (generated;
`tests/abi/matrix_report.py`).

**Cell vocabulary** (aligned with the A6 matrix): `pass` = evidence pointer
measured; `partial` = real but deliberately narrower than the legacy
surface, reason named; `missing` = declared absent, reason named;
`forbidden` = intentionally denied; `unmeasured` = bound but not exercised
in this env; `manual-oracle` = cannot be verified headless, checklist row
below is the oracle. A cell may not be silently green.

Pinned: `klanker` @ branch `epic/klankerd-abi-empty-shell` (P6 worktree),
pytest baseline **913 passed / 1 pre-existing env failure**
(`test_w31_notifications.py::test_start_ticker_registers_schedule_failure_handler`
— `runner.schedule.register_failure_handler` absent in the installed
agents-harness; unrelated to P6), `cargo test --lib` **99/0**,
`node --check`/`node --test` green (see gates section).

---

## Cell matrix

| §11.4 cell | status | evidence | honest caveat |
|---|---|---|---|
| sessions / chat / stream / cancel | **pass** (wire) | `tests/test_legacy_kernel_turns.py` (kernel-backed turn lifecycle, bidirectional cancel: `test_abi_cancel_cancels_legacy_chat_submitted_turn`, `test_legacy_chat_stop_cancels_abi_submitted_kernel_turn`, `test_legacy_stream_disconnect_cancels_kernel_turn`); `tests/abi/transcripts/turn-lifecycle.jsonl`, `turn-cancel.jsonl`, `stream-baseline-delta.jsonl`, `stream-gap-replace.jsonl` across all three conformance backends (`test_abi_matrix.py`); surface consumes `turn.submit`/`turn.cancel`+`AbiStream` in `apps/web-shell/chat.js` | DOM-level rendering (composer, tool cards, end-follow) has no browser driver in this env — see manual-oracle §M1 |
| branching (session fork) | **pass** (wire, legacy projection) | `apps/web-shell/chat.js` `forkSession` → `POST /v1/klanker/sessions/fork` (route-inventory classified stand-in for the planned `session.fork` pack verb); fork semantics covered by `tests/test_web_shell_p4.py::test_session_list_and_memory_recall_smoke` + kernel `session.fork` in `pack-verbs.jsonl` | Rides the legacy projection route, not a `turn.*`/`session.*` verb — declared, not greenwashed |
| workspace switching | **partial** | `apps/web-shell/workshop.js` renders ALL workspaces as plates (`workshop.snapshot` → `state.workspaces`); `tests/test_web_shell_p5.py::test_workshop_snapshot_over_web_cookie`, `test_map_roundtrip_over_web_cookie` | Chat/ctl surfaces are **serve-pinned** to `AGENTS_WORKSPACE` (`shell.js` boot); `?ws=` mismatch is reported on the status line, never silently followed (launch.js). Cross-workspace tab scoping waits on the deferred `workspace.*` pack (abi-conformance-matrix `deferred`) |
| onboarding / provider config | **pass** | `apps/web-shell/onboarding.js` over `onboarding.get|apply|providers`; `tests/test_web_shell_p4.py::test_onboarding_roundtrip`, `test_onboarding_providers_names_and_booleans_only` (names+booleans only — no secret disclosure) | — |
| approvals UX | **pass** | `apps/web-shell/inbox.js` (approvals + notifications inbox) over `approval.list|get|respond`; `tests/test_web_shell_p4.py::test_approval_roundtrip_over_web_cookie`, `test_approval_list_filters_to_workspace`; `tests/abi/transcripts/approval-roundtrip.jsonl` | — |
| keyring / secrets status | **pass** | `apps/web-shell/ctl.js` secrets surface: `secret.set|delete` + `keyring.list` names-only; `tests/test_web_shell_p4.py::test_secret_set_then_keyring_lists_names_only`, `test_secret_get_is_declared_forbidden`; desktop `secret_status`/`secret_set`/`secret_delete` IPC in `lib.rs` (abi/v1 §3.4 — no `secret_get` in webview) | `secret.get` is **forbidden** by design — no read-back verb exists |
| plugin install / enable / disable (Tier 0/1/2) | **pass** | `plugin.install|enable|disable|uninstall` kernel verbs + PluginHost in `apps/web-shell/plugins.js`; `tests/test_kernel_wave_p2c.py` (`test_l0_lifecycle_delta_sequence_and_residue`, `test_l1_install_roundtrip_manifest_render_and_dist`, `test_plugin_t2_state_scope_fail_closed`, `test_plugin_t2_synced_store_requires_a_grant_it_cannot_hold`, `test_plugin_t1_same_state_scope_rules`); transcripts `plugin-lifecycle.jsonl`, `plugin-l1-gate.jsonl`, `host-rpc-plugin-grant.jsonl`, `pack-verbs-plugin-grants.jsonl`; `scripts/proof-web-shell-p2c.py` browser teardown proof (DOM/CSS/listener reversibility) | Tier-2 iframe sandbox proof exists (`appbridge.js` + P2c tests); the proof script needs an agent-browser driver to re-run |
| quick-ask overlay | **manual-oracle** | Rust mechanics tested: `cargo test --lib` (`overlay::tests::*`, `quick_ask::tests::*`, `host_rpc::tests::overlay_providers_answer_unavailable_without_app_context`); overlay document `apps/web-shell/overlay.html|overlay.js|dumbo-prompt.js`; `host.overlay.show|hide|toggle|query` providers registered in `host_rpc.rs` | The global-hotkey → prewarmed-overlay → selection-capture → streamed-turn → hide/reopen loop requires a live Windows desktop — §M2 checklist |
| voice paths declared | **pass** (declared-honest) | `apps/web-shell/voice.js`: `voice.status` matrix, `voice.transcribe` (blob upload → transcribe), `voice.synthesize` (base64 mp3); `tests/test_web_shell_p4.py::test_voice_status_reports_missing_provider_honestly`, `test_voice_verbs_described_missing_without_groq` | `voice.duplex` declared **missing** over abi/v1 (SSE cannot carry mic upstream); transcribe/synthesize resolve `missing` without `GROQ_API_KEY` — declared absence, not a dead button |
| workshop home | **pass** | `apps/web-shell/workshop.js` (plates, host docks, map canvas, arrival mat, drag-to-dock, coachmark, board wall); `workshop.snapshot|hosts|map.get|map.set|map.remove` + `presence`/`workshop` topics; `tests/test_web_shell_p5.py` (snapshot, map roundtrip, SSE baseline→delta, board stub e2e, `test_board_mediation_end_to_end_bearer_never_on_wire`, pin datoms); transcripts `workshop-verbs.jsonl`, `stream-workshop*.jsonl`, `workshop-plugin-grants.jsonl` | `default_host` lands via legacy `PATCH /v1/workspaces/<id>` projection (workspace.* declared-only); node unit coverage `tests/workshop.test.mjs` |
| update / serve lifecycle | **pass** (serve) + **manual-oracle** (desktop updater) | serve boot: `tests/test_w30_serve_boot.py` (early `/health` warming→ready); serve state/pid in `daemon.py`; `serve_status|serve_ensure_local|serve_restart|serve_stop|serve_adopt` Rust commands + `serve::tests::*` (port reclaim, host-id guard, hub-mode restart, python resolution); update notice `updates.py` + `tests/test_updates.py`; suite upgrade `suite_update.py` + `tests/test_suite_update.py` | Tauri `updater.rs` (GitHub Releases check/install) has no unit tests — its end-to-end leg is a signed-release download: §M3 checklist |
| shell default flip + rollback | **pass** | `tests/test_web_next_serving.py::test_default_serves_next_at_root` (unset→next, `next`→next, `legacy`→legacy, delenv→next), `test_default_falls_back_to_legacy_when_next_absent`, `/legacy/*` mount + relay-parity/jail tests; `cargo test --lib` `next_shell::tests::*` | — |
| `klanker://` deep links | **pass** (routing) + **unmeasured** (OS registration) | `deep_link.rs`: `route_target` unit tests (surface routes, param forwarding, both origins, foreign-scheme/unknown-surface drops); single-instance argv forwarding + `on_open_url` + `get_current` wired in `lib.rs`; `plugins.deep-link.desktop.schemes=["klanker"]` in `tauri.conf.json`; `register_all()` asserts the scheme at runtime | End-to-end OS activation (`klanker://chat` clicked in Explorer) is a Windows-shell behavior: §M4 checklist |

---

## Manual-oracle checklist

`manual-oracle` cells name a check a human can run; none block the flip —
each has a measured headless leg above.

- **§M1 — chat DOM leg (browser):** open `klanker serve`'s printed `?token=`
  URL → `/` lands on the new shell → Chat tab streams a turn, cancel button
  settles the turn (`cancelled`), session fork produces a new session id.
  Rollback check: restart with `KLANKER_WEB_SHELL=legacy` → `/` is the React
  app; `/next/` still serves the new shell; `/legacy/` still serves React.
- **§M2 — quick-ask overlay (Windows GUI):** Alt+Space (or configured
  hotkey) → overlay appears in the upper third with pre-focus selection
  capture → prompt streams a turn → Esc/hotkey hides → reopen preserves
  state; `watchdog_status` shows the overlay webview alive. Source seam:
  `overlay.rs`, `quick_ask.rs`, `dumbo-prompt.js`.
- **§M3 — desktop updater:** `check_for_updates` → `install_update` against
  a real `latest.json` release (signed artifacts) — requires a published
  release and the packaged app; untestable in `cargo test --lib`.
- **§M4 — `klanker://` OS activation:** with the packaged or
  `register_all()`-registered app, `start klanker://workshop` → existing
  instance's main window navigates to `/next/#/workshop`;
  `klanker://chat?session=<id>` opens Chat on that session; a second
  invocation forwards through single-instance (no second process). Cold
  start via `get_current()` routes identically.

---

## Deferrals carried into P6 (named, not hidden)

- **`workspace.*` pack** — declared-only (rev1-review); workspace CRUD in
  the new shell rides legacy projections until its wave.
- **`host.hotkey.*` / `host.notification.*` / `host.media.*`** — spec §9
  declared families; no providers ship (deferred @P3+).
- **`voice.duplex`** — `missing` forever over SSE v1 (spec §6 voice row).
- **`secret.get`** — `forbidden`; no read-back verb exists, ever.
- **`mcp` inbound surface** — no abi/v1 MCP projection exists (planned
  binding, megaplan §4.9).
- **Browser-driver DOM tests** — no Playwright-class driver in this env;
  DOM-level cells are `manual-oracle` by §M1–M4, never `pass`.
- **React tree deletion** — explicitly out of scope (megaplan §11.5:
  separate maintainer-approved step). `apps/web` is untouched.
