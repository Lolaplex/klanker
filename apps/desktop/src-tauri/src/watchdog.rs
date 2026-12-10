//! WebView resilience supervisor — port of dumbo `src-tauri/src/watchdog.rs`
//! (docs/research/dumbo-port-inventory.md §3), Wave P3a.
//!
//! The workbench (`main`) and the spotlight overlay (`quick-ask`) are
//! webviews. When the renderer dies or wedges after sleep, nothing on screen
//! can recover it. This thread lives in the Rust process: it injects a pulse
//! call into every watched webview, reloads them once on sleep/resume or a
//! detected death, and a webview that does not come back flips the watchdog
//! into a *gated* state — `allow_show` then refuses to paint a window the
//! user would see as blank, and the failure is surfaced loudly via the
//! `klanker:webview-state` event + `watchdog_status` command.
//!
//! ## Ported vs adapted
//!
//! Kept from dumbo:
//! - the pure `decide()` policy (boot grace, never-pulsed ⇒ dead,
//!   visible-stale ⇒ dead, hidden-stale tolerated, recovery freshness
//!   window) and its test suite;
//! - sleep/resume detection: >=8s loop-gap plus the Windows
//!   `RegisterSuspendResumeNotification` callback;
//! - `allow_show` gating and the `webview_pulse` command whose label comes
//!   from the calling `WebviewWindow` (unspoofable);
//! - single-recovery semantics: one bounded recovery per incident.
//!
//! Adapted for klanker:
//! - **Pulse mechanism:** dumbo's frontend invoked `webview_pulse` every
//!   1.5 s. Klanker owns multiple webviews (workbench + overlay), so the
//!   watchdog injects the pulse itself via `WebviewWindow::eval` each
//!   tick — a dead or hung renderer never runs the injected script, which
//!   is the same detection power with zero frontend changes.
//! - **Escalation:** dumbo restarted the whole process once per 45 s stamp
//!   window, then exited. Klanker owns a resident `klanker serve` child and
//!   a tray lifecycle, so the process-restart hammer is replaced by the
//!   gate: detect → ONE reload recovery → latch dead + fail loud. A later
//!   suspend/resume (or the manual `watchdog_recover` command) buys exactly
//!   one fresh attempt — bounded per incident, never a restart loop.
//! - **Cut:** restart stamp file, `request_restart`, `app.exit(1)`,
//!   MessageBoxW/i18n user dialog. Their role (no unbounded restart, fail
//!   loud) is carried by `GATED` + the status surface.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// Watched webview labels. `splash` is transient (self-closing data-url) and
/// deliberately excluded — same ruling as dumbo.
const WATCHED: &[&str] = &["main", "quick-ask"];

/// Injected heartbeat: the page reaches back through Tauri IPC so the
/// command's `WebviewWindow` argument pins the true label. Errors are
/// swallowed page-side; a wedged renderer simply never produces the pulse.
const PULSE_JS: &str =
    "try{var t=window.__TAURI__;if(t&&t.core&&t.core.invoke){\
     t.core.invoke(\"webview_pulse\").then(function(){},function(){})}}catch(e){}";

static PULSES: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static RECOVERY_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// Pulses before this instant are the pre-reload page and do not count.
static ACCEPT_AFTER: Mutex<Option<Instant>> = Mutex::new(None);
static BOOT: OnceLock<Instant> = OnceLock::new();
/// Latched terminal state for an incident: recovery was attempted and the
/// webview did not come back. Cleared by a new (bounded) recovery attempt.
static GATED: AtomicBool = AtomicBool::new(false);
static RESUME_FLAG: AtomicBool = AtomicBool::new(false);
/// Total recovery attempts — surfaced in `watchdog_status` so "single
/// recovery" is measurable, not asserted.
static RECOVERY_ATTEMPTS: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy)]
struct Limits {
    boot_grace: Duration,
    visible_dead: Duration,
    recovery_wait: Duration,
    sleep_gap: Duration,
    pulse_ignore: Duration,
}

fn limits() -> Limits {
    if cfg!(debug_assertions) {
        Limits {
            boot_grace: Duration::from_secs(30),
            visible_dead: Duration::from_secs(8),
            recovery_wait: Duration::from_secs(12),
            sleep_gap: Duration::from_secs(8),
            pulse_ignore: Duration::from_millis(500),
        }
    } else {
        Limits {
            boot_grace: Duration::from_secs(10),
            visible_dead: Duration::from_secs(4),
            recovery_wait: Duration::from_secs(6),
            sleep_gap: Duration::from_secs(8),
            pulse_ignore: Duration::from_millis(500),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Decision {
    None,
    /// Detection fired — run the single bounded recovery (reload).
    Recover,
    /// Recovery finished and every watched webview pulsed again.
    Healthy,
    /// The recovery window elapsed without fresh pulses — the incident's
    /// one attempt is spent; latch the gate (no further automatic action).
    Gated,
}

#[derive(Clone, Copy)]
struct Win {
    visible_for: Option<Duration>,
    /// `None` = this webview has never pulsed (or pulses were cleared).
    last_pulse_age: Option<Duration>,
}

/// Pure policy. Sleep/resume and the gate latch are handled by the caller.
/// Same shape as dumbo `decide()` — `Restart` splits into `Recover` (the
/// attempt) and `Gated` (the post-attempt terminal).
fn decide(
    limits: Limits,
    boot_age: Duration,
    recovery_age: Option<Duration>,
    windows: &[Win],
) -> Decision {
    if windows.is_empty() {
        return Decision::None;
    }
    if let Some(age) = recovery_age {
        if age < limits.recovery_wait {
            return Decision::None;
        }
        let all_back = windows
            .iter()
            .all(|win| pulsed_since_recovery(limits, age, win));
        return if all_back {
            Decision::Healthy
        } else {
            Decision::Gated
        };
    }
    if boot_age < limits.boot_grace {
        return Decision::None;
    }
    if windows.iter().any(|win| win.last_pulse_age.is_none()) {
        return Decision::Recover;
    }
    for win in windows {
        let Some(visible_for) = win.visible_for else {
            continue;
        };
        let Some(pulse_age) = win.last_pulse_age else {
            return Decision::Recover;
        };
        if visible_for >= limits.visible_dead && pulse_age >= limits.visible_dead {
            return Decision::Recover;
        }
    }
    Decision::None
}

fn pulsed_since_recovery(limits: Limits, recovery_age: Duration, win: &Win) -> bool {
    match win.last_pulse_age {
        Some(age) => age + limits.pulse_ignore < recovery_age,
        None => false,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

#[tauri::command]
pub fn webview_pulse(window: tauri::WebviewWindow) {
    note_pulse(window.label().to_string());
}

fn note_pulse(label: String) {
    let now = Instant::now();
    let accept = lock(&ACCEPT_AFTER);
    if accept.is_some_and(|after| now < after) {
        return;
    }
    lock(&*PULSES).insert(label, now);
}

/// Ask the renderer for a pulse through host-injected script — immune to
/// page JS state and works for both bundled shells unchanged.
fn poke(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.eval(PULSE_JS);
    }
}

/// `false` = do not show. A webview that never came up gets one recovery
/// attempt instead of painting a blank window the user cannot close.
/// Called by `tray::show_main` and the quick-ask present path.
pub fn allow_show(app: &AppHandle, label: &str) -> bool {
    poke(app, label);
    if GATED.load(Ordering::SeqCst) {
        return false;
    }
    let limits = limits();
    let boot_age = BOOT.get().map(|boot| boot.elapsed()).unwrap_or_default();
    let recovering = lock(&RECOVERY_AT).is_some();
    if recovering || boot_age < limits.boot_grace {
        return true;
    }
    // A never-created window is absent, not dead — lazily building a fresh
    // webview IS the recovery path, so only an existing-but-silent window
    // trips the recovery gate.
    let exists = app.get_webview_window(label).is_some();
    if exists && lock(&*PULSES).get(label).is_none() {
        begin_recovery(app);
        return false;
    }
    true
}

// --- status surface --------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
struct WatchWindowStatus {
    label: String,
    visible: bool,
    /// Milliseconds since the last accepted pulse; `None` = never pulsed.
    last_pulse_age_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct WatchdogStatus {
    /// booting | ok | recovering | dead
    state: String,
    /// Total recovery attempts this process has run (bounded: at most one
    /// per incident — a resume event or a manual `watchdog_recover`).
    recovery_attempts: u64,
    watched: Vec<WatchWindowStatus>,
}

fn status_snapshot(app: &AppHandle) -> WatchdogStatus {
    let pulses = lock(&*PULSES).clone();
    let recovering = lock(&RECOVERY_AT).is_some();
    let boot_age = BOOT.get().map(|b| b.elapsed());
    let state = if GATED.load(Ordering::SeqCst) {
        "dead"
    } else if recovering {
        "recovering"
    } else if boot_age.map(|a| a < limits().boot_grace).unwrap_or(false) {
        "booting"
    } else {
        "ok"
    };
    let mut watched: Vec<WatchWindowStatus> = app
        .webview_windows()
        .keys()
        .filter(|label| WATCHED.contains(&label.as_str()))
        .map(|label| WatchWindowStatus {
            label: label.clone(),
            visible: app
                .get_webview_window(label)
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false),
            last_pulse_age_ms: pulses.get(label).map(|at| at.elapsed().as_millis() as u64),
        })
        .collect();
    watched.sort_by(|a, b| a.label.cmp(&b.label));
    WatchdogStatus {
        state: state.into(),
        recovery_attempts: RECOVERY_ATTEMPTS.load(Ordering::SeqCst),
        watched,
    }
}

/// Webview-facing status probe — the loud half of "fail, don't loop".
#[tauri::command]
pub fn watchdog_status(app: AppHandle) -> WatchdogStatus {
    status_snapshot(&app)
}

/// Operator-driven re-attempt: clears the gate and buys exactly one more
/// bounded recovery. The analog of `serve_restart` for the webview plane.
#[tauri::command]
pub fn watchdog_recover(app: AppHandle) -> WatchdogStatus {
    begin_recovery(&app);
    status_snapshot(&app)
}

fn emit_state(app: &AppHandle) {
    let _ = app.emit("klanker:webview-state", status_snapshot(app));
}

// --- supervisor ------------------------------------------------------------

pub fn start(app: &AppHandle) {
    let _ = BOOT.set(Instant::now());
    register_resume();
    let app = app.clone();
    std::thread::Builder::new()
        .name("klanker-watchdog".into())
        .spawn(move || run(app))
        .ok();
}

fn run(app: AppHandle) {
    let mut last = Instant::now();
    let mut visible_since: HashMap<String, Instant> = HashMap::new();
    let mut last_state: Option<String> = None;
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let gap = last.elapsed();
        last = Instant::now();
        let resume = RESUME_FLAG.swap(false, Ordering::SeqCst);
        if gap >= limits().sleep_gap || resume {
            begin_recovery(&app);
        }

        // Backend-driven pulse: one injected script per watched webview per
        // tick. A dead/hung renderer never runs it — same detection value
        // as dumbo's frontend-initiated 1.5s pulse, no frontend code needed.
        for label in WATCHED {
            poke(&app, label);
        }

        let now = Instant::now();
        let boot_age = BOOT.get().map(|boot| boot.elapsed()).unwrap_or_default();
        let recovery_at = *lock(&RECOVERY_AT);
        let pulses = lock(&*PULSES).clone();
        let mut windows = Vec::new();

        for (label, window) in app.webview_windows() {
            if !WATCHED.contains(&label.as_str()) {
                continue;
            }
            let visible = window.is_visible().unwrap_or(false);
            let visible_for = if visible {
                Some(visible_since.entry(label.clone()).or_insert(now).elapsed())
            } else {
                visible_since.remove(&label);
                None
            };
            let last_pulse_age = pulses.get(&label).map(|at| at.elapsed());
            windows.push(Win {
                visible_for,
                last_pulse_age,
            });
        }

        let recovery_age = recovery_at.map(|at| at.elapsed());
        match decide(limits(), boot_age, recovery_age, &windows) {
            Decision::None => {}
            Decision::Healthy => {
                *lock(&RECOVERY_AT) = None;
                if GATED.swap(false, Ordering::SeqCst) {
                    eprintln!("klanker watchdog: webview back after gate");
                }
            }
            Decision::Recover => begin_recovery(&app),
            Decision::Gated => {
                if !GATED.swap(true, Ordering::SeqCst) {
                    eprintln!(
                        "klanker watchdog: webview did not recover — gating shows \
                         (watchdog_status reports \"dead\")"
                    );
                }
            }
        }
        let state = status_snapshot(&app).state;
        if last_state.as_deref() != Some(state.as_str()) {
            emit_state(&app);
            last_state = Some(state);
        }
    }
}

/// One bounded recovery attempt: clear pulses, reload every watched webview
/// on the main thread, then accept pulses after a short ignore window so a
/// straggler pulse from the pre-reload page cannot fake health.
fn begin_recovery(app: &AppHandle) {
    let limits = limits();
    {
        let mut recovery = lock(&RECOVERY_AT);
        if recovery.is_some_and(|start| start.elapsed() < limits.recovery_wait) {
            return;
        }
        *recovery = Some(Instant::now());
        // Hold both locks so a pulse cannot land between the gate and the clear.
        let mut accept = lock(&ACCEPT_AFTER);
        *accept = Some(Instant::now() + Duration::from_secs(3600));
        lock(&*PULSES).clear();
    }
    GATED.store(false, Ordering::SeqCst);
    RECOVERY_ATTEMPTS.fetch_add(1, Ordering::SeqCst);
    eprintln!("klanker watchdog: reloading webviews (recovery attempt)");
    let runner = app.clone();
    let queued = app.run_on_main_thread(move || {
        for (label, window) in runner.webview_windows() {
            if WATCHED.contains(&label.as_str()) {
                let _ = window.reload();
            }
        }
        *lock(&ACCEPT_AFTER) = Some(Instant::now() + Duration::from_millis(800));
        for label in WATCHED {
            if let Some(window) = runner.get_webview_window(label) {
                let _ = window.eval(PULSE_JS);
            }
        }
    });
    if queued.is_err() {
        *lock(&ACCEPT_AFTER) = Some(Instant::now());
    }
}

// --- suspend/resume detection (ported verbatim from dumbo) -----------------

#[cfg(windows)]
#[repr(C)]
struct PowerSub {
    callback: unsafe extern "system" fn(*mut std::ffi::c_void, u32, *mut std::ffi::c_void) -> u32,
    context: *const std::ffi::c_void,
}

#[cfg(windows)]
unsafe impl Sync for PowerSub {}

#[cfg(windows)]
unsafe extern "system" fn on_power(
    _ctx: *mut std::ffi::c_void,
    kind: u32,
    _setting: *mut std::ffi::c_void,
) -> u32 {
    const PBT_APMRESUMEAUTOMATIC: u32 = 0x0012;
    const PBT_APMRESUMESUSPEND: u32 = 0x0007;
    if kind == PBT_APMRESUMEAUTOMATIC || kind == PBT_APMRESUMESUSPEND {
        RESUME_FLAG.store(true, Ordering::SeqCst);
    }
    0
}

#[cfg(windows)]
fn register_resume() {
    #[link(name = "powrprof")]
    extern "system" {
        fn RegisterSuspendResumeNotification(
            recipient: *mut std::ffi::c_void,
            flags: u32,
        ) -> *mut std::ffi::c_void;
    }

    static SUB: PowerSub = PowerSub {
        callback: on_power,
        context: std::ptr::null(),
    };
    const DEVICE_NOTIFY_CALLBACK: u32 = 2;
    unsafe {
        RegisterSuspendResumeNotification(
            &SUB as *const PowerSub as *mut std::ffi::c_void,
            DEVICE_NOTIFY_CALLBACK,
        );
    }
}

#[cfg(not(windows))]
fn register_resume() {}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_limits() -> Limits {
        Limits {
            boot_grace: Duration::from_secs(10),
            visible_dead: Duration::from_secs(4),
            recovery_wait: Duration::from_secs(6),
            sleep_gap: Duration::from_secs(8),
            pulse_ignore: Duration::from_millis(500),
        }
    }

    fn hidden_fresh() -> Win {
        Win {
            visible_for: None,
            last_pulse_age: Some(Duration::from_secs(1)),
        }
    }

    // --- ported dumbo tests (Restart -> Recover / Gated projections) -------

    #[test]
    fn boot_grace_ignores_missing_pulse() {
        let win = Win {
            visible_for: None,
            last_pulse_age: None,
        };
        assert_eq!(
            decide(test_limits(), Duration::from_secs(3), None, &[win]),
            Decision::None
        );
    }

    #[test]
    fn hidden_dead_webview_recovers() {
        let win = Win {
            visible_for: None,
            last_pulse_age: None,
        };
        assert_eq!(
            decide(test_limits(), Duration::from_secs(20), None, &[win]),
            Decision::Recover
        );
    }

    #[test]
    fn hidden_throttled_pulse_does_not_recover() {
        let win = Win {
            visible_for: None,
            last_pulse_age: Some(Duration::from_secs(60)),
        };
        assert_eq!(
            decide(test_limits(), Duration::from_secs(120), None, &[win]),
            Decision::None
        );
    }

    #[test]
    fn visible_stale_pulse_recovers() {
        let win = Win {
            visible_for: Some(Duration::from_secs(5)),
            last_pulse_age: Some(Duration::from_secs(30)),
        };
        assert_eq!(
            decide(test_limits(), Duration::from_secs(60), None, &[win]),
            Decision::Recover
        );
    }

    #[test]
    fn visible_fresh_pulse_stays() {
        let win = Win {
            visible_for: Some(Duration::from_secs(30)),
            last_pulse_age: Some(Duration::from_millis(800)),
        };
        assert_eq!(
            decide(
                test_limits(),
                Duration::from_secs(60),
                None,
                &[win, hidden_fresh()]
            ),
            Decision::None
        );
    }

    #[test]
    fn recovery_waits_then_gates_if_silent() {
        // Inside the recovery window: still waiting, no verdict yet.
        let win = Win {
            visible_for: None,
            last_pulse_age: None,
        };
        assert_eq!(
            decide(
                test_limits(),
                Duration::from_secs(100),
                Some(Duration::from_secs(2)),
                &[win]
            ),
            Decision::None
        );
        // Past the window with no fresh pulse: the single attempt is spent —
        // gate, never another automatic recovery.
        let win = Win {
            visible_for: None,
            last_pulse_age: None,
        };
        assert_eq!(
            decide(
                test_limits(),
                Duration::from_secs(100),
                Some(Duration::from_secs(7)),
                &[win]
            ),
            Decision::Gated
        );
    }

    #[test]
    fn recovery_accepts_a_pulse_after_the_ignore_window() {
        let win = Win {
            visible_for: None,
            last_pulse_age: Some(Duration::from_secs(1)),
        };
        assert_eq!(
            decide(
                test_limits(),
                Duration::from_secs(100),
                Some(Duration::from_secs(7)),
                &[win]
            ),
            Decision::Healthy
        );
    }

    #[test]
    fn straggler_pulse_does_not_count_as_recovery() {
        let win = Win {
            visible_for: None,
            last_pulse_age: Some(Duration::from_millis(6700)),
        };
        assert_eq!(
            decide(
                test_limits(),
                Duration::from_secs(100),
                Some(Duration::from_secs(7)),
                &[win]
            ),
            Decision::Gated
        );
    }

    #[test]
    fn empty_window_list_does_nothing() {
        assert_eq!(
            decide(test_limits(), Duration::from_secs(100), None, &[]),
            Decision::None
        );
    }

    // --- klanker single-recovery / gate semantics ---------------------------

    /// The bounded contract: while a recovery is in flight the policy can
    /// only resolve to wait/Healthy/Gated — it can NEVER issue a second
    /// Recover. Recovery is therefore structurally single-attempt; nothing
    /// downstream can loop it.
    #[test]
    fn in_flight_recovery_never_re_arms_another_attempt() {
        let dead = Win {
            visible_for: Some(Duration::from_secs(600)),
            last_pulse_age: None,
        };
        for age_secs in [0, 1, 5, 6, 60, 600] {
            let d = decide(
                test_limits(),
                Duration::from_secs(1000),
                Some(Duration::from_secs(age_secs)),
                &[dead],
            );
            assert_ne!(d, Decision::Recover, "age {age_secs}s re-armed a recovery");
        }
    }

    /// A window that recovered stays out of the recovery branch: a stale
    /// *hidden* pulse afterwards is tolerated again (fresh incident needed
    /// for a fresh attempt — which only a resume/manual recover triggers).
    #[test]
    fn post_recovery_window_obeys_normal_rules() {
        let win = Win {
            visible_for: Some(Duration::from_secs(600)),
            last_pulse_age: Some(Duration::from_secs(600)),
        };
        // Visible + stale + no recovery in flight => a NEW incident: Recover.
        assert_eq!(
            decide(test_limits(), Duration::from_secs(1000), None, &[win]),
            Decision::Recover
        );
    }

    /// Gate is the terminal outcome of a silent recovery, and repeated
    /// ticks keep reporting Gated — the latch (not decide()) dedupes emits.
    #[test]
    fn gated_is_stable_across_ticks() {
        let win = Win {
            visible_for: None,
            last_pulse_age: None,
        };
        for tick in 0..3 {
            assert_eq!(
                decide(
                    test_limits(),
                    Duration::from_secs(100),
                    Some(Duration::from_secs(7 + tick)),
                    &[win]
                ),
                Decision::Gated
            );
        }
    }

    #[test]
    fn watched_labels_cover_main_and_quick_ask_only() {
        assert_eq!(WATCHED, &["main", "quick-ask"]);
        // splash is transient self-closing chrome — never supervised.
        assert!(!WATCHED.contains(&"splash"));
    }
}
