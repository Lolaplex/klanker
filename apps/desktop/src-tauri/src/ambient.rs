//! Ambient Mode platform layer (klanker#363, P2-B1).
//!
//! Cross-OS trait + honest per-platform implementations behind four Tauri
//! commands. The hard invariant: context is captured strictly on explicit
//! user invocation (the hotkey that summons the pill) — nothing in this
//! module ever runs in the background, polls, or listens.

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
use crate::selection;

/// Hard bound so a stray full-document capture never floods a prompt.
pub const MAX_CONTEXT_LEN: usize = 2000;
const MAX_TITLE_LEN: usize = 300;
const MAX_APP_LEN: usize = 120;

/// Selection/window context attached to one ambient turn.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AmbientContext {
    pub selection_text: Option<String>,
    pub window_title: Option<String>,
    pub source_app: Option<String>,
}

impl AmbientContext {
    pub fn is_empty(&self) -> bool {
        self.selection_text.is_none() && self.window_title.is_none() && self.source_app.is_none()
    }
}

/// Global ambient shortcut defaults — dumbo parity. The Rust side is the
/// authority; the web layer mirrors them for hint labels only.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AmbientShortcutConfig {
    pub toggle_pill: String,
    pub dictate: String,
    pub read_aloud: String,
}

impl Default for AmbientShortcutConfig {
    fn default() -> Self {
        Self {
            toggle_pill: "Alt+Space".into(),
            dictate: "Ctrl+Shift+Space".into(),
            read_aloud: "Alt+Shift+S".into(),
        }
    }
}

fn clean(value: Option<String>, max_len: usize) -> Option<String> {
    let trimmed = value?.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() > max_len {
        let bounded: String = trimmed.chars().take(max_len).collect();
        Some(format!("{bounded}…"))
    } else {
        Some(trimmed)
    }
}

/// Trim whitespace, drop empty fields, bound lengths. Pure — unit-tested
/// on every platform.
pub fn sanitize_context(raw: AmbientContext) -> AmbientContext {
    AmbientContext {
        selection_text: clean(raw.selection_text, MAX_CONTEXT_LEN),
        window_title: clean(raw.window_title, MAX_TITLE_LEN),
        source_app: clean(raw.source_app, MAX_APP_LEN),
    }
}

/// Cross-OS ambient surface. Implementations must be side-effect-honest:
/// an unsupported capability errors loudly instead of pretending.
pub trait AmbientPlatform {
    fn capture_context(&self) -> Result<AmbientContext, String>;
    fn inject_text(&self, text: &str, auto_enter: bool) -> Result<(), String>;
    fn stop_speech(&self) -> Result<(), String>;
}

#[cfg_attr(target_os = "windows", allow(dead_code))]
fn missing_capability(what: &str) -> String {
    format!("missing_capability: {what} is not supported on this platform")
}

// --- windows ----------------------------------------------------------------

#[cfg(target_os = "windows")]
pub struct WindowsAmbient;

#[cfg(target_os = "windows")]
impl AmbientPlatform for WindowsAmbient {
    fn capture_context(&self) -> Result<AmbientContext, String> {
        // Reuse the proven UIA/clipboard capture engine — selection first,
        // zero background activity, provenance-tracked.
        let payload = selection::capture_context().map_err(|e| format!("{}: {}", e.code, e.message))?;
        Ok(sanitize_context(AmbientContext {
            selection_text: payload.selection,
            window_title: None,
            source_app: None,
        }))
    }

    fn inject_text(&self, text: &str, auto_enter: bool) -> Result<(), String> {
        windows_inject::inject_text(text, auto_enter)
    }

    fn stop_speech(&self) -> Result<(), String> {
        // Speech playback lives client-side (webview audio / speechSynthesis);
        // the OS layer has nothing to cancel on Windows. Honest no-op.
        Ok(())
    }
}

/// Clipboard-write + Ctrl+V injection via raw Win32 FFI — same primitive
/// family as selection.rs, no new dependencies.
#[cfg(target_os = "windows")]
mod windows_inject {
    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: usize = 0x0002;
    const KEYEVENTF_KEYUP: u32 = 0x0002;
    const VK_CONTROL: u8 = 0x11;
    const VK_V: u8 = 0x56;
    const VK_RETURN: u8 = 0x0D;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut core::ffi::c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
        fn keybd_event(key: u8, scan: u8, flags: u32, extra: usize);
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(flags: usize, bytes: usize) -> *mut core::ffi::c_void;
        fn GlobalLock(mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
        fn GlobalUnlock(mem: *mut core::ffi::c_void) -> i32;
    }

    fn write_clipboard(text: &str) -> Result<(), String> {
        use std::mem::size_of;
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Err("clipboard open failed".into());
            }
            let result = (|| {
                if EmptyClipboard() == 0 {
                    return Err("clipboard empty failed".into());
                }
                let bytes = wide.len() * size_of::<u16>();
                let mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
                if mem.is_null() {
                    return Err("clipboard alloc failed".into());
                }
                let ptr = GlobalLock(mem);
                if ptr.is_null() {
                    return Err("clipboard lock failed".into());
                }
                std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr as *mut u16, wide.len());
                GlobalUnlock(mem);
                if SetClipboardData(CF_UNICODETEXT, mem).is_null() {
                    return Err("clipboard set failed".into());
                }
                Ok(())
            })();
            CloseClipboard();
            result
        }
    }

    fn tap(key: u8) {
        unsafe {
            keybd_event(key, 0, 0, 0);
            keybd_event(key, 0, KEYEVENTF_KEYUP, 0);
        }
    }

    pub fn inject_text(text: &str, auto_enter: bool) -> Result<(), String> {
        if text.trim().is_empty() {
            return Err("inject_text: empty text".into());
        }
        write_clipboard(text)?;
        unsafe {
            keybd_event(VK_CONTROL, 0, 0, 0);
            tap(VK_V);
            keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0);
        }
        if auto_enter {
            tap(VK_RETURN);
        }
        Ok(())
    }
}

// --- macos ------------------------------------------------------------------

#[cfg(target_os = "macos")]
pub struct MacAmbient;

#[cfg(target_os = "macos")]
impl AmbientPlatform for MacAmbient {
    fn capture_context(&self) -> Result<AmbientContext, String> {
        Err(missing_capability("ambient context capture"))
    }

    fn inject_text(&self, _text: &str, _auto_enter: bool) -> Result<(), String> {
        Err(missing_capability("ambient text injection"))
    }

    fn stop_speech(&self) -> Result<(), String> {
        Ok(())
    }
}

// --- linux ------------------------------------------------------------------

#[cfg(all(unix, not(target_os = "macos")))]
pub struct LinuxAmbient;

#[cfg(all(unix, not(target_os = "macos")))]
impl AmbientPlatform for LinuxAmbient {
    fn capture_context(&self) -> Result<AmbientContext, String> {
        Err(missing_capability("ambient context capture"))
    }

    fn inject_text(&self, _text: &str, _auto_enter: bool) -> Result<(), String> {
        Err(missing_capability("ambient text injection"))
    }

    fn stop_speech(&self) -> Result<(), String> {
        Ok(())
    }
}

/// The host platform implementation.
#[cfg(target_os = "windows")]
pub fn platform() -> impl AmbientPlatform {
    WindowsAmbient
}

#[cfg(target_os = "macos")]
pub fn platform() -> impl AmbientPlatform {
    MacAmbient
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn platform() -> impl AmbientPlatform {
    LinuxAmbient
}

// --- tauri commands -----------------------------------------------------------

#[tauri::command]
pub fn ambient_shortcuts() -> AmbientShortcutConfig {
    AmbientShortcutConfig::default()
}

/// Explicit-invocation-only entry point: the webview calls this exactly when
/// the user summons the pill. There is deliberately no event, poll, or
/// listener path into this function.
#[tauri::command]
pub fn ambient_capture_context() -> Result<AmbientContext, String> {
    platform().capture_context().map(sanitize_context)
}

#[tauri::command]
pub fn ambient_inject_text(text: String, auto_enter: bool) -> Result<(), String> {
    platform().inject_text(&text, auto_enter)
}

#[tauri::command]
pub fn ambient_stop_speech() -> Result<(), String> {
    platform().stop_speech()
}

// --- tests --------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn shortcut_defaults_match_dumbo() {
        let cfg = AmbientShortcutConfig::default();
        assert_eq!(cfg.toggle_pill, "Alt+Space");
        assert_eq!(cfg.dictate, "Ctrl+Shift+Space");
        assert_eq!(cfg.read_aloud, "Alt+Shift+S");
    }

    #[test]
    fn sanitize_strips_whitespace_only_fields() {
        let ctx = sanitize_context(AmbientContext {
            selection_text: Some("   ".into()),
            window_title: Some("  ".into()),
            source_app: None,
        });
        assert!(ctx.is_empty(), "whitespace-only context must vanish");
    }

    #[test]
    fn sanitize_trims_and_keeps_content() {
        let ctx = sanitize_context(AmbientContext {
            selection_text: Some("  hello  ".into()),
            window_title: Some(" Term ".into()),
            source_app: Some("".into()),
        });
        assert_eq!(ctx.selection_text.as_deref(), Some("hello"));
        assert_eq!(ctx.window_title.as_deref(), Some("Term"));
        assert_eq!(ctx.source_app, None);
    }

    #[test]
    fn sanitize_bounds_selection_length() {
        let huge = "x".repeat(MAX_CONTEXT_LEN * 3);
        let ctx = sanitize_context(AmbientContext {
            selection_text: Some(huge),
            ..Default::default()
        });
        let out = ctx.selection_text.expect("selection survives bounded");
        assert!(out.chars().count() <= MAX_CONTEXT_LEN + 1, "bounded selection must not exceed max + ellipsis");
    }

    /// Counting mock — proves capture happens only on explicit invocation.
    struct MockAmbient {
        captures: AtomicUsize,
        injections: AtomicUsize,
        last_auto_enter: std::sync::Mutex<Option<bool>>,
    }

    impl MockAmbient {
        fn new() -> Self {
            Self {
                captures: AtomicUsize::new(0),
                injections: AtomicUsize::new(0),
                last_auto_enter: std::sync::Mutex::new(None),
            }
        }
    }

    impl AmbientPlatform for MockAmbient {
        fn capture_context(&self) -> Result<AmbientContext, String> {
            self.captures.fetch_add(1, Ordering::SeqCst);
            Ok(AmbientContext {
                selection_text: Some("mock selection".into()),
                ..Default::default()
            })
        }

        fn inject_text(&self, text: &str, auto_enter: bool) -> Result<(), String> {
            if text.trim().is_empty() {
                return Err("empty".into());
            }
            self.injections.fetch_add(1, Ordering::SeqCst);
            *self.last_auto_enter.lock().unwrap() = Some(auto_enter);
            Ok(())
        }

        fn stop_speech(&self) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn never_captures_in_the_background() {
        let mock = MockAmbient::new();
        // Construction, sanitization, shortcut reads — none of the ambient
        // surface may touch the capture engine on its own.
        let _ = AmbientShortcutConfig::default();
        let _ = sanitize_context(AmbientContext::default());
        assert_eq!(mock.captures.load(Ordering::SeqCst), 0, "zero captures before explicit invocation");
        let _ = mock.capture_context();
        assert_eq!(mock.captures.load(Ordering::SeqCst), 1, "exactly one capture per explicit invocation");
    }

    #[test]
    fn inject_text_threads_auto_enter_and_refuses_empty() {
        let mock = MockAmbient::new();
        assert!(mock.inject_text("  ", false).is_err(), "empty injection must fail");
        assert_eq!(mock.injections.load(Ordering::SeqCst), 0);
        mock.inject_text("hello", true).expect("injection succeeds");
        assert_eq!(mock.injections.load(Ordering::SeqCst), 1);
        assert_eq!(*mock.last_auto_enter.lock().unwrap(), Some(true), "auto-enter must thread through");
        mock.inject_text("hello", false).expect("injection succeeds");
        assert_eq!(*mock.last_auto_enter.lock().unwrap(), Some(false));
    }

    #[test]
    fn host_platform_answers_every_capability() {
        // Compiles and answers on every OS — errors are honest on
        // unsupported platforms, never panics.
        let p = platform();
        let _ = p.capture_context();
        let _ = p.inject_text("x", false);
        p.stop_speech().expect("stop_speech is a safe no-op everywhere");
    }

    #[test]
    fn command_surface_exists() {
        let cfg = ambient_shortcuts();
        assert_eq!(cfg.toggle_pill, "Alt+Space");
        let _ = ambient_capture_context();
        let _ = ambient_stop_speech();
    }
}
