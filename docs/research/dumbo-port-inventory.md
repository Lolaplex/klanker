Subagent agent_id=56e01a47 completed successfully:

# Dumbo desktop inventory for klanker waves A3/P3

Read-only inventory completed. **No files were modified.**

The checkout exists at:

`~/repos/dumbo`

Unless otherwise stated, paths below are relative to that root.

---

## 0. High-level shape

Dumbo is a Windows-first Tauri 2/Svelte 5 application:

- Rust host: `src-tauri/src/`
  - `overlay.rs` — windows, tray, positioning, hotkeys.
  - `selection.rs` — UIA selection/document capture, clipboard-copy fallback, keyboard injection helpers.
  - `watchdog.rs` — WebView heartbeat/resume/restart failsafe.
  - `stt.rs` — microphone capture, Groq Whisper transcription/refinement, text injection.
  - `tts.rs` — provider synthesis, playback, global read-aloud triggers.
  - `chat.rs` — LLM streaming client.
  - `providers.rs`, `settings.rs`, `history.rs` — provider/secrets/config/history persistence.
  - `server.rs` — loopback voice bridge.
  - `updater.rs` — Tauri updater wrapper.
- Frontend: SvelteKit SPA in `src/`
  - One compiled SPA is multiplexed by Tauri window label into overlay/settings/tray/splash.
- Main startup wiring: `src-tauri/src/lib.rs:15-115`.
- Current version is `0.45.0` in `src-tauri/Cargo.toml:1-4`, `src-tauri/tauri.conf.json:3-5`, and `package.json:1-4`.

Important architectural fact: the CSP deliberately prevents the webview from making ordinary remote network calls; provider traffic is done in Rust. CSP is at `src-tauri/tauri.conf.json:50-52`.

---

# 1. `overlay.rs` — windows, positioning, tray, hotkeys

File: `src-tauri/src/overlay.rs`

## 1.1 Window labels and dimensions

Constants:

- `OVERLAY_LABEL = "quick-ask"` — `overlay.rs:10`
- `SETTINGS_LABEL = "settings"` — `overlay.rs:11`
- `TRAY_MENU_LABEL = "tray-menu"` — `overlay.rs:12`
- `SPLASH_LABEL = "splash"` — `overlay.rs:13`
- overlay width `728`, minimum height `108` — `overlay.rs:14-15`
- tray menu logical base size `236x176`, gap `8` — `overlay.rs:16-18`

Static Tauri window definitions:

- `quick-ask`:
  - `/`, `728x108`
  - non-resizable, frameless, transparent, transparent background
  - always-on-top, skip taskbar, invisible, unfocused, no shadow
  - `src-tauri/tauri.conf.json:15-32`
- `settings`:
  - `/`, `720x760`, min `520x480`
  - frameless, transparent, invisible, initially unfocused, centered
  - **not** always-on-top and **not** skipped from taskbar
  - `src-tauri/tauri.conf.json:33-48`

Subtle routing detail: the static `settings` window is configured with URL `/`, not `/settings` (`tauri.conf.json:36`). `ensure_settings_window()` would use `/settings` only if it had to create the window later (`overlay.rs:640`). In practice the window normally already exists, so all surfaces load `/` and the frontend switches by window label.

## 1.2 Pre-warm/show/hide lifecycle

Startup sequence in `src-tauri/src/lib.rs:91-110`:

1. Prepare config dir.
2. Create tray icon.
3. Harden overlay HWND.
4. Install blur-hide handler.
5. Ensure settings window exists.
6. Attach settings close lifecycle.
7. Ensure tray menu exists.
8. Show splash.
9. Initialize providers/history/TTS.
10. Start loopback bridge.
11. Apply autostart and register hotkeys.
12. Start watchdog.

Relevant lines: `lib.rs:93-110`.

Pre-warming behavior:

- `quick-ask` and `settings` are declared in `tauri.conf.json` and exist hidden from app startup.
- `ensure_settings_window()` returns the pre-existing settings window if present — `overlay.rs:633-635`.
- `ensure_tray_menu()` creates the tray menu hidden if absent — `overlay.rs:656-676`; startup calls it at `lib.rs:99`.
- Therefore overlay, settings, and tray menu are warm hidden webviews rather than being recreated per use.
- `splash` is the exception: it is dynamically created visible at startup and closes itself from the frontend.

Overlay show path:

```rust
present_overlay()
  -> wait_modifiers_released()
  -> selection::capture_context()
  -> show_overlay_window()
  -> emit("overlay-ready", ctx)
```

Exact implementation: `overlay.rs:336-343`.

`show_overlay_window()`:

- consults `watchdog::allow_show()` first — `overlay.rs:319-322`
- positions window before showing — `overlay.rs:324`
- calls `show()` then `set_focus()` — `overlay.rs:325-326`

`hide_overlay()`:

- hides the window
- emits `overlay-hidden`
- `overlay.rs:330-334`

`on_hotkey()` toggles visible/hidden — `overlay.rs:346-352`.

Frontend reaction to hide:

- `OverlayAsk.svelte` records `hiddenAt`, clears transient error, and schedules state expiry — `src/lib/OverlayAsk.svelte:656-660`.
- live draft/session is kept for `SESSION_TTL_MS = 60_000` — `OverlayAsk.svelte:53-54`, `167-185`.
- if still streaming, expiry is deferred — `OverlayAsk.svelte:175`, `180`.

Settings lifecycle:

- close requests are intercepted and converted to hide, not destroy — `overlay.rs:584-591`.
- `open_settings`:
  - checks watchdog
  - hides overlay
  - unminimizes/shows/focuses settings
  - emits `settings-opened`
  - sets `OPENING_SETTINGS` for 400 ms so overlay blur logic does not race it
  - `overlay.rs:842-859`

Tray menu lifecycle:

- close requests are also intercepted and converted to hide — `overlay.rs:688-693`.
- blur hides the menu except while `TRAY_MENU_OPENING` is set — `overlay.rs:679-687`.
- if `show()` fails, the code destroys and recreates the tray menu window, positions it, shows and focuses it — `overlay.rs:764-770`.

Splash:

- native creation: `overlay.rs:600-631`
- transparent/frameless/always-on-top/skip-taskbar/unfocused/non-resizable/no shadow.
- centered using monitor scale/work area.
- frontend closes the window after 2 seconds — `src/lib/Splash.svelte:6-17`.
- comment in Rust says “1.5s animation” (`overlay.rs:600-601`) but actual frontend timer is 2 seconds (`Splash.svelte:16`) and CSS animation duration is also 2 seconds (`Splash.svelte:42`).

## 1.3 Positioning, multi-monitor and DPI behavior

Core helpers:

- `axis_pos()` / `axis_frac()` map a window position to normalized fractions inside a monitor work area — `overlay.rs:56-67`.
- `overlay_size_px()` reads physical outer size, falling back to logical constants times monitor scale — `overlay.rs:69-76`.
- monitor selection:
  - current/primary fallback — `overlay.rs:78-84`
  - remembered monitor origin matching — `overlay.rs:86-97`
  - cursor monitor — `overlay.rs:99-105`

`position_overlay()`:

- loads settings
- if anchored, tries to find the monitor whose work-area origin matches `overlay_last_x/overlay_last_y`
- otherwise/fallback uses cursor monitor
- default fraction is centered `(0.5, 0.5)`
- `overlay.rs:242-261`

Physical positioning:

- `set_overlay_pos()` rounds to physical pixels and calls `set_position(PhysicalPosition)` — `overlay.rs:155-168`.
- programmatic moves set `POSITIONING` for ~80 ms so `WindowEvent::Moved` is not mistaken for user dragging — `overlay.rs:155-166`.
- `place_on_monitor()` multiplies positions/sizes using `monitor.scale_factor()` and work-area geometry — `overlay.rs:170-182`.

Resize clamping:

- `set_overlay_height` clamps height to `108..=640`, resets logical width to `728`, then clamps the window inside its work area — `overlay.rs:819-827`.
- frontend reports actual rendered root height through `setOverlayHeight()` — `src/lib/OverlayAsk.svelte:86-89`; a `ResizeObserver` continually refreshes it at `OverlayAsk.svelte:746-751`.

Drag persistence:

- movement events mark `OVERLAY_DRAGGING` and `DRAG_MOVED`, then debounce completion for 180 ms — `overlay.rs:233-240`.
- `persist_overlay_anchor_from_window()` computes normalized x/y fractions and monitor origin, then settings-patches:
  - `overlay_anchored`
  - `overlay_fx`
  - `overlay_fy`
  - `overlay_last_x`
  - `overlay_last_y`
  - `overlay.rs:107-153`
- updates smaller than `0.002` in both fractions on the same monitor are skipped — `overlay.rs:136-144`.
- drag completion refocuses the overlay — `overlay.rs:207-219`.
- `begin_overlay_drag` sets drag state and a 2.5 s failsafe; `end_overlay_drag` finishes immediately — `overlay.rs:829-840`.
- frontend uses `data-tauri-drag-region` plus pointerdown/up calls — `src/lib/OverlayAsk.svelte:775-788`.

Positioning quirks worth preserving or deliberately redesigning:

- Monitor identity is only the work-area origin, not a stable monitor UUID.
- The probe point is origin + 8 px — `overlay.rs:87-89`.
- Negative-origin monitors are explicitly tested — `overlay.rs:943-949`.
- The positioning math is physical-pixel based, while `set_size` uses logical size. This mixed logical/physical model is intentional but easy to break in a port.

## 1.4 Windows-specific hardening

### Present

`wait_modifiers_released()` — `overlay.rs:263-286`:

- Windows-only.
- Polls `GetAsyncKeyState` every 10 ms, up to 80 iterations (~800 ms).
- waits for Ctrl/Alt/Space/left Win/right Win to be released.
- purpose documented at `overlay.rs:263-264`: otherwise the next typed letter after Alt+Space becomes an Alt mnemonic, causing a beep/swallowed character.

Raw Win32 declarations are in `win_user` — `overlay.rs:288-296`.

`harden_overlay_hwnd()` — `overlay.rs:298-317`:

- Windows-only.
- uses `GetWindowLongPtrW`/`SetWindowLongPtrW`
- clears `WS_SYSMENU` from `GWL_STYLE`
- rationale: frameless windows still have a system menu; Alt+Space/Alt+letter beeps — comment `overlay.rs:298`.

Frontend additional workaround:

- `OverlayAsk.svelte:onCaptureKey()` intercepts Alt-modified printable keys in capture phase and inserts the character manually — `src/lib/OverlayAsk.svelte:557-573`.

### Not present

Important negative findings for the port:

- No explicit `WS_EX_NOACTIVATE`.
- No explicit `WS_EX_TOOLWINDOW` manipulation.
- No explicit `WS_EX_TRANSPARENT` click-through behavior.
- No manual `WS_EX_TOPMOST`; topmost behavior is only Tauri `always_on_top`/`alwaysOnTop`.
- No use of `SetWindowPos`, `HWND_TOPMOST`, `BringWindowToTop`, or z-order reordering beyond Tauri always-on-top.
- No `LockSetForegroundWindow`/`AllowSetForegroundWindow`/foreground-stealing workaround.
- Overlay/settings/tray initially use `focus:false`, but showing them deliberately calls `set_focus()`.
- No explicit DPI-awareness setup in app code. DPI correctness relies on Tauri monitor scale/work-area APIs and the installer manifest.

Installer DPI declaration:

- `ManifestDPIAware true`
- `ManifestDPIAwareness PerMonitorV2`
- `src-tauri/installer.nsi:1-7`

## 1.5 Blur-hide behavior

`setup_blur_hide()` — `overlay.rs:552-582`:

- `WindowEvent::Moved` feeds drag tracking.
- `WindowEvent::Focused(false)` starts a 160 ms delayed hide unless:
  - settings is being opened, or
  - overlay is being dragged.
- if still unfocused after the delay, hide.

This means the overlay is inherently transient/focus-owned. There is no pin/always-visible mode.

## 1.6 Tray mechanics

Tray icon setup — `overlay.rs:787-812`:

- icon `icons/128x128.png`
- tooltip `Dumbo`
- left click mouse-up: toggle overlay
- right click mouse-up: toggle tray menu
- middle click mouse-up: `app.exit(0)`

Popup creation — `overlay.rs:656-697`:

- frameless, transparent, transparent background, always-on-top, skip taskbar
- non-resizable/non-maximizable/non-minimizable/no shadow
- initially invisible

Anchoring — `overlay.rs:699-737`:

- physical cursor position is captured at click time.
- popup width/height/gap scaled by monitor scale.
- default placement is above the click: `anchor.y - height - gap`.
- if that would cross the work-area top, it flips below the click.
- x/y are clamped inside the work area.
- logical frontend height is used because `set_size` is asynchronous — comment `overlay.rs:699-702`.

Dynamic height:

- frontend `ResizeObserver` reports height with `resizeTrayMenu()` — `src/lib/TrayMenu.svelte:75-79`.
- backend clamps to `60..=420`, stores it in `TRAY_MENU_LAST_HEIGHT`, and repositions against the stored physical click anchor — `overlay.rs:869-886`.

Focus workaround:

- after showing, backend retries `set_focus()` three times at 90 ms intervals — `overlay.rs:776-784`.
- `TRAY_MENU_OPENING` suppresses blur-hide while this settles — state explained at `overlay.rs:29-31`.

Tray menu frontend:

- entries: open/settings/quit — `src/lib/TrayMenu.svelte:15-19`
- keyboard navigation: Esc/arrow keys/Enter/Space — `TrayMenu.svelte:36-52`
- actions routed through `tray_action` — `TrayMenu.svelte:26-34`
- backend actions: `open`, `settings`, `quit` — `overlay.rs:888-898`

## 1.7 Hotkey registration and conflict behavior

Defaults in `src-tauri/src/settings.rs:21-24`:

- overlay: `alt+space`
- TTS: `alt+shift+s`
- STT: `ctrl+shift+space`
- read latest: `ctrl+alt+r`

Registration API:

- Tauri plugin `tauri-plugin-global-shortcut`
- plugin handler registered in `src-tauri/src/lib.rs:70-78`
- only `ShortcutState::Pressed` is handled — `lib.rs:72-75`
- runtime registration uses:
  - `app.global_shortcut().unregister_all()` — `overlay.rs:473`
  - `Shortcut::from_str(...)` — `overlay.rs:503-510`
  - `app.global_shortcut().register(...)` — `overlay.rs:512-532`

This is not direct use of Win32 `RegisterHotKey` in Dumbo code; that is internal to the plugin.

Normalization:

- `normalize_hotkey()` handles English/German modifier spellings and Space aliases — `overlay.rs:409-459`.
- modifiers recognized: ctrl/control/strg/steuerung, alt/option/altgr, shift/umschalt, super/win/windows/cmd/command/meta.
- function keys uppercase; single-letter keys uppercase; Space normalized.

Dispatch:

- registered shortcuts are stored in `REGISTERED_SHORTCUTS` — `overlay.rs:354-369`.
- `handle_global_shortcut()` compares by value or `id()`:
  - STT → `stt::toggle_stt()` — `overlay.rs:378-383`
  - read latest → `tts::trigger_read_latest()` — `overlay.rs:385-390`
  - TTS → `tts::trigger_tts()` — `overlay.rs:392-397`
  - overlay → `on_hotkey()` — `overlay.rs:399-404`
- **fallback bug/quirk:** if none match, it still calls `on_hotkey()` — `overlay.rs:406`.

Conflict handling:

- exact duplicate shortcuts are not registered twice — `overlay.rs:515-533`.
- registration errors are ignored with `let _ =` / `.is_ok()`; there is no user-visible error path.
- the frontend listens for `hotkey-error` at:
  - `src/lib/OverlayAsk.svelte:649-654`
  - `src/lib/SettingsPage.svelte:409-413`
- but no Rust code emits `hotkey-error` at all.
- parse errors abort the entire `register_hotkeys()` call before any registration because all four shortcuts are parsed before registration — `overlay.rs:503-510`.
- overlay registration result is ignored and `overlay` is always stored as `Some(o_sc)` even if OS registration failed — `overlay.rs:512`, `535-545`.
- clearing a hotkey in the UI does not disable it: empty normalized strings fall back to defaults — `overlay.rs:475-501`.

Frontend capture:

- `HotkeyInput.svelte` captures keydown/keyup globally while recording — `src/lib/HotkeyInput.svelte:83-130`, listeners `164-186`.
- supports manual edit and presets — `HotkeyInput.svelte:188-213`, UI `216-324`.
- captures mouse buttons as `Mouse2`..`Mouse5` — `HotkeyInput.svelte:132-162`.
- `tauri-plugin-global-shortcut` is keyboard-shortcut based; there is no backend mouse-button support in Dumbo. A captured mouse shortcut will most likely make parsing fail and therefore prevent all hotkey registration. This is an important edge case.
- numpad capture emits `NumN` — `HotkeyInput.svelte:38-41`; backend normalization passes it through unchanged.

Second-instance behavior:

- `tauri_plugin_single_instance` is installed at `lib.rs:61-64`.
- launching a second instance simply toggles the overlay in the existing instance; argv/cwd are ignored.

---

# 2. `selection.rs` — UIA, clipboard fallback, injection helpers

File: `src-tauri/src/selection.rs`

## 2.1 Payload and provenance

`ContextPayload` is only:

```rust
selection: Option<String>,
clipboard: Option<String>,
```

`selection.rs:7-12`.

**No provenance metadata is captured:**

- no source executable/process name
- no window title/HWND
- no UIA control type
- no timestamp
- no capture method (`uia` vs simulated copy)
- no monitor/caret coordinates
- no confidence/error reason

This is a gap for A3 if provenance matters.

## 2.2 UIA selection path

`try_get_selection_uia()` — `selection.rs:95-119`:

1. Creates `uiautomation::UIAutomation`.
2. Gets the currently focused element.
3. Attempts `UITextPattern`.
4. Calls `get_selection()`.
5. Concatenates all selected text ranges.
6. Trims/normalizes.
7. Rejects placeholder-like strings.

Non-Windows stub always returns `None` — `selection.rs:121-129`.

Placeholder filtering:

- `is_input_or_placeholder()` — `selection.rs:31-68`
- hard-coded English/German strings include message input/chat input/prompt/ask anything/search/suche/etc.
- edit controls with short strings containing input/message/placeholder/ask are rejected.

This is heuristic and app-specific.

## 2.3 UIA document/latest-response path

`try_get_document_text_uia()` — `selection.rs:131-212`:

- Windows-only.
- starts from focused element.
- if not an Edit control, first tries direct document/name text extraction.
- for edit controls, walks upward at most 8 parents.
- at each level inspects up to 7 previous siblings.
- drills down through up to 6 last-child links looking for text.
- splits document text on blank lines (`"\n\n"`) and returns the last non-placeholder block.

Text extraction — `selection.rs:70-93`:

1. tries `UITextPattern.get_document_range().get_text(-1)`
2. falls back to UIA element name
3. rejects empty/placeholder-like values

`capture_latest_context()` — `selection.rs:219-244`:

1. UIA selection
2. UIA document/latest block
3. clipboard text

It does **not** simulate Ctrl+C.

This is used by the read-latest hotkey.

## 2.4 Clipboard fallback and `simulate_copy`

Clipboard helpers:

- read/normalize text — `selection.rs:23-25`
- write text, errors ignored — `selection.rs:27-29`

`capture_context()` — `selection.rs:293-322`:

1. Try UIA selection first. If found:
   - return it as `selection`
   - also include current clipboard text as `clipboard`
   - no clipboard mutation.
2. Otherwise:
   - save current clipboard text
   - call `simulate_copy()`
   - wait 85 ms
   - read clipboard again
   - restore original clipboard text if there was one
3. Infer selection:
   - no new clipboard text → `None`
   - identical before/after → `None`
   - changed/new text → selection
4. Return original clipboard as `clipboard`.

`simulate_copy()` — `selection.rs:275-291`:

- calls `release_physical_modifiers()`
- sleeps 15 ms
- uses `enigo` to press Ctrl, click `c`, release Ctrl.

`release_physical_modifiers()` — `selection.rs:246-270`:

- Windows-only `keybd_event`
- injects dummy `VK_NONAME` down/up specifically to cancel Alt menu-bar activation
- then injects key-up for Alt, Shift, both Windows keys, Ctrl.

Important behavior:

- simulation errors are ignored (`let _ = simulate_copy()`).
- no error is surfaced if UIA initialization fails, clipboard is inaccessible, or Ctrl+C cannot be injected.
- no way to distinguish “nothing selected” from “copy failed” or “selection equals clipboard”.
- only text clipboard is supported; files/images/rich text are ignored.
- original clipboard is restored only if `read_clipboard()` previously returned `Some`.
  - if clipboard was empty/unreadable, copied selection remains in clipboard.
  - if original clipboard content was non-text, it is not preserved.
- fixed timing: 15 ms before copy, 85 ms after copy.
- this is a race-prone but deliberate fallback.

## 2.5 Where capture occurs

Overlay presentation captures context before showing/focusing the overlay, so the focused element is still the user’s original app:

- `overlay.rs:336-343`

This ordering is essential and should be preserved.

TTS normal-read path also uses `capture_context()`:

- `src-tauri/src/tts.rs:1118-1135`

Read-latest uses `capture_latest_context()`:

- `tts.rs:1101-1116`

---

# 3. `watchdog.rs` — WebView resilience

File: `src-tauri/src/watchdog.rs`

## 3.1 What it watches

Watched labels only:

```rust
["quick-ask", "settings", "tray-menu"]
```

`watchdog.rs:17`.

It does **not** watch:

- splash
- the loopback agent bridge
- any external daemon
- network/provider health
- audio devices
- the actual visual contents of the WebView

There is no CDP check, screenshot/pixel check, DOM probe, or WebView2 process inspection. Detection is purely JavaScript heartbeat plus visibility timing.

## 3.2 Pulse mechanism and cadence

Frontend heartbeat in `src/routes/+layout.svelte:18-45`:

- immediately invokes `webview_pulse`
- repeats every 1500 ms
- pulses on `visibilitychange`
- pulses on `pageshow`
- pulses when backend emits `dumbo-probe`

Backend command:

- `webview_pulse(window)` records `window.label()` — `watchdog.rs:127-139`

Because the label is taken from the calling `WebviewWindow`, a window cannot directly spoof another label through the command signature, although compromised JS can still keep its own webview pulse alive.

Backend watchdog loop:

- dedicated thread named `dumbo-watchdog` — `watchdog.rs:161-168`
- loops once per second — `watchdog.rs:170-174`

## 3.3 Time limits

Debug builds — `watchdog.rs:40-47`:

- boot grace 30 s
- visible dead 8 s
- recovery wait 12 s
- sleep-gap threshold 8 s
- recovery pulse ignore 500 ms

Release builds — `watchdog.rs:48-56`:

- boot grace 10 s
- visible dead 4 s
- recovery wait 6 s
- sleep-gap threshold 8 s
- recovery pulse ignore 500 ms

## 3.4 Decision state machine

Pure policy is `decide()` — `watchdog.rs:73-114`.

States/decisions:

- `None`
- `Restart`
- `Healthy`

Exact behavior:

1. No watched windows → no action — `watchdog.rs:80-82`.
2. If recovery is active:
   - wait until `recovery_wait`
   - after that, if every watched window has pulsed since recovery, return `Healthy`
   - otherwise `Restart`
   - `watchdog.rs:83-95`
3. Before boot grace expires → no action — `watchdog.rs:96-98`.
4. After boot grace, any watched window that has never pulsed → restart — `watchdog.rs:99-101`.
5. For visible windows:
   - if continuously visible for at least `visible_dead`
   - and pulse age is at least `visible_dead`
   - restart — `watchdog.rs:102-112`
6. Hidden windows with stale pulses are tolerated because hidden renderers may be throttled — covered by test `hidden_throttled_pulse_does_not_restart` at `watchdog.rs:454-464`.

Recovery freshness check:

- `pulsed_since_recovery()` requires pulse age + 500 ms to be younger than recovery age — `watchdog.rs:116-121`.
- this rejects pulses from the pre-reload page.

## 3.5 Sleep/resume handling

Two mechanisms:

1. Loop iteration gap >= 8 s — `watchdog.rs:178-183`.
2. Windows power notification callback:
   - `RegisterSuspendResumeNotification` — `watchdog.rs:383-404`
   - listens for `PBT_APMRESUMEAUTOMATIC` and `PBT_APMRESUMESUSPEND` — `watchdog.rs:369-380`
   - sets `RESUME_FLAG`

On either signal, `begin_recovery()` runs — `watchdog.rs:229-259`:

- marks recovery start
- clears all pulses
- blocks pulse acceptance temporarily
- on main thread reloads all watched windows
- then accepts pulses after 800 ms
- emits `dumbo-probe`

Notable details:

- locks are held intentionally across the gate/clear to prevent a pulse landing between operations — comment `watchdog.rs:240`.
- if main-thread dispatch fails, pulse acceptance is re-enabled immediately — `watchdog.rs:256-258`.
- power registration handle is not stored/unregistered; the static callback object keeps it alive for process lifetime.

## 3.6 Restart-once policy

`escalate()` — `watchdog.rs:261-274`:

1. Atomically sets `RESTARTING`; repeat escalation returns. If `restart_blocked()` is true:
   - logs
   - shows user message
   - exits process with code 1
3. Otherwise:
   - writes restart stamp
   - calls `app.request_restart()`

Stamp file:

- name `webview-watchdog`
- in Tauri app data dir — `watchdog.rs:17-18`, `276-281`
- contents: Unix timestamp seconds — `watchdog.rs:300-312`

`restart_blocked()`:

- returns true only if previous stamp exists and is younger than 45 seconds — `watchdog.rs:283-298`

Therefore this is not “restart once ever”; it is **restart at most once per 45-second window**. A later failure after 45 seconds may restart again.

When healthy:

- recovery state is cleared and stamp removed once per process — `watchdog.rs:220-223`, `314-321`.

Failure user notification:

- Windows `MessageBoxW` with localized text — `watchdog.rs:323-357`.
- non-Windows just logs to stderr.

## 3.7 Show gating

`allow_show()` — `watchdog.rs:141-159`:

- emits `dumbo-probe`
- refuses show while restarting
- permits during boot grace or active recovery
- after grace, if the target label has never pulsed:
  - escalates to restart
  - returns false

This means showing a never-responsive hidden webview can itself trigger process restart.

## 3.8 Tests

Pure-policy tests are unusually good and should be ported or used as acceptance tests:

- boot grace — `watchdog.rs:430-440`
- hidden never-pulsed restart — `watchdog.rs:442-452`
- hidden stale tolerated — `watchdog.rs:454-464`
- visible stale restart — `watchdog.rs:466-476`
- visible fresh healthy — `watchdog.rs:478-493`
- recovery wait/restart — `watchdog.rs:495-523`
- valid post-recovery pulse — `watchdog.rs:525-540`
- straggler pre-reload pulse rejected — `watchdog.rs:542-557`
- empty window list no-op — `watchdog.rs:559-565`

---

# 4. `stt.rs` — dictation capture/transcribe/refine/inject

File: `src-tauri/src/stt.rs`

## 4.1 Hotkey semantics

STT is toggle-based, not push-to-talk:

- first hotkey starts recording
- second hotkey stops and processes
- `toggle_stt()` — `stt.rs:190-196`

There is also an IPC command `toggle_stt_cmd()` — `stt.rs:198-202` — exposed through the frontend wrapper but not currently used by the Svelte UI.

State shape:

- `recording`
- `transcribing`
- `last_text`
- `stt.rs:138-144`

Events:

- `stt-state-changed` emitted by `emit_stt_state()` — `stt.rs:172-179`.

Caveat: `get_stt_state()` always returns `last_text: None` — `stt.rs:181-188`; final text only appears in the emitted event.

## 4.2 Key storage

Constants:

- keyring service `dumbo`
- fallback file `stt_keys.json`
- `stt.rs:16-17`

Key account: `stt.{id}` — `stt.rs:26-28`.

Read precedence in `read_stt_key()` — `stt.rs:54-104`:

1. `GROQ_API_KEY` environment variable, only for `groq` — `stt.rs:60-67`
2. process memory cache — `stt.rs:69-74`
3. OS keyring — `stt.rs:78-85`
4. plaintext fallback file — `stt.rs:87-95`

Write path `set_stt_key()` — `stt.rs:106-130`:

- updates memory cache
- writes plaintext fallback file
- best-effort keyring write/delete

Security-critical notes:

- plaintext fallback file lives in config dir as `stt_keys.json`.
- keyring failures are ignored.
- deletion can leave a stale keyring credential if keyring deletion fails because errors are discarded.
- README claims keys live in Windows Credential Manager (`README.md:92`, `160-164`), but the implementation intentionally keeps plaintext fallback files.

## 4.3 Audio capture

`start_recording()` — `stt.rs:204-326`:

- uses `cpal::default_host()`
- uses default input device and default input config
- supports sample formats:
  - `F32` — `stt.rs:229-252`
  - `I16` — `stt.rs:253-274`
  - `U16` — `stt.rs:275-299`
- unsupported sample format logs and aborts — `stt.rs:300-303`
- mono conversion averages all channels
- samples stored in memory as `Vec<f32>`
- stream stored globally behind mutex

Important operational gaps:

- no input device selection
- no duration limit
- no voice activity detection
- no streaming transcription
- memory grows for the entire recording
- errors are only `eprintln!`, not emitted to UI
- `SendStream` uses unsafe `Send`/`Sync` wrappers — `stt.rs:146-149`

## 4.4 Processing pipeline

`stop_and_process_recording()` — `stt.rs:328-421`:

1. take active recording and stop sample acceptance
2. emit recording=false/transcribing=true
3. clone all samples
4. encode WAV
5. read Groq key
6. transcribe with Groq Whisper
7. optional refinement with Groq Llama
8. inject final text into active window
9. emit final state

`encode_wav_16k_mono()` — `stt.rs:423-453`:

- output WAV: mono, 16 kHz, 16-bit integer
- performs naïve nearest-neighbor-style resampling by index ratio
- no filtering/high-quality resampler

`transcribe_groq()` — `stt.rs:455-493`:

- POST `https://api.groq.com/openai/v1/audio/transcriptions`
- bearer key
- multipart WAV file
- model `whisper-large-v3`
- prompt is hard-coded developer vocabulary at `stt.rs:18`
- response format JSON

`refine_prompt_groq()` — `stt.rs:495-545`:

- POST Groq OpenAI-compatible chat completions
- model `llama-3.3-70b-versatile`
- system prompt removes filler, preserves technical terms/code symbols, returns only refined instruction
- temperature `0.1`, max tokens `1000`
- on non-success HTTP response it silently falls back to raw transcript — `stt.rs:518-520`

## 4.5 Injection

`inject_text_into_active_window()` — `stt.rs:547-579`:

1. release physical modifiers
2. wait 20 ms
3. read previous clipboard
4. write final transcript to clipboard
5. wait 30 ms
6. simulate Ctrl+V with enigo
7. optional Enter after 50 ms if `stt_auto_enter`
8. restore previous clipboard after 250 ms

Operational caveats:

- injection target is whatever has focus at that moment; no target HWND/provenance validation.
- if the user focuses another app during transcription, text goes there.
- if previous clipboard was empty/unreadable or non-text, transcript remains in clipboard.
- restoration timing is fixed and can race slow paste handlers.
- no error event if enigo creation/key injection fails.

## 4.6 Provider-boundary seams

Host/desktop capabilities currently intertwined here:

- physical/global hotkey handling
- microphone capture
- clipboard manipulation
- keyboard injection
- active-window timing/focus assumptions

Daemon/capability-plane candidates:

- secret storage/key status
- transcription call
- refinement call
- provider/model configuration
- possibly WAV upload as a capability invocation
- structured error reporting

The actual audio capture and injection are inherently host-side desktop capabilities.

---

# 5. `tts.rs` — synthesis, playback, read-aloud state

File: `src-tauri/src/tts.rs`

## 5.1 Trigger semantics

Normal TTS hotkey:

`trigger_tts()` — `tts.rs:1118-1135`

- if already playing: stop and return
- otherwise captures selection/clipboard with `capture_context()`
- chooses `selection.or(clipboard)`
- calls `speak_text_internal`

Important: the chat setting `clipboardContext` does not govern TTS. TTS always falls back to clipboard.

Read-latest hotkey:

`trigger_read_latest()` — `tts.rs:1101-1116`

- if playing: stop and return
- otherwise uses UIA selection → document/latest block → clipboard through `capture_latest_context()`

Programmatic speech:

`speak_text()` — `tts.rs:1087-1099`

- if playing, stops current playback but then proceeds with the new text
- used by `server.rs` bridge
- therefore bridge speech interrupts existing speech rather than acting as a toggle

## 5.2 State management

State atomics/session:

- `IS_PLAYING`
- `IS_SYNTHESIZING`
- `LAST_TTS_BUSY`
- monotonically increasing `TTS_SESSION`
- global `TTS_APP`
- audio command channel
- `tts.rs:137-147`

State struct:

- `synthesizing`
- `playing`
- `busy`
- `tts.rs:152-158`

Events:

- `tts-state` every sync — `tts.rs:171-184`
- `tts-busy` only when busy value changes — `tts.rs:185-188`
- `tts-reading-start` before synthesis/cache playback — `tts.rs:1042`
- `tts-error` on empty/missing key/synthesis error — `tts.rs:990`, `1068`, `1081`

`stop_tts()` — `tts.rs:357-363`:

- increments session, invalidating in-flight phrase loops
- sends `AudioCommand::Stop`
- clears playing/synthesizing flags

In-flight network synthesis is not cancellable immediately; session is checked only between phrases — `tts.rs:389-407`.

## 5.3 Phrase splitting/cache

`split_tts_phrases()` — `tts.rs:215-254`:

- splits on `.`, `!`, `?`, newline
- phrases longer than 240 chars are further split on semicolons/commas via `split_long_phrase()` — `tts.rs:256-281`

Playback is streaming at phrase granularity: each phrase is synthesized then appended to the audio sink — `tts.rs:371-414`.

Cache:

- `CachedTts` stores one result keyed by text/provider/model/voice/region-or-url — `tts.rs:908-963`
- populated only for single-phrase texts — `tts.rs:397-406`
- cache hit avoids synthesis — `tts.rs:1044-1050`
- cache stores complete audio bytes in process memory.

## 5.4 Playback implementation

Audio thread is lazily created by `get_audio_tx()` — `tts.rs:283-351`.

Behavior:

- opens default output stream once
- maintains one `rodio::Sink`
- `Enqueue(bytes)` decodes complete bytes with `rodio::Decoder`
- appends to existing sink or creates a new sink
- polls every 60 ms; when sink empties, clears playing
- `Stop` drops/stops sink

Caveats:

- audio decoding errors are only logged, not emitted — `tts.rs:325-329`
- output device initialization failure kills the worker thread; enqueue then fails at channel level
- no volume control
- no pause/resume, only stop
- rodio features enable MP3 and WAV — `src-tauri/Cargo.toml:34`
- synthesis APIs are not streamed into decoder; complete byte bodies are buffered first

## 5.5 Provider implementations

Provider dispatch in `synthesize()` — `tts.rs:965-980`:

- `local` or `custom` → `synthesize_custom`
- `openai` → `synthesize_openai`
- `elevenlabs` → `synthesize_elevenlabs`
- `azure` → `synthesize_azure`
- fallback anything else → Gemini

### Gemini

`synthesize_gemini()` — `tts.rs:474-560`

- endpoint `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={key}`
- model default `DEFAULT_GEMINI_TTS_MODEL`
- voice default `DEFAULT_GEMINI_TTS_VOICE`
- response modality `AUDIO`
- extracts first inline data part
- base64-decodes
- wraps PCM `rate=24000` as WAV if necessary — `pcm_to_wav()` at `tts.rs:416-438`

Security note: key is embedded in URL query string.

### ElevenLabs

`synthesize_elevenlabs()` — `tts.rs:562-613`

- POST `/v1/text-to-speech/{voice}/stream`
- `xi-api-key`
- model and stability/similarity settings
- returns complete response bytes

### Azure

`synthesize_azure()` — `tts.rs:632-687`

- regional endpoint `https://{region}.tts.speech.microsoft.com/cognitiveservices/v1`
- subscription key header
- SSML with escaped text
- output `audio-24khz-48kbitrate-mono-mp3`
- locale inferred from voice name by `derive_azure_locale()` — `tts.rs:623-630`

### OpenAI

`synthesize_openai()` — `tts.rs:689-737`

- POST `https://api.openai.com/v1/audio/speech`
- bearer key
- response format mp3
- complete byte body

### OpenAI-compatible/custom local

Helpers:

- normalize base URL — `tts.rs:739-741`
- append `/v1` if absent — `tts.rs:743-751`
- speech URL `/v1/audio/speech` — `tts.rs:753-755`

` synthesize_openai_compatible()` — `tts.rs:757-828`:

- POSTs `{ model, voice, input, response_format, stream:false }`
- optional bearer key
- configurable timeout
- parses structured error bodies with `parse_tts_error_body()` — `tts.rs:880-906`
- rejects empty audio body

`synthesize_custom()` — `tts.rs:830-878`:

- first tries MP3 with 300 s timeout
- if error looks format-related, retries WAV
- intended for Kokoro/Piper/LocalAI-style endpoints

Important quirk: `read_tts_key("custom")` always returns empty — `tts.rs:54-58`. Therefore the custom-provider API-key path exists in synthesis code but is effectively unreachable through normal settings/key storage.

## 5.6 TTS key storage

Mirrors STT but with important differences:

- keyring service `dumbo`
- fallback file `tts_keys.json` — `tts.rs:17-18`
- account `tts.{id}` — `tts.rs:26-28`
- read/write functions at `tts.rs:54-135`

Fallback chaining:

- Gemini TTS can use general provider key `provider.gemini` — `tts.rs:87-94`
- OpenAI TTS can use general provider key `provider.openai` — `tts.rs:94-100`

Again, plaintext fallback files contradict the README’s key-storage claim.

## 5.7 Local TTS status probing

`get_local_tts_status()` — `tts.rs:1173-1259`:

1. GET `{base}/health` with 1.5 s timeout
2. interprets:
   - `ready`
   - `loading`
   - `error`
   - `deviceBackend`
   - `deviceName`
   - `cpuWarning`
3. otherwise probes OpenAI-compatible endpoints

`probe_openai_compatible_tts()` — `tts.rs:1261-1325` probes:

- `/v1/models`
- `/v1/audio/voices`
- `/docs`
- `/`
- as a last resort POSTs `{}` to `/v1/audio/speech` and treats selected 4xx responses as reachability.

## 5.8 History integration

Successful speech saves a TTS turn if history is enabled:

- cache path — `tts.rs:1044-1049`
- normal path — `tts.rs:1082-1084`

History writer is `save_tts_turn()` — `src-tauri/src/history.rs:251-275`.

---

# 6. `server.rs` — local agent voice bridge

File: `src-tauri/src/server.rs`

This is small but operationally important.

`start_agent_bridge()` — `server.rs:11-119`:

- binds fixed loopback address `127.0.0.1:12480` — `server.rs:13`
- if binding fails, logs and permanently disables bridge — `server.rs:19-22`
- manually parses HTTP using tokio TCP, not axum/hyper
- spawns one task per connection

Endpoints:

- `OPTIONS *` → permissive CORS — `server.rs:54-58`
- `GET /v1/status` → `{"status":"ok","agentVoiceBridge":true}` — `server.rs:60-69`
- `POST /v1/speak` with JSON `{"text": "..."}` → `tts::speak_text()` — `server.rs:71-95`
- `POST /v1/stop` → `tts::stop_tts()` — `server.rs:97-107`

Security/protocol issues:

- no authentication or local token
- `Access-Control-Allow-Origin: *`
- any local process or browser page can trigger speech/stop if it can reach loopback
- reads each socket only once into a 16 KiB buffer — `server.rs:32-40`
- does not honor `Content-Length`, chunked bodies, keep-alive, or multi-read requests
- large/multipart-ish/fuzzed requests simply fail parsing
- no rate limiting
- port collision is silent except stderr

Since this bridge is explicitly not being ported, functionality that must be absorbed elsewhere is exactly:

1. a local health/status signal for “voice bridge available”
2. agent-triggered speak-text
3. agent-triggered stop-speech
4. the indirect overlay HUD updates caused by normal TTS events

The replacement should not copy the unauthenticated CORS-open HTTP surface unless compatibility strictly requires it.

---

# 7. Chat/provider/history/settings subsystems that the overlay depends on

These were not explicitly requested as separate sections, but they are essential for the overlay port.

## 7.1 `chat.rs`

File: `src-tauri/src/chat.rs`

IPC command `start_chat` — `chat.rs:401-446`:

- accepts:
  - request id
  - provider id
  - model
  - prompt
  - optional selection/clipboard
  - concise/detailed flag
  - prior messages
  - optional chat id
  - attachments
- stores abort flag in `ChatState`
- spawns `run_chat`
- returns immediately; completion arrives by events

Events:

- `chat-chunk` — emission `chat.rs:826-845`
- `chat-done` — `chat.rs:538-544`
- `chat-error` — `chat.rs:204-212`

Provider path selection — `chat.rs:491-534`:

- Anthropic native if kind/url matches
- Gemini native if Gemini kind and Google base URL
- otherwise OpenAI-compatible

Prompt assembly — `chat.rs:137-175`:

- text attachments become fenced `# File:` sections
- selection becomes `# Selection`
- clipboard becomes `# Clipboard`
- prompt becomes `# Question`
- duplicate clipboard equal to selection is suppressed

Conversation context:

- only last 16 nonempty user/assistant prior messages — `chat.rs:177-194`
- concise/detailed system prompts — `chat.rs:123-126`

Attachments:

- image attachments sent as base64 data URLs/inline data
- text attachments inserted into prompt
- no size limits
- not persisted in history; only prompt/answer text are persisted

SSE implementation:

- `read_sse_stream()` — `chat.rs:777-824`
- parser manually splits lines and handles `data:` or raw JSON — `chat.rs:357-389`
- does not implement full multi-line SSE `data:` aggregation
- aborts only between chunks — `chat.rs:798-801`

`abort_chat` exists — `chat.rs:391-399` — and is exposed in `ipc.ts`, but no frontend caller uses it.

## 7.2 `providers.rs`

File: `src-tauri/src/providers.rs`

Default providers — `providers.rs:148-186`:

- Gemini
- Claude
- OpenAI/custom
- Ollama
- LM Studio

Default Gemini constants:

- base URL `https://generativelanguage.googleapis.com/v1beta/openai`
- model `gemini-3.5-flash-lite`
- `providers.rs:28-29`

Secret accounts/files:

- keyring service `dumbo`
- account `provider.{id}` — `providers.rs:72-74`
- plaintext fallback `provider_keys.json` — `providers.rs:76-100`
- memory cache exists because Windows Credential Manager sometimes returns `NoEntry` immediately after set — comment `providers.rs:8-10`

Important IPC/security behavior:

- no raw `get_provider_key`/secret-read command exists.
- `list_providers` exposes only `has_key` — `providers.rs:204-216`.
- but `set_provider_key` writes arbitrary provider ids without validating existence — `providers.rs:281-286`.
- `upsert_provider` allows the webview to mutate provider base URLs — `providers.rs:248-265`.
- `list_models` attaches the stored bearer key to `{base_url}/models` — `providers.rs:298-327`.
- `start_chat` likewise sends the key to the provider endpoint.

Therefore, even without `secret_get`, the current design has a confused-deputy exfiltration path: a compromised webview can rewrite an existing provider’s `baseUrl` to an attacker-controlled endpoint and cause Rust to send the stored key there. This is highly relevant to the klanker secret-removal epic.

## 7.3 `history.rs`

File: `src-tauri/src/history.rs`

SQLite DB:

- path: app data dir `dumbo.db` — `history.rs:45-52`
- schema: `chats`, `messages` — `history.rs:58-75`
- `kind` column differentiates `chat` and `tts`
- schema migration uses `ALTER TABLE ... ADD COLUMN kind` and ignores duplicate-column error — `history.rs:77-84`

Behavior:

- `save_turn()` appends user+assistant pair or creates chat — `history.rs:169-233`
- title is first 72 chars of prompt — `history.rs:159-167`
- `save_tts_turn()` creates `kind='tts'` entry — `history.rs:251-275`
- `list_chats` newest 80 — `history.rs:277-299`
- `list_exchanges` newest flattened prompt/answer pairs, cap 1..200, excludes TTS and incomplete pairs — `history.rs:301-340`
- `get_chat`, `delete_chat`, `clear_history` — `history.rs:342-401`

Legacy migration:

- old identifier (legacy pre-Lolaplex bundle id) — `settings.rs:9-12`
- SQLite merge uses `ATTACH` and `INSERT OR IGNORE` — `history.rs:85-149`

## 7.4 `settings.rs`

File: `src-tauri/src/settings.rs`

Config identity:

- frozen config id `com.lolaplex.dumbo` — `settings.rs:8-11`
- legacy id (pre-Lolaplex bundle id, supersedes to `com.lolaplex.dumbo`)
- user files include settings/providers/key fallback files/db — `settings.rs:13-20`

Defaults and overlay anchor fields are in `AppSettings` — `settings.rs:202-278`.

Normalization:

- empty hotkeys reset to defaults — `settings.rs:417-430`
- legacy TTS provider `local` is rewritten to `custom` — `settings.rs:478-488`
- per-provider voice/model values are synchronized into active `tts_voice`/`tts_model` — `settings.rs:478-505`
- overlay fractions clamped — `settings.rs:475-476`

Persistence:

- load merges user JSON over defaults — `settings.rs:193-200`
- invalid JSON is backed up to `.bak` and defaults are used without overwriting original — `settings.rs:541-550`
- save writes `settings.json.tmp` then copies it over the target — `settings.rs:588-594`

Caveat: copy-over-target is not a true atomic rename and can still corrupt/truncate on crash.

Windows autostart:

- read directly from HKCU Run key in `load()` — `settings.rs:552-562`
- write/delete `Dumbo` value — `settings.rs:629-670`
- also writes `StartupApproved\Run` binary enabled state — `settings.rs:650-664`

Save side effects:

- re-register hotkeys
- apply autostart
- update localized native window titles
- emit `settings-changed`
- `settings.rs:602-627`

---

# 8. Svelte UI structure and custom-element portability

## 8.1 Routing/shell

`src/routes/+layout.ts:1-3`:

- `ssr = false`
- `prerender = true`

`svelte.config.js:8-16`:

- static adapter
- SPA fallback `index.html`
- no custom-element compiler configuration

`src/routes/+layout.svelte`:

- determines current Tauri window label — lines `9-16`
- installs heartbeat pulse — lines `18-45`
- toggles `is-settings`/`is-overlay` classes on `<html>` and `<body>` — lines `47-55`

`src/routes/+page.svelte:20-28`:

- `settings` → `SettingsPage`
- `tray-menu` → `TrayMenu`
- `splash` → `Splash`
- otherwise → `OverlayAsk`

This label multiplexing is Tauri-specific and needs replacement in any custom-element embedding.

## 8.2 `OverlayAsk.svelte`

File: `src/lib/OverlayAsk.svelte`

This is the central overlay component and currently a monolith.

Owned state — lines `18-54`:

- root/sheet/input/mirror DOM refs
- custom caret coordinates
- query text and attachments
- errors/streaming/copy state/focus/selection state
- provider/settings objects
- captured selection/clipboard
- history list and cursor position
- live session vs browsed session
- TTS/STT live state
- Veadio reading HUD state

Major behaviors:

- dynamic window height reporting — `86-89`
- textarea auto-size — `91-95`
- custom caret calculation using invisible mirror — `97-110`
- load settings/providers/history — `112-132`
- snapshot/restore live draft when browsing history — `134-153`
- reset/fresh/adopt history sessions — `155-205`
- browse history and lazy-load full chat detail — `207-259`
- wheel gestures navigate history — `261-289`
- paste/drop attachments — `351-452`, drag/drop markup `754-773`
- ask submission:
  - adopts browsed chat
  - falls back to selection/clipboard as prompt
  - appends user+empty assistant turn
  - starts Rust chat
  - sends selection/clipboard only on first turn
  - `454-503`
- keyboard semantics:
  - Esc: leave browsing → fresh draft → hide
  - Ctrl/Cmd+N fresh chat
  - Alt+Up/Down history browse
  - Ctrl/Cmd+, settings
  - Ctrl/Cmd+C copies answer when no input selection
  - Enter concise, Shift+Enter detailed
  - `505-555`
- Alt mnemonic workaround — `557-573`
- copy answer — `575-582`
- TTS stop — `584-589`

Event subscriptions — `591-725`:

- `tts-state`
- `tts-busy`
- `stt-state-changed`
- `tts-reading-start`
- `tts-error`
- `hotkey-error` — dead event, never emitted
- `overlay-hidden`
- `settings-changed`
- `providers-changed`
- `overlay-ready`
- `chat-chunk`
- `chat-done`
- `chat-error`

Rendering:

- drag handle uses `data-tauri-drag-region` — `775-788`
- input pill and attachment chips — `789-901`
- STT badges — `857-867`
- history position badge — `868-870`
- TTS busy indicator — `871-900`
- Veadio word-highlight HUD — `903-915`
- scrollable answer sheet and markdown — `917-999`

CSS operational detail:

- transparent native window requires large padding so box shadows fade inside the window rather than clipping — comments `1002-1008`
- tray menu has a similar comment at `TrayMenu.svelte:131-137`
- native textarea caret is hidden (`caret-color: transparent`) and a custom caret is drawn — `OverlayAsk.svelte:1204-1242`

Portability assessment:

- **Not directly portable as a leaf custom element** without dependency inversion.
- It directly imports Tauri APIs/IPC, listens to app-global events, resizes the containing native window, uses `data-tauri-drag-region`, and depends on global document/body classes and CSS variables.
- Best port shape: split into:
  1. pure chat/pill/session component
  2. host adapter responsible for IPC, window sizing, visibility, native drag, events
  3. optional Veadio HUD component
- The core interaction model can be preserved, but current file should not be copied wholesale into a shadow-root custom element.

## 8.3 Markdown rendering

Files:

- `src/lib/markdown.ts`
- `src/lib/MarkdownView.svelte`

`markdown.ts`:

- marked with GFM/breaks — `markdown.ts:36-39`
- highlight.js registered languages — `markdown.ts:16-34`
- code renderer emits `pre.code-block`, optional language label — `markdown.ts:40-47`
- DOMPurify sanitizes final HTML — `markdown.ts:51-54`

`MarkdownView.svelte`:

- renders sanitized HTML with `{@html html}` — `MarkdownView.svelte:1-6`
- styles markdown/code blocks — `7-88`

Portability:

- `renderMarkdown()` itself is framework-independent and easy to reuse.
- `MarkdownView` is a small leaf component and is one of the easiest pieces to compile as a custom element, provided global CSS variables are supplied or styles are encapsulated.

## 8.4 `TrayMenu.svelte`

Small menu component:

- static entries — `TrayMenu.svelte:15-19`
- keyboard navigation — `36-52`
- language loading/events — `54-85`
- ResizeObserver reports height — `75-79`

Portability:

- structurally simple, but still hardwired to `ipc.trayAction`, `hideTrayMenu`, `resizeTrayMenu`, Tauri events, and native popup semantics.
- could compile as a custom element after replacing direct `ipc` calls with events/callback props.
- native positioning should stay outside the element.

## 8.5 `SettingsPage.svelte`

File: `src/lib/SettingsPage.svelte`

Owned state — `13-46`:

- settings/providers/chats/selected chat
- transient save status
- chat provider key drafts
- TTS key drafts/status/testing/busy/error/custom server status
- STT key draft/status
- update status/check/download/error

Sections:

1. Chat settings/provider management — markup starts `451`
2. TTS settings/provider/key/test — starts `534`
3. STT settings/key/refiner/auto-enter — starts `758`
4. General/autostart/language/updater — starts `808`
5. History — starts `883`

Provider management functions:

- load/save — `232-260`
- save provider and key — `262-277`
- add custom — `279-292`
- presets — `294-344`
- delete — `346-356`

TTS functions:

- key status/save — `133-152`
- STT key status/save — `154-168`
- test voice — `170-215`
- stop voice — `217-220`
- custom server status — `222-230`

Updater functions — `48-69`.

History functions — `371-397`.

Settings close hides rather than closes window — `433-436`.

Portability assessment:

- **needs redesign**, not mechanical custom-element compilation.
- it is a full application settings surface tightly coupled to current provider/secret/updater/history semantics.
- the secret UI especially must change if daemon capability calls replace direct key writes/statuses.
- useful leaf pieces: voice lists, settings grouping, provider form ideas, local TTS status presentation.

Notable bug: hardcoded displayed version is `v0.44.0` while package/config version is `0.45.0` — `SettingsPage.svelte:841-843` versus `tauri.conf.json:4`.

## 8.6 Small components

`Switch.svelte`:

- simple bindable boolean switch — lines `1-26`
- portable leaf component
- aria label is hardcoded German `"Umschalten"` — `Switch.svelte:21-23`

`Select.svelte`:

- bindable custom dropdown — `Select.svelte:1-46`
- portable leaf component
- absolutely positioned menu may need shadow-root clipping/z-index testing in an overlay host

`HotkeyInput.svelte`:

- capture/manual/preset hotkey editor
- mostly portable as a control, but backend semantics must be redesigned because mouse shortcuts currently produce invalid registrations.
- capture is window-global while recording — `HotkeyInput.svelte:164-186`

`Splash.svelte`:

- self-closing splash animation — `Splash.svelte:6-24`
- trivially portable but probably not needed in klanker desktop.

## 8.7 Global CSS/assets

`src/app.css`:

- CSS variables — `1-16`
- overlay pages transparent and overflow hidden — `31-36`
- settings pages opaque dark — `38-44`
- focus outlines aggressively removed, especially overlay inputs — `57-73`
- reduced motion disables all transitions/animations — `75-80`

`src/app.html`:

- loads Google Fonts Geist/Geist Mono remotely — `app.html:9-14`
- CSP allows those font/style origins — `tauri.conf.json:51`
- offline machines fall back to system fonts

---

# 9. Tauri configuration, capabilities, and IPC surface

## 9.1 Tauri config

`src-tauri/tauri.conf.json`:

- `withGlobalTauri: true` — line `13`
- two static windows as detailed above — lines `14-49`
- CSP — lines `50-52`
- bundle target `all`, NSIS custom template — lines `54-75`
- updater pubkey/endpoints — lines `77-84`

CSP exact significance:

- permits IPC origins
- scripts self + inline
- styles self/inline/Google Fonts
- fonts self/Google/data
- images self/data/blob
- `connect-src` only IPC origins

The frontend cannot directly call model/provider HTTP APIs under this CSP; Rust is the network boundary.

## 9.2 Capabilities

File: `src-tauri/capabilities/default.json`

Applies to all four labels:

```json
"windows": ["quick-ask", "settings", "tray-menu", "splash"]
```

line `5`.

Permissions — lines `6-31`:

- core default
- window show/hide/close/focus/size/position/start-dragging/unminimize/minimize
- create webview windows
- opener default
- clipboard read/write
- global shortcut query/register/unregister/unregister-all
- autostart enable/disable/query
- updater default
- MCP bridge default

Security observations:

- all windows receive the same broad permissions; there is no per-window minimization.
- the webview can directly read/write clipboard through plugin APIs, independent of Rust `copy_text`.
- the webview can manipulate global shortcuts and autostart.
- the webview can create additional webview windows.
- `mcp-bridge:default` is allowed even though the plugin itself is only conditionally enabled in debug builds.
- no filesystem or shell plugin permissions are present.

## 9.3 Custom command surface

All registered in `src-tauri/src/lib.rs:20-57`.

Overlay/window:

- `hide_overlay_cmd`
- `set_overlay_height`
- `begin_overlay_drag`
- `end_overlay_drag`
- `open_settings`
- `copy_text`
- `hide_tray_menu`
- `resize_tray_menu`
- `tray_action`

Definitions: `overlay.rs:814-905`.

Providers:

- `list_providers`
- `upsert_provider`
- `delete_provider`
- `set_provider_key`
- `list_models`

Definitions: `providers.rs:239-327`.

Settings:

- `get_settings`
- `save_settings`

Definitions: `settings.rs:597-627`.

Chat:

- `start_chat`
- `abort_chat`

Definitions: `chat.rs:391-446`.

History:

- `list_chats`
- `list_exchanges`
- `get_chat`
- `delete_chat`
- `clear_history`

Definitions: `history.rs:277-401`.

TTS:

- `set_tts_key`
- `get_tts_key_status`
- `stop_tts_cmd`
- `test_tts`
- `get_local_tts_status`
- `get_tts_state`

Definitions: `tts.rs:160-169`, `1147-1156`, `1173-1259`, `1327-1360`.

STT:

- `set_stt_key`
- `get_stt_key_status`
- `toggle_stt_cmd`
- `get_stt_state`

Definitions: `stt.rs:106-136`, `181-202`.

Updater:

- `check_for_updates`
- `install_update`

Definitions: `updater.rs:14-57`.

Watchdog:

- `webview_pulse`

Definition: `watchdog.rs:127-130`.

Frontend wrapper for these is centralized in `src/lib/ipc.ts:11-59`.

Unused-or-partly-unused wrappers:

- `listModels` appears unused in the current UI.
- `abortChat` appears unused.
- `toggleStt` appears unused; STT is global-hotkey driven.

## 9.4 Secret/key-related IPC

There is **no command named `secret_get`**, and no generic raw-secret read command.

Present instead:

- `set_provider_key(id,key)` — writes secret
- `set_tts_key(id,key)` — writes secret
- `set_stt_key(id,key)` — writes secret
- `get_tts_key_status(id)` -> bool
- `get_stt_key_status(id)` -> bool
- `list_providers` includes `has_key`

However:

1. plaintext fallback key files exist. keyring deletion failures are ignored. provider mutation + backend network calls create a confused-deputy exfiltration path as described above. broad webview capabilities mean all webviews can call these commands.

So removing `secret_get` alone in klanker is necessary but not sufficient; provider mutation and key-use mediation must move behind a trusted daemon/capability boundary.

---

# 10. Build, updater, Windows installer, and operational quirks

## 10.1 Frontend/build

`package.json`:

- `predev` and `prebuild` run `taskkill /F /IM dumbo.exe` on Windows — lines `7-10`.
  - This kills any running process with that image name, not just a dev instance.
- `build:exe` is `tauri build --no-bundle` — line `11`.
- checks are Svelte-only (`svelte-check`) — lines `13-14`.
- dependency override pins `cookie` — lines `35-37`.

`vite.config.js`:

- fixed dev port `1420`, strict — lines `16-19`
- HMR port `1421` when `TAURI_DEV_HOST` is set — lines `20-26`
- ignores `src-tauri` in watcher — lines `27-30`

CI `.github/workflows/ci.yml`:

- Node 22, `npm ci`, `npm run check`, `npm run build` — lines `13-34`
- no `cargo test`, `cargo clippy`, or Rust build job in normal CI.

Rust module tests exist in overlay/watchdog/settings/chat/history/tts/i18n, but they are not exercised by the shown CI workflow.

## 10.2 Release/updater

Release workflow `.github/workflows/release.yml`:

- Windows-only builder — lines `14-17`
- Node 22 and stable Rust MSVC — lines `26-35`
- `tauri-action` with updater JSON — lines `48-62`
- signing private key from `TAURI_SIGNING_PRIVATE_KEY` — lines `50-53`
- endpoint is GitHub `latest.json` — `tauri.conf.json:80-82`
- public key embedded at `tauri.conf.json:78-80`
- release-only config only enables updater artifacts — `tauri.release.conf.json:1-5`

`updater.rs`:

- manual check only; no automatic periodic check in app code.
- `install_update` downloads/installs then `app.restart()` — `updater.rs:40-57`.
- no progress events; callbacks are empty at `updater.rs:50-52`.

README note says older versions pointed at an updater file that no longer exists — `README.md:155-156`.

## 10.3 NSIS installer

File: `src-tauri/installer.nsi`

Mostly Tauri’s customized NSIS template, but important behavior:

- PerMonitorV2 DPI manifest — lines `1-7`
- install mode comes from config as `currentUser` — `tauri.conf.json:66-69`
- default install location under `%LOCALAPPDATA%\Dumbo` — `installer.nsi:526-528`
- WebView2 detection/install/update logic — `installer.nsi:559-649`
- app-running check before install/uninstall — `installer.nsi:658`, `795`
- in-place upgrade is the default radio selection — `installer.nsi:303-306`
- autostart registry entry removed only when not updating — `installer.nsi:873-879`
- optional app-data deletion checkbox removes:
  - `$APPDATA\${BUNDLEID}`
  - `$LOCALAPPDATA\${BUNDLEID}`
  - `installer.nsi:881-897`

## 10.4 Process/runtime quirks

- `#![windows_subsystem = "windows"]` prevents console window — `src-tauri/src/main.rs:1`.
- single instance plugin toggles overlay on second launch — `lib.rs:61-64`.
- MCP bridge plugin only if debug build **and** `DUMBO_MCP_BRIDGE=1` — `lib.rs:81-89`.
- loopback bridge starts unconditionally in release/debug — `lib.rs:104`.
- app settings and secrets are under `%APPDATA%\com.lolaplex.dumbo` through Tauri config dir; history DB is under Tauri app data dir. On Windows these may both resolve similarly but are treated as distinct paths and both migrated — `settings.rs:78-92`.

## 10.5 Documentation mismatches/security caveats

1. README says API keys live in Windows Credential Manager — `README.md:92`, `160-164`.
   - Implementation also writes plaintext fallback files:
     - `provider_keys.json`
     - `tts_keys.json`
     - `stt_keys.json`
2. README says every conversation is saved — `README.md:57-60`.
   - history is optional and defaults off: `history_enabled: false` in `settings.rs:378-380`.
3. Settings UI version is stale/hardcoded.
4. `hotkey-error` UI listener exists but backend never emits it.
5. Hotkey clear cannot disable hotkeys because empty values normalize back to defaults.
6. Mouse buttons can be captured in the UI but are not supported by the backend shortcut model.

---

# 11. Porting boundary recommendations for A3/P3

## 11.1 Must remain host-side desktop capabilities

These are inherently local Windows desktop operations:

- global hotkey registration and conflict detection
- UIA selection/document capture
- clipboard read/write/restore
- Ctrl+C/Ctrl+V/Enter injection
- modifier-release detection
- microphone capture
- audio playback
- always-on-top transparent overlay windows
- tray icon and popup positioning
- monitor/work-area/DPI calculations
- sleep/resume notification handling
- webview heartbeat/reload/process recovery
- autostart registry integration

## 11.2 Strong daemon/capability-plane candidates

Move or mediate through klanker daemon capability calls:

- provider registry and provider mutation authorization
- secrets and key-use operations
- chat streaming/model invocation
- model listing
- STT transcription and refinement
- TTS provider synthesis
- TTS provider configuration/voices/models
- history persistence/search/sync if klanker owns traces/history
- update policy/metadata if klanker-desktop has its own release channel
- agent speak/stop control currently in `server.rs`

## 11.3 Minimum functional compatibility checklist

A faithful port must preserve or consciously replace:

1. capture selection **before** focusing overlay. UIA first, clipboard-mutating Ctrl+C fallback second. restore clipboard after copy/injection, including empty/non-text edge cases if possible. modifier-release wait before focus/injection. normalized fractional multi-monitor positioning and negative-origin monitors. hidden prewarmed webviews for fast overlay display. blur-hide delay and drag/settings suppression. dynamic content height → native window resize/clamping. tray popup anchoring/flipping/clamping and focus retry.
10. heartbeat watchdog including hidden-throttling semantics and restart rate limit.
11. STT toggle semantics and state events.
12. TTS stop-toggle semantics, session invalidation, phrase queueing, playback state events.
13. read-selection vs read-latest capture differences.
14. overlay draft TTL and history browsing behavior.
15. markdown sanitization.
16. migration behavior for settings/history if user data must carry over.

## 11.4 Highest-risk omissions if only shallow-ported

These are easy to miss and likely to be rediscovered mid-implementation:

- plaintext fallback key files despite README claims.
- confused-deputy key exfiltration through provider base-URL mutation.
- invalid hotkey parse aborts **all** hotkey registration.
- mouse-button capture in settings creates unsupported shortcuts.
- unmatched global shortcut falls through to overlay toggle.
- tray menu height must be re-anchored asynchronously after frontend measurement.
- hidden webviews may throttle JS; watchdog intentionally tolerates stale hidden pulses.
- watchdog restart is rate-limited per 45 seconds, not strictly once ever.
- overlay transparent shadow clipping is why large transparent padding exists in CSS.
- static settings window loads `/`, not `/settings`; frontend switches by window label.
- CSP intentionally blocks direct frontend network access.
- `abort_chat` exists but is unused in the UI.
- attachments are session-only and not persisted in history.
- custom TTS API-key path is effectively dead because `read_tts_key("custom")` always returns empty.
- STT recording has no maximum duration and stores all samples in memory.
- clipboard restoration does not preserve non-text clipboard contents or reliably restore an originally empty clipboard.
- settings save is not truly atomic because it copies over the target rather than renaming.
- normal CI does not run Rust tests.
- dev/build scripts force-kill any `dumbo.exe`.

---

## Final assessment

The valuable parts for A3/P3 are not merely the Svelte overlay visuals. The hard-won logic is in the interaction edges:

- Windows modifier/focus timing
- UIA/clipboard capture ordering
- fractional multi-monitor placement
- tray focus/anchoring
- hidden WebView heartbeat policy
- sleep/resume reload and restart rate limiting
- dictation injection clipboard choreography

Those should be ported deliberately as host capabilities. Conversely, providers/secrets/model calls/history/agent control are currently intertwined in the same Rust process and broad webview IPC surface; they need redesign around the klanker daemon capability plane rather than mechanical copying.