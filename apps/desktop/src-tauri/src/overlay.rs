//! Quick-ask overlay window mechanics — Wave P3b port of dumbo
//! `src-tauri/src/overlay.rs` (docs/research/dumbo-port-inventory.md §1).
//!
//! What was ported:
//! - 728×≥108 frameless/transparent/always-on-top/skip-taskbar/shadow-less
//!   window, pre-warmed hidden, lazily rebuildable as the recovery path.
//! - Fractional multi-monitor placement: the window position is persisted as
//!   normalized fractions of the monitor work area plus the monitor origin,
//!   so a dragged overlay reappears at the same spot even on a negative-origin
//!   left monitor (`axis_pos`/`axis_frac` round-trip in physical pixels).
//! - Drag persistence: `Moved` events arm `DRAG_MOVED`, a debounced finish
//!   writes the anchor into `desktop.json` (skip-write below 0.002 delta).
//! - `wait_modifiers_released`: Alt+Space is still held when the global
//!   shortcut fires on Pressed — focusing then turns the next letter into an
//!   Alt+mnemonic (Windows beep, char swallowed).
//! - `harden_overlay_hwnd`: frameless windows still keep a system menu;
//!   clearing WS_SYSMENU kills the same Alt-mnemonic beep.
//! - Blur-hide with a 160 ms delay + drag suppression so a mid-drag blur does
//!   not fold the window away.
//! - `present_overlay` ordering: modifiers wait → `host.selection.read`
//!   capture (selection BEFORE focus is stolen) → show+focus → emit ready.
//!
//! What was cut (klanker already owns it or does not have the feature):
//! - Tray-menu/settings/splash windows (`tray.rs`/`splash.rs` cover them),
//!   `OPENING_SETTINGS` blur suppression (no settings window),
//!   `register_hotkeys`/`handle_global_shortcut`/`normalize_hotkey`
//!   multi-hotkey machinery — `quick_ask.rs` registers one validated
//!   accelerator via `on_shortcut`, so dumbo's fallthrough-to-overlay bug is
//!   unrepresentable. DE modifier-name tolerance was folded into
//!   `quick_ask::validate_shortcut` instead.
//! - tokio scheduling — this crate has no tokio dep, so debounce timers run
//!   on short-lived `std::thread`s guarded by the same generation counters.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub const OVERLAY_LABEL: &str = crate::quick_ask::QUICK_ASK_LABEL;
pub const OVERLAY_WIDTH: f64 = 728.0;
pub const OVERLAY_MIN_HEIGHT: f64 = 108.0;
pub const OVERLAY_MAX_HEIGHT: f64 = 640.0;

/// Carries the pre-focus capture context (`{selection, clipboard,
/// provenance}` + `error` on capture failure) to the overlay document.
pub const OVERLAY_READY_EVENT: &str = "klanker:overlay-ready";
/// Broadcast when the overlay folds away — the document uses it to start the
/// live-draft TTL clock.
pub const OVERLAY_HIDDEN_EVENT: &str = "klanker:overlay-hidden";

/// Relative cursor→window gap for monitor hit-testing (dumbo +8px inset).
const MONITOR_PROBE_INSET: f64 = 8.0;
/// Anchored fractions closer than this count as "unchanged" — avoids a
/// desktop.json write on every sub-pixel wobble of a drag.
const ANCHOR_SKIP_DELTA: f64 = 0.002;
/// Blur → hide grace. Instant-hide on blur makes transient focus loss (Alt
/// release, menu popups) fold the window mid-flow.
const BLUR_HIDE_DELAY: Duration = Duration::from_millis(160);
/// Debounce after the last `Moved` before the drag is considered finished.
const DRAG_SETTLE_MS: u64 = 180;
/// Long-deadline fallback if the OS never emits a trailing `Moved`.
const DRAG_FALLBACK_MS: u64 = 2500;

const ANCHOR_KEY: &str = "overlay";

static POSITIONING: AtomicBool = AtomicBool::new(false);
static POSITIONING_GEN: AtomicU64 = AtomicU64::new(0);
static OVERLAY_DRAGGING: AtomicBool = AtomicBool::new(false);
static DRAG_GEN: AtomicU64 = AtomicU64::new(0);
static DRAG_MOVED: AtomicBool = AtomicBool::new(false);

// ---------------------------------------------------------------------------
// window lookup
// ---------------------------------------------------------------------------

fn overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window(OVERLAY_LABEL)
        .ok_or_else(|| "quick-ask window is missing".to_string())
}

pub(crate) fn overlay_visible(app: &AppHandle) -> bool {
    overlay_window(app)
        .ok()
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

/// Create or reuse the hidden pre-warmed spotlight window. A dead webview is
/// recreated here — lazy rebuild IS the watchdog's recovery path.
pub fn ensure_overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        harden_overlay_hwnd(&window);
        return Ok(window);
    }
    let window = build_overlay_window(app)?;
    attach_window_events(app, &window);
    harden_overlay_hwnd(&window);
    Ok(window)
}

/// The actual `WebviewWindowBuilder` — the dumbo chrome spec (frameless /
/// transparent / always-on-top / skip-taskbar / shadow-less, prewarmed
/// hidden at 728×108).
fn build_overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    WebviewWindowBuilder::new(
        app,
        OVERLAY_LABEL,
        WebviewUrl::App("index.html?view=quick-ask".into()),
    )
    .title("Klanker Quick Ask")
    .inner_size(OVERLAY_WIDTH, OVERLAY_MIN_HEIGHT)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .visible(false)
    .focused(false)
    .build()
    .map_err(|e| format!("create quick-ask window: {e}"))
}

/// Pre-warm at setup so the first hotkey press is a focus operation, not a
/// WebView2 cold start.
pub fn setup_overlay(app: &AppHandle) -> Result<(), String> {
    ensure_overlay_window(app).map(|_| ())
}

// ---------------------------------------------------------------------------
// fractional anchor persistence (desktop.json "overlay" section)
// ---------------------------------------------------------------------------

/// Normalized-fraction anchor inside a monitor work area. Physical pixels
/// throughout: scale factors differ per monitor, so logical storage would
/// round-trip wrong after a monitor swap.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OverlayAnchor {
    pub anchored: bool,
    pub fx: f64,
    pub fy: f64,
    /// Physical work-area origin of the monitor the anchor belongs to.
    pub last_x: Option<i32>,
    pub last_y: Option<i32>,
}

impl Default for OverlayAnchor {
    /// Unanchored = centered on the cursor monitor (dumbo's 0.5/0.5
    /// fallback), not the derived 0.0/0.0 top-left.
    fn default() -> Self {
        Self {
            anchored: false,
            fx: 0.5,
            fy: 0.5,
            last_x: None,
            last_y: None,
        }
    }
}

impl Serialize for OverlayAnchor {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut m = s.serialize_map(Some(5))?;
        m.serialize_entry("anchored", &self.anchored)?;
        m.serialize_entry("fx", &self.fx)?;
        m.serialize_entry("fy", &self.fy)?;
        m.serialize_entry("last_x", &self.last_x)?;
        m.serialize_entry("last_y", &self.last_y)?;
        m.end()
    }
}

impl<'de> Deserialize<'de> for OverlayAnchor {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // Tolerant: unknown keys ignored, everything defaults.
        let v = Value::deserialize(d)?;
        Ok(Self::from_value(&v))
    }
}

impl OverlayAnchor {
    fn from_value(v: &Value) -> Self {
        Self {
            anchored: v.get("anchored").and_then(|x| x.as_bool()).unwrap_or(false),
            fx: v.get("fx").and_then(|x| x.as_f64()).unwrap_or(0.5),
            fy: v.get("fy").and_then(|x| x.as_f64()).unwrap_or(0.5),
            last_x: v
                .get("last_x")
                .and_then(|x| x.as_i64())
                .map(|x| x as i32),
            last_y: v
                .get("last_y")
                .and_then(|x| x.as_i64())
                .map(|y| y as i32),
        }
    }
}

fn clamp_unit(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.5
    }
}

/// Position from fraction: `origin + travel * frac` where travel is the
/// free space left after the window span. Ported verbatim from dumbo.
pub(crate) fn axis_pos(origin: f64, span: f64, win: f64, frac: f64) -> f64 {
    let travel = (span - win).max(0.0);
    origin + travel * clamp_unit(frac)
}

/// Inverse of `axis_pos`; degenerate spans (window ≥ work area) answer 0.5.
pub(crate) fn axis_frac(origin: f64, span: f64, win: f64, pos: f64) -> f64 {
    let travel = span - win;
    if travel <= 0.0 {
        return 0.5;
    }
    clamp_unit((pos - origin) / travel)
}

/// dumbo `persist_overlay_anchor_from_window`'s skip-write check, factored
/// out of the window call so the delta semantics are unit-testable.
pub(crate) fn anchor_write_needed(current: &OverlayAnchor, next: &OverlayAnchor) -> bool {
    !(current.anchored
        && (current.fx - next.fx).abs() < ANCHOR_SKIP_DELTA
        && (current.fy - next.fy).abs() < ANCHOR_SKIP_DELTA
        && current.last_x == next.last_x
        && current.last_y == next.last_y)
}

pub(crate) fn anchor_from_desktop_map(map: &Map<String, Value>) -> OverlayAnchor {
    map.get(ANCHOR_KEY)
        .map(OverlayAnchor::from_value)
        .unwrap_or_default()
}

pub(crate) fn load_anchor_at(host_dir: &std::path::Path) -> OverlayAnchor {
    crate::quick_ask::read_desktop_json_at(host_dir)
        .ok()
        .map(|map| anchor_from_desktop_map(&map))
        .unwrap_or_default()
}

pub(crate) fn save_anchor_at(host_dir: &std::path::Path, anchor: &OverlayAnchor) -> Result<(), String> {
    crate::quick_ask::update_desktop_json_at(host_dir, |map| {
        map.insert(
            ANCHOR_KEY.to_string(),
            serde_json::to_value(anchor).unwrap_or_else(|_| json!({})),
        );
    })
}

fn load_anchor() -> OverlayAnchor {
    crate::desktop_host_dir()
        .map(|dir| load_anchor_at(&dir))
        .unwrap_or_default()
}

fn persist_overlay_anchor_from_window(app: &AppHandle) -> Result<(), String> {
    if !DRAG_MOVED.load(Ordering::SeqCst) {
        return Ok(());
    }
    let window = overlay_window(app)?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let monitor = window
        .monitor_from_point(
            pos.x as f64 + MONITOR_PROBE_INSET,
            pos.y as f64 + MONITOR_PROBE_INSET,
        )
        .ok()
        .flatten()
        .or_else(|| monitor_fallback(&window))
        .ok_or_else(|| "no monitor found".to_string())?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (win_w, win_h) = overlay_size_px(&window, scale);
    let next = OverlayAnchor {
        anchored: true,
        fx: axis_frac(
            area.position.x as f64,
            area.size.width as f64,
            win_w,
            pos.x as f64,
        ),
        fy: axis_frac(
            area.position.y as f64,
            area.size.height as f64,
            win_h,
            pos.y as f64,
        ),
        last_x: Some(area.position.x),
        last_y: Some(area.position.y),
    };
    let host_dir = crate::desktop_host_dir()?;
    let current = load_anchor_at(&host_dir);
    if !anchor_write_needed(&current, &next) {
        return Ok(());
    }
    save_anchor_at(&host_dir, &next)
}

// ---------------------------------------------------------------------------
// placement
// ---------------------------------------------------------------------------

fn overlay_size_px(window: &WebviewWindow, scale: f64) -> (f64, f64) {
    window
        .outer_size()
        .ok()
        .map(|size| (size.width as f64, size.height as f64))
        .filter(|(w, h)| *w > 1.0 && *h > 1.0)
        .unwrap_or((OVERLAY_WIDTH * scale, OVERLAY_MIN_HEIGHT * scale))
}

fn monitor_fallback(window: &WebviewWindow) -> Option<Monitor> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
}

/// Find the monitor whose work area starts at `origin` — the persisted
/// anchor's monitor identity survives reconnects where an index would not.
fn monitor_from_origin(window: &WebviewWindow, origin: (i32, i32)) -> Option<Monitor> {
    let x = origin.0 as f64 + MONITOR_PROBE_INSET;
    let y = origin.1 as f64 + MONITOR_PROBE_INSET;
    window.monitor_from_point(x, y).ok().flatten().or_else(|| {
        window.available_monitors().ok().and_then(|monitors| {
            monitors.into_iter().find(|monitor| {
                let area = monitor.work_area();
                area.position.x == origin.0 && area.position.y == origin.1
            })
        })
    })
}

fn cursor_monitor(window: &WebviewWindow) -> Option<Monitor> {
    window
        .cursor_position()
        .ok()
        .and_then(|pos| window.monitor_from_point(pos.x, pos.y).ok().flatten())
        .or_else(|| monitor_fallback(window))
}

/// `set_position` that suppresses the `Moved`→drag bookkeeping for 80 ms —
/// programmatic placement must not be mistaken for a user drag.
fn set_overlay_pos(window: &WebviewWindow, x: f64, y: f64) -> Result<(), String> {
    POSITIONING.store(true, Ordering::SeqCst);
    let gen = POSITIONING_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let result = window
        .set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
        .map_err(|e| e.to_string());
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(80));
        if POSITIONING_GEN.load(Ordering::SeqCst) == gen {
            POSITIONING.store(false, Ordering::SeqCst);
        }
    });
    result
}

fn place_on_monitor(
    window: &WebviewWindow,
    monitor: &Monitor,
    fx: f64,
    fy: f64,
) -> Result<(), String> {
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (win_w, win_h) = overlay_size_px(window, scale);
    let x = axis_pos(area.position.x as f64, area.size.width as f64, win_w, fx);
    let y = axis_pos(area.position.y as f64, area.size.height as f64, win_h, fy);
    set_overlay_pos(window, x, y)
}

fn clamp_overlay_into_work_area(window: &WebviewWindow) -> Result<(), String> {
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let monitor = window
        .monitor_from_point(pos.x as f64, pos.y as f64)
        .ok()
        .flatten()
        .or_else(|| monitor_fallback(window))
        .ok_or_else(|| "no monitor found".to_string())?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (win_w, win_h) = overlay_size_px(&window, scale);
    let min_x = area.position.x as f64;
    let min_y = area.position.y as f64;
    let max_x = (min_x + area.size.width as f64 - win_w).max(min_x);
    let max_y = (min_y + area.size.height as f64 - win_h).max(min_y);
    let x = (pos.x as f64).clamp(min_x, max_x);
    let y = (pos.y as f64).clamp(min_y, max_y);
    if (x - pos.x as f64).abs() < 0.5 && (y - pos.y as f64).abs() < 0.5 {
        return Ok(());
    }
    set_overlay_pos(window, x, y)
}

/// Anchored monitors win (identity via work-area origin); otherwise the
/// overlay follows the cursor monitor at centered fractions.
pub fn position_overlay(app: &AppHandle) -> Result<(), String> {
    let window = overlay_window(app)?;
    let anchor = load_anchor();
    let monitor = if anchor.anchored {
        match (anchor.last_x, anchor.last_y) {
            (Some(x), Some(y)) => monitor_from_origin(&window, (x, y)),
            _ => None,
        }
        .or_else(|| cursor_monitor(&window))
    } else {
        cursor_monitor(&window)
    }
    .ok_or_else(|| "no monitor found".to_string())?;
    let (fx, fy) = if anchor.anchored {
        (anchor.fx, anchor.fy)
    } else {
        (0.5, 0.5)
    };
    place_on_monitor(&window, &monitor, fx, fy)
}

// ---------------------------------------------------------------------------
// drag bookkeeping
// ---------------------------------------------------------------------------

fn finish_overlay_drag(app: &AppHandle) {
    if POSITIONING.load(Ordering::SeqCst) || !overlay_visible(app) {
        OVERLAY_DRAGGING.store(false, Ordering::SeqCst);
        DRAG_MOVED.store(false, Ordering::SeqCst);
        return;
    }
    let _ = persist_overlay_anchor_from_window(app);
    DRAG_MOVED.store(false, Ordering::SeqCst);
    OVERLAY_DRAGGING.store(false, Ordering::SeqCst);
    if let Ok(window) = overlay_window(app) {
        let _ = window.set_focus();
    }
}

fn schedule_drag_finish(app: &AppHandle, delay_ms: u64) {
    let gen = DRAG_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(delay_ms));
        if DRAG_GEN.load(Ordering::SeqCst) != gen {
            return;
        }
        finish_overlay_drag(&app);
    });
}

fn on_overlay_moved(app: &AppHandle) {
    if POSITIONING.load(Ordering::SeqCst) || !overlay_visible(app) {
        return;
    }
    OVERLAY_DRAGGING.store(true, Ordering::SeqCst);
    DRAG_MOVED.store(true, Ordering::SeqCst);
    schedule_drag_finish(app, DRAG_SETTLE_MS);
}

fn attach_window_events(app: &AppHandle, window: &WebviewWindow) {
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_) => on_overlay_moved(&handle),
        WindowEvent::Focused(false) => {
            if OVERLAY_DRAGGING.load(Ordering::SeqCst) {
                return;
            }
            let handle = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(BLUR_HIDE_DELAY);
                if OVERLAY_DRAGGING.load(Ordering::SeqCst) {
                    return;
                }
                if let Ok(window) = overlay_window(&handle) {
                    if !window.is_focused().unwrap_or(true) {
                        let _ = hide_overlay(&handle);
                    }
                }
            });
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = hide_overlay(&handle);
        }
        _ => {}
    });
}

// ---------------------------------------------------------------------------
// hotkey-debounced present path
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod win_user {
    #[link(name = "user32")]
    extern "system" {
        pub fn GetAsyncKeyState(vKey: i32) -> i16;
        pub fn GetWindowLongPtrW(hWnd: isize, nIndex: i32) -> isize;
        pub fn SetWindowLongPtrW(hWnd: isize, nIndex: i32, dwNewLong: isize) -> isize;
    }
}

/// Alt+Space is still down when the global shortcut fires on Pressed.
/// Focusing then makes the next letter an Alt+mnemonic → Windows beep, char
/// gone. Polls (10 ms × 80) until every modifier the hotkey could involve is
/// physically released.
fn wait_modifiers_released() {
    #[cfg(windows)]
    {
        const VK_CONTROL: i32 = 0x11;
        const VK_MENU: i32 = 0x12;
        const VK_SPACE: i32 = 0x20;
        const VK_LWIN: i32 = 0x5B;
        const VK_RWIN: i32 = 0x5C;
        for _ in 0..80 {
            let down = |vk: i32| unsafe { win_user::GetAsyncKeyState(vk) as u16 & 0x8000 != 0 };
            if !down(VK_MENU)
                && !down(VK_CONTROL)
                && !down(VK_SPACE)
                && !down(VK_LWIN)
                && !down(VK_RWIN)
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// Frameless windows still keep a system menu; Alt+Space / Alt+letter then
/// beeps. Clearing WS_SYSMENU kills it. Idempotent, Windows-only.
pub fn harden_overlay_hwnd(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        const GWL_STYLE: i32 = -16;
        const WS_SYSMENU: isize = 0x0008_0000;
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = hwnd.0 as isize;
        unsafe {
            let style = win_user::GetWindowLongPtrW(hwnd, GWL_STYLE);
            win_user::SetWindowLongPtrW(hwnd, GWL_STYLE, style & !WS_SYSMENU);
        }
    }
    let _ = window;
}

// ---------------------------------------------------------------------------
// show / hide / present
// ---------------------------------------------------------------------------

/// `Ok(false)` = watchdog gated the show (dead webview being recovered).
fn show_overlay_window(app: &AppHandle) -> Result<bool, String> {
    if !crate::watchdog::allow_show(app, OVERLAY_LABEL) {
        return Ok(false);
    }
    let window = ensure_overlay_window(app)?;
    position_overlay(app)?;
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(true)
}

/// `Ok(false)` when the window is absent (never built / destroyed pending
/// rebuild) — hide stays idempotent for hotkey and RPC callers alike.
pub fn hide_overlay(app: &AppHandle) -> Result<bool, String> {
    let Some(window) = app.get_webview_window(OVERLAY_LABEL) else {
        return Ok(false);
    };
    window.hide().map_err(|e| e.to_string())?;
    let _ = app.emit(OVERLAY_HIDDEN_EVENT, ());
    Ok(true)
}

/// What one present attempt did — surfaced to `host.overlay.show` so the RPC
/// result tells the truth instead of assuming the window painted.
pub struct PresentOutcome {
    /// `false` when the watchdog gated the show (dead webview recovering).
    pub shown: bool,
    /// The `klanker:overlay-ready` payload actually emitted.
    pub context: Value,
}

/// dumbo `present_overlay`, synchronous so `host.overlay.show` can report
/// the real outcome: wait for the user to release the hotkey modifiers →
/// capture the selection BEFORE the overlay steals focus → show+focus →
/// emit the ready context. The hotkey path wraps it in `present_overlay`.
pub fn present_overlay_blocking(app: &AppHandle) -> Result<PresentOutcome, String> {
    wait_modifiers_released();
    let context = match crate::selection::capture_context() {
        Ok(payload) => serde_json::to_value(&payload)
            .unwrap_or_else(|_| json!({"selection":null,"clipboard":null,"provenance":"none"})),
        Err(err) => json!({
            "selection": null,
            "clipboard": null,
            "provenance": "error",
            "error": err.message,
        }),
    };
    let shown = show_overlay_window(app)?;
    // Compat signal for the legacy "opened" contract; overlay-ready is the
    // authoritative context carrier.
    let _ = app.emit("klanker:quick-ask-open", ());
    let _ = app.emit(OVERLAY_READY_EVENT, &context);
    Ok(PresentOutcome { shown, context })
}

pub fn present_overlay(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(err) = present_overlay_blocking(&app) {
            eprintln!("quick-ask present failed: {err}");
        }
    });
}

/// dumbo `on_hotkey`: visible → hide, else present. The `quick_ask` enabled
/// gate + main-window fallback wraps this in `quick_ask::toggle_quick_ask`.
pub fn toggle(app: &AppHandle) {
    if overlay_visible(app) {
        let _ = hide_overlay(app);
        return;
    }
    present_overlay(app);
}

/// Synchronous toggle for `host.overlay.toggle` — the RPC result must name
/// the end state.
pub fn toggle_blocking(app: &AppHandle) -> Result<Value, String> {
    if overlay_visible(app) {
        let hid = hide_overlay(app)?;
        Ok(json!({ "visible": false, "hid": hid }))
    } else {
        provider_show(app)
    }
}

// ---------------------------------------------------------------------------
// host.overlay.* provider entry points (host_rpc.rs)
// ---------------------------------------------------------------------------

/// `host.overlay.show` — full present flow. Errors when the watchdog gated
/// the window: the verb failed, so the RPC must not claim success.
pub fn provider_show(app: &AppHandle) -> Result<Value, String> {
    let outcome = present_overlay_blocking(app)?;
    if !outcome.shown {
        return Err("quick-ask gated by the webview watchdog; recovery in progress".into());
    }
    Ok(json!({
        "visible": true,
        "provenance": outcome.context.get("provenance").cloned().unwrap_or(json!("none")),
    }))
}

/// `host.overlay.hide`.
pub fn provider_hide(app: &AppHandle) -> Result<Value, String> {
    let hid = hide_overlay(app)?;
    Ok(json!({ "visible": false, "hid": hid }))
}

/// `host.overlay.query` — truthful window state; never simulates.
pub fn provider_query(app: &AppHandle) -> Result<Value, String> {
    Ok(match app.get_webview_window(OVERLAY_LABEL) {
        Some(window) => {
            let position = window
                .outer_position()
                .ok()
                .map(|p| json!({ "x": p.x, "y": p.y }));
            let size = window
                .outer_size()
                .ok()
                .map(|s| json!({ "width": s.width, "height": s.height }));
            let scale = window
                .current_monitor()
                .ok()
                .flatten()
                .map(|m| m.scale_factor());
            json!({
                "exists": true,
                "visible": window.is_visible().unwrap_or(false),
                "focused": window.is_focused().unwrap_or(false),
                "position": position,
                "size": size,
                "scaleFactor": scale,
            })
        }
        None => json!({
            "exists": false,
            "visible": false,
            "focused": false,
            "position": null,
            "size": null,
            "scaleFactor": null,
        }),
    })
}

// ---------------------------------------------------------------------------
// commands (overlay document → shell)
// ---------------------------------------------------------------------------

/// Overlay self-resize: the document reports its measured height; the shell
/// clamps to [108, 640] logical and re-fits the window inside the work area.
/// Width resets to 728 on every report (dumbo parity: logical set_size while
/// outer_size tracks physical).
#[tauri::command]
pub fn set_overlay_height(app: AppHandle, height: f64) -> Result<(), String> {
    let window = overlay_window(&app)?;
    let clamped = height.max(OVERLAY_MIN_HEIGHT).min(OVERLAY_MAX_HEIGHT);
    window
        .set_size(LogicalSize::new(OVERLAY_WIDTH, clamped))
        .map_err(|e| e.to_string())?;
    clamp_overlay_into_work_area(&window)
}

/// Frontend-initiated drag start (pointer down on the drag handle, right
/// before `startDragging`): suppresses blur-hide and clears the moved flag.
#[tauri::command]
pub fn begin_overlay_drag(app: AppHandle) {
    DRAG_MOVED.store(false, Ordering::SeqCst);
    OVERLAY_DRAGGING.store(true, Ordering::SeqCst);
    schedule_drag_finish(&app, DRAG_FALLBACK_MS);
}

/// Frontend drag end (pointer up): cancels the fallback and finishes now —
/// persists the anchor if the window actually moved, then refocuses.
#[tauri::command]
pub fn end_overlay_drag(app: AppHandle) {
    DRAG_GEN.fetch_add(1, Ordering::SeqCst);
    finish_overlay_drag(&app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "klanker-overlay-{tag}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn axis_roundtrip_center() {
        let pos = axis_pos(100.0, 1000.0, 200.0, 0.5);
        assert!((pos - 500.0).abs() < 1e-9);
        assert!((axis_frac(100.0, 1000.0, 200.0, pos) - 0.5).abs() < 1e-9);
    }

    #[test]
    fn axis_upper_third() {
        let pos = axis_pos(0.0, 1000.0, 100.0, 0.28);
        assert!((pos - 252.0).abs() < 1e-9);
        assert!((axis_frac(0.0, 1000.0, 100.0, pos) - 0.28).abs() < 1e-9);
    }

    #[test]
    fn axis_clamps_and_no_travel() {
        assert_eq!(axis_pos(10.0, 100.0, 200.0, 0.8), 10.0);
        assert_eq!(axis_frac(10.0, 100.0, 200.0, 40.0), 0.5);
        assert_eq!(axis_pos(0.0, 100.0, 20.0, 2.0), 80.0);
        assert_eq!(axis_frac(0.0, 100.0, 20.0, -50.0), 0.0);
    }

    #[test]
    fn negative_origin_left_monitor() {
        let pos = axis_pos(-1920.0, 1920.0, 728.0, 0.5);
        let frac = axis_frac(-1920.0, 1920.0, 728.0, pos);
        assert!((frac - 0.5).abs() < 1e-9);
        assert!(pos < 0.0);
    }

    #[test]
    fn anchor_skip_delta_gates_unmoved_writes() {
        let base = OverlayAnchor {
            anchored: true,
            fx: 0.5,
            fy: 0.4,
            last_x: Some(0),
            last_y: Some(0),
        };
        // Sub-delta wobble on the same monitor: no write.
        let wobble = OverlayAnchor {
            fx: 0.5 + ANCHOR_SKIP_DELTA * 0.5,
            fy: 0.4 - ANCHOR_SKIP_DELTA * 0.5,
            ..base
        };
        assert!(!anchor_write_needed(&base, &wobble));
        // Past the delta: write.
        let moved = OverlayAnchor {
            fx: 0.5 + ANCHOR_SKIP_DELTA * 2.0,
            ..base
        };
        assert!(anchor_write_needed(&base, &moved));
        // Same fractions, different monitor: write (monitor identity moved).
        let other_monitor = OverlayAnchor {
            last_x: Some(-1920),
            ..base
        };
        assert!(anchor_write_needed(&base, &other_monitor));
        // Unanchored current always rewrites (first drag must land).
        let mut unanchored = base;
        unanchored.anchored = false;
        assert!(anchor_write_needed(&unanchored, &wobble));
    }

    #[test]
    fn anchor_desktop_section_round_trips_and_preserves_other_keys() {
        let tmp = TempDir::new("anchor");
        fs::write(
            tmp.0.join("desktop.json"),
            r#"{"quick_ask":{"enabled":true,"shortcut":"Alt+Space"},"unrelated":{"keep":true}}"#,
        )
        .unwrap();
        let anchor = OverlayAnchor {
            anchored: true,
            fx: 0.25,
            fy: 0.75,
            last_x: Some(-1920),
            last_y: Some(0),
        };
        save_anchor_at(&tmp.0, &anchor).unwrap();
        assert_eq!(load_anchor_at(&tmp.0), anchor);
        let saved: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(tmp.0.join("desktop.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["quick_ask"]["shortcut"], "Alt+Space");
        assert_eq!(saved["unrelated"]["keep"], true);
        assert_eq!(saved["overlay"]["last_x"], -1920);
    }

    #[test]
    fn anchor_section_absent_or_corrupt_defaults_to_centered() {
        let tmp = TempDir::new("anchor-default");
        assert_eq!(load_anchor_at(&tmp.0), OverlayAnchor::default());
        fs::write(tmp.0.join("desktop.json"), r#"{"overlay":"bogus"}"#).unwrap();
        let anchor = load_anchor_at(&tmp.0);
        assert!(!anchor.anchored);
        assert_eq!(anchor.fx, 0.5);
    }

    #[test]
    fn corrupt_desktop_json_is_never_overwritten_by_anchor_save() {
        let tmp = TempDir::new("anchor-corrupt");
        let path = tmp.0.join("desktop.json");
        fs::write(&path, "{not json").unwrap();
        assert!(save_anchor_at(&tmp.0, &OverlayAnchor::default()).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not json");
    }
}
