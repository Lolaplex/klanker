//! `host.selection.read` capture engine — port of dumbo `selection.rs`.
//!
//! Semantics preserved from the port source:
//! - UIA focused-element selection first (zero side effects); the
//!   clipboard-copy fallback releases held modifiers, simulates Ctrl+C,
//!   waits 85 ms, diffs the clipboard, and restores the prior text.
//! - `capture_latest_context` walks the UIA tree for the latest document
//!   block (selection -> document block -> clipboard).
//! - Placeholder heuristics (EN/DE chat-input strings + short edit-control
//!   labels) reject non-content captures.
//!
//! Deliberate divergences from dumbo (documented, not silent):
//! - Clipboard I/O uses raw Win32 `OpenClipboard`/`CF_UNICODETEXT` FFI
//!   instead of `tauri-plugin-clipboard-manager` — same OS primitive, no
//!   new webview-exposed plugin surface (the plugin's JS commands would
//!   themselves be a secret-leak vector under spec 3.4).
//! - Ctrl+C injection uses `keybd_event` directly instead of `enigo` —
//!   enigo wraps the same API and was the only user of it.
//! - The result carries `provenance` (`uia` | `clipboard` | `none`) per
//!   megaplan 6.3 — dumbo returned bare Option fields.
//!
//! Non-Windows builds keep the pure helpers (placeholder filter, clipboard
//! delta inference) compiled + tested and answer every capture with
//! `provenance: "none"` — the provider layer maps that to an honest
//! `missing_capability`-class error.

use serde::Serialize;
use serde_json::{json, Value};

/// abi/v1-flavoured provider error raised into the rpc-res error shape.
#[derive(Debug, Clone)]
pub struct CaptureError {
    pub code: &'static str,
    pub message: String,
}

impl CaptureError {
    /// Only reachable on non-Windows builds (capture_context's honest
    /// `missing_capability` answer); Windows never constructs it.
    #[allow(dead_code)]
    fn unsupported() -> Self {
        Self {
            code: "missing_capability",
            message: "host.selection.read requires Windows UI Automation; this platform cannot capture a selection".into(),
        }
    }
}

/// `host.selection.read` result payload (megaplan 6.3 provenance shape).
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SelectionPayload {
    pub selection: Option<String>,
    pub clipboard: Option<String>,
    /// `uia` — read from the focused element's UIA text selection.
    /// `clipboard` — recovered through the simulated-copy fallback.
    /// `none` — nothing selected / capture produced no text.
    pub provenance: String,
}

fn normalize(value: String) -> Option<String> {
    let trimmed = value.trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

// --- clipboard ------------------------------------------------------------

/// Clipboard read/write. Windows uses Win32 FFI; other platforms report
/// `None`/no-op (the provider layer answers honestly instead).
#[cfg(windows)]
mod clipboard {
    use std::time::{Duration, Instant};

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: usize = 0x0002;
    const OPEN_RETRY: Duration = Duration::from_millis(250);

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut core::ffi::c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut core::ffi::c_void;
        fn SetClipboardData(format: u32, data: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(flags: usize, bytes: usize) -> *mut core::ffi::c_void;
        fn GlobalLock(mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
        fn GlobalUnlock(mem: *mut core::ffi::c_void) -> i32;
        fn GlobalSize(mem: *mut core::ffi::c_void) -> usize;
    }

    /// Clipboard contention is routine (indexers, other apps) — dumbo's
    /// plugin wrapper retried internally; we bound a short retry window
    /// instead of failing on the first busy grab.
    fn with_clipboard<T>(op: impl FnOnce() -> Option<T>) -> Option<T> {
        let deadline = Instant::now() + OPEN_RETRY;
        loop {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                struct Guard;
                impl Drop for Guard {
                    fn drop(&mut self) {
                        unsafe { CloseClipboard() };
                    }
                }
                let _g = Guard;
                return op();
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    pub fn read_text() -> Option<String> {
        with_clipboard(|| unsafe {
            let handle = GetClipboardData(CF_UNICODETEXT);
            if handle.is_null() {
                return None;
            }
            let ptr = GlobalLock(handle);
            if ptr.is_null() {
                return None;
            }
            struct UnlockGuard(*mut core::ffi::c_void);
            impl Drop for UnlockGuard {
                fn drop(&mut self) {
                    unsafe { GlobalUnlock(self.0) };
                }
            }
            let _ug = UnlockGuard(handle);
            let size = GlobalSize(handle);
            if size < 2 {
                return None;
            }
            let units = ptr as *const u16;
            let max = size / 2;
            let mut buf = Vec::with_capacity(max.min(4096));
            for i in 0..max {
                let unit = *units.add(i);
                if unit == 0 {
                    break;
                }
                buf.push(unit);
            }
            String::from_utf16(&buf).ok()
        })
    }

    pub fn write_text(value: &str) {
        let utf16: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let _ = with_clipboard(|| unsafe {
            let mem = GlobalAlloc(GMEM_MOVEABLE, utf16.len() * 2);
            if mem.is_null() {
                return Some(());
            }
            let dst = GlobalLock(mem) as *mut u16;
            if dst.is_null() {
                return Some(());
            }
            std::ptr::copy_nonoverlapping(utf16.as_ptr(), dst, utf16.len());
            GlobalUnlock(mem);
            EmptyClipboard();
            // Ownership of `mem` passes to the clipboard on success.
            SetClipboardData(CF_UNICODETEXT, mem);
            Some(())
        });
    }
}

#[cfg(not(windows))]
mod clipboard {
    pub fn read_text() -> Option<String> {
        None
    }
    pub fn write_text(_value: &str) {}
}

fn read_clipboard() -> Option<String> {
    clipboard::read_text().and_then(normalize)
}

fn write_clipboard(value: &str) {
    clipboard::write_text(value);
}

// --- placeholder filtering -------------------------------------------------

/// Reject chat-input placeholder text and short edit-control labels that
/// would produce a fake "selection". Port of dumbo `is_input_or_placeholder`
/// (EN + DE strings); pure string logic, compiled on every OS so the tests
/// exercise the same table the Windows path uses.
pub(crate) fn is_input_or_placeholder(text: &str, is_edit: bool) -> bool {
    let lower = text.trim().to_lowercase();
    if lower.is_empty() {
        return true;
    }
    let placeholders = [
        "message input",
        "chat input",
        "prompt",
        "type a message",
        "ask anything",
        "ask a question",
        "ask follow-up",
        "send a message",
        "nachricht eingeben",
        "frage stellen",
        "nachricht an",
        "search",
        "suche",
    ];
    if placeholders
        .iter()
        .any(|&p| lower == p || lower.starts_with(p))
    {
        return true;
    }
    if is_edit
        && lower.len() < 50
        && (lower.contains("input")
            || lower.contains("message")
            || lower.contains("placeholder")
            || lower.contains("ask"))
    {
        return true;
    }
    false
}

// --- UIA capture paths (Windows) -------------------------------------------

#[cfg(windows)]
fn extract_text_from_element(
    element: &uiautomation::core::UIElement,
    is_edit: bool,
) -> Option<String> {
    use uiautomation::patterns::UITextPattern;
    if let Ok(text_pattern) = element.get_pattern::<UITextPattern>() {
        if let Ok(range) = text_pattern.get_document_range() {
            if let Ok(text) = range.get_text(-1) {
                let trimmed = text.trim();
                if !trimmed.is_empty() && !is_input_or_placeholder(trimmed, is_edit) {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    if let Ok(name) = element.get_name() {
        let trimmed = name.trim();
        if !trimmed.is_empty() && !is_input_or_placeholder(trimmed, is_edit) {
            return Some(trimmed.to_string());
        }
    }
    None
}

#[cfg(windows)]
fn try_get_selection_uia() -> Option<String> {
    use uiautomation::patterns::UITextPattern;
    use uiautomation::UIAutomation;

    let automation = UIAutomation::new().ok()?;
    let element = automation.get_focused_element().ok()?;

    if let Ok(text_pattern) = element.get_pattern::<UITextPattern>() {
        if let Ok(selection) = text_pattern.get_selection() {
            let mut result = String::new();
            for range in selection {
                if let Ok(text) = range.get_text(-1) {
                    result.push_str(&text);
                }
            }
            if let Some(norm) = normalize(result) {
                if !is_input_or_placeholder(&norm, false) {
                    return Some(norm);
                }
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn try_get_selection_uia() -> Option<String> {
    None
}

/// UIA document/latest-response capture — dumbo `try_get_document_text_uia`:
/// focused element's document text directly, else climb parents scanning
/// previous siblings / last-child chains for the latest text block.
#[cfg(windows)]
pub fn try_get_document_text_uia() -> Option<String> {
    use uiautomation::controls::ControlType;
    use uiautomation::UIAutomation;

    let automation = UIAutomation::new().ok()?;
    let element = automation.get_focused_element().ok()?;
    let ctrl_type = element.get_control_type().ok();
    let is_edit = ctrl_type == Some(ControlType::Edit);

    if !is_edit {
        if let Some(text) = extract_text_from_element(&element, false) {
            return Some(text);
        }
    }

    let walker = automation
        .get_control_view_walker()
        .or_else(|_| automation.get_raw_view_walker())
        .ok()?;

    let mut curr = element;
    for _ in 0..8 {
        let mut prev_sibling = walker.get_previous_sibling(&curr);
        let mut sibling_count = 0;
        while let Ok(ref prev) = prev_sibling {
            if sibling_count > 6 {
                break;
            }
            if let Some(text) = extract_text_from_element(prev, false) {
                let blocks: Vec<&str> = text
                    .split("\n\n")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty() && !is_input_or_placeholder(s, false))
                    .collect();
                if let Some(last_block) = blocks.last() {
                    return Some(last_block.to_string());
                }
                return Some(text);
            }

            let mut leaf = prev.clone();
            for _ in 0..6 {
                if let Ok(last_child) = walker.get_last_child(&leaf) {
                    if let Some(child_text) = extract_text_from_element(&last_child, false) {
                        return Some(child_text);
                    }
                    leaf = last_child;
                } else {
                    break;
                }
            }

            prev_sibling = walker.get_previous_sibling(prev);
            sibling_count += 1;
        }

        if let Ok(parent) = walker.get_parent(&curr) {
            if let Some(parent_text) = extract_text_from_element(&parent, false) {
                let blocks: Vec<&str> = parent_text
                    .split("\n\n")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty() && !is_input_or_placeholder(s, false))
                    .collect();
                if let Some(last_block) = blocks.last() {
                    return Some(last_block.to_string());
                }
            }
            curr = parent;
        } else {
            break;
        }
    }

    None
}

#[cfg(not(windows))]
pub fn try_get_document_text_uia() -> Option<String> {
    None
}

// --- keyboard injection (copy only — general key injection is not this wave)

#[cfg(windows)]
pub fn release_physical_modifiers() {
    #[link(name = "user32")]
    extern "system" {
        fn keybd_event(bVk: u8, bScan: u8, dwFlags: u32, dwExtraInfo: usize);
    }
    const KEYEVENTF_KEYUP: u32 = 0x0002;
    const VK_SHIFT: u8 = 0x10;
    const VK_CONTROL: u8 = 0x11;
    const VK_MENU: u8 = 0x12; // Alt
    const VK_LWIN: u8 = 0x5B;
    const VK_RWIN: u8 = 0x5C;
    const VK_NONAME: u8 = 0xFC; // Unassigned key to cancel Alt menu-bar activation

    unsafe {
        // Dummy keystroke so Windows treats Alt as a released combo modifier
        // and never arms menu-bar focus — dumbo's modifier-release care.
        keybd_event(VK_NONAME, 0, 0, 0);
        keybd_event(VK_NONAME, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_SHIFT, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_LWIN, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_RWIN, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0);
    }
}

#[cfg(not(windows))]
pub fn release_physical_modifiers() {}

#[cfg(windows)]
fn simulate_copy() -> Result<(), String> {
    use std::thread;
    use std::time::Duration;

    #[link(name = "user32")]
    extern "system" {
        fn keybd_event(bVk: u8, bScan: u8, dwFlags: u32, dwExtraInfo: usize);
    }
    const KEYEVENTF_KEYUP: u32 = 0x0002;
    const VK_CONTROL: u8 = 0x11;
    const VK_C: u8 = 0x43;

    release_physical_modifiers();
    thread::sleep(Duration::from_millis(15));
    unsafe {
        keybd_event(VK_CONTROL, 0, 0, 0);
        keybd_event(VK_C, 0, 0, 0);
        keybd_event(VK_C, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0);
    }
    Ok(())
}

#[cfg(not(windows))]
fn simulate_copy() -> Result<(), String> {
    Err("simulated copy is Windows-only".into())
}

// --- capture entry points ---------------------------------------------------

/// Clipboard-delta inference — the pure half of the copy fallback,
/// dumbo `capture_context` step 3: no new text or an identical
/// before/after means nothing was selected.
fn selection_from_clipboard_delta(
    before: Option<&str>,
    after: Option<&str>,
) -> Option<String> {
    match (before, after) {
        (_, None) => None,
        (Some(b), Some(a)) if b == a => None,
        (_, Some(a)) => Some(a.to_string()),
    }
}

/// `host.selection.read` mode `selection` — dumbo `capture_context`:
/// UIA selection first (no clipboard mutation), else simulated-copy diff.
pub fn capture_context() -> Result<SelectionPayload, CaptureError> {
    #[cfg(not(windows))]
    {
        return Err(CaptureError::unsupported());
    }
    #[cfg(windows)]
    {
        if let Some(uia_text) = try_get_selection_uia() {
            return Ok(SelectionPayload {
                selection: Some(uia_text),
                clipboard: read_clipboard(),
                provenance: "uia".into(),
            });
        }

        let original = read_clipboard();
        let _ = simulate_copy();
        std::thread::sleep(std::time::Duration::from_millis(85));
        let after = read_clipboard();

        if let Some(ref original_text) = original {
            write_clipboard(original_text);
        }

        let selection =
            selection_from_clipboard_delta(original.as_deref(), after.as_deref());
        Ok(SelectionPayload {
            provenance: if selection.is_some() { "clipboard" } else { "none" }.into(),
            selection,
            clipboard: original,
        })
    }
}

/// `host.selection.read` mode `latest` — dumbo `capture_latest_context`:
/// UIA selection, then document tree's last non-placeholder block, then
/// clipboard. Never simulates copy.
pub fn capture_latest_context() -> Result<SelectionPayload, CaptureError> {
    #[cfg(not(windows))]
    {
        return Err(CaptureError::unsupported());
    }
    #[cfg(windows)]
    {
        if let Some(sel) = try_get_selection_uia() {
            if !is_input_or_placeholder(&sel, false) {
                return Ok(SelectionPayload {
                    selection: Some(sel),
                    clipboard: read_clipboard(),
                    provenance: "uia".into(),
                });
            }
        }
        if let Some(doc) = try_get_document_text_uia() {
            let blocks: Vec<&str> = doc
                .split("\n\n")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty() && !is_input_or_placeholder(s, false))
                .collect();
            if let Some(last_block) = blocks.last() {
                return Ok(SelectionPayload {
                    selection: Some(last_block.to_string()),
                    clipboard: read_clipboard(),
                    provenance: "uia".into(),
                });
            }
        }
        if let Some(clip) = read_clipboard() {
            if !is_input_or_placeholder(&clip, false) {
                return Ok(SelectionPayload {
                    selection: Some(clip),
                    clipboard: read_clipboard(),
                    provenance: "clipboard".into(),
                });
            }
        }
        Ok(SelectionPayload {
            selection: None,
            clipboard: read_clipboard(),
            provenance: "none".into(),
        })
    }
}

/// `host.selection.read` params — spec pins no per-capability schema
/// (reverse-rpc.schema.json: `params` is a free object). Minimal shape,
/// declared to the daemon in the rpc-register `schema` field:
/// `{mode?: "selection" | "latest"}` (default `selection`).
pub fn selection_read(params: &Value) -> Result<Value, CaptureError> {
    let mode = params
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("selection")
        .trim()
        .to_lowercase();
    let payload = match mode.as_str() {
        "selection" => capture_context()?,
        "latest" => capture_latest_context()?,
        other => {
            return Err(CaptureError {
                code: "invalid_request",
                message: format!(
                    "host.selection.read mode must be 'selection' or 'latest', got {other:?}"
                ),
            })
        }
    };
    Ok(json!({
        "selection": payload.selection,
        "clipboard": payload.clipboard,
        "provenance": payload.provenance,
    }))
}

/// Registration schema for `host.selection.read` — rides rpc-register's
/// `schema` field (reverse-rpc.schema.json rpc_register.capabilities[].schema).
pub fn selection_read_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "mode": {
                "type": "string",
                "enum": ["selection", "latest"],
                "default": "selection",
                "description": "selection = UIA selection with simulated-copy clipboard fallback; latest = latest document block (read-latest), never simulates copy"
            }
        },
        "result": {
            "type": "object",
            "properties": {
                "selection": {"type": ["string", "null"]},
                "clipboard": {"type": ["string", "null"]},
                "provenance": {"type": "string", "enum": ["uia", "clipboard", "none"]}
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn placeholder_filter_rejects_inputs_and_accepts_content() {
        assert!(is_input_or_placeholder("", false));
        assert!(is_input_or_placeholder("  ", false));
        assert!(is_input_or_placeholder("Search", false));
        assert!(is_input_or_placeholder("Ask anything", false));
        assert!(is_input_or_placeholder("Nachricht eingeben", false));
        assert!(is_input_or_placeholder("suche nach etwas", false));
        assert!(is_input_or_placeholder("Type a message here", false));
        assert!(is_input_or_placeholder("input", true));
        assert!(is_input_or_placeholder("ask the assistant", true));
        assert!(!is_input_or_placeholder("fn main() {}", false));
        assert!(!is_input_or_placeholder("the selection the user marked", false));
        // A long edit string mentioning input is real content, not a label.
        let long = format!("input handling details: {}", "x".repeat(60));
        assert!(!is_input_or_placeholder(&long, true));
    }

    #[test]
    fn clipboard_delta_inference() {
        assert_eq!(
            selection_from_clipboard_delta(Some("old"), Some("new")),
            Some("new".to_string())
        );
        assert_eq!(
            selection_from_clipboard_delta(None, Some("new")),
            Some("new".to_string())
        );
        assert_eq!(selection_from_clipboard_delta(Some("same"), Some("same")), None);
        assert_eq!(selection_from_clipboard_delta(Some("old"), None), None);
        assert_eq!(selection_from_clipboard_delta(None, None), None);
    }

    #[test]
    fn selection_read_rejects_unknown_mode() {
        let err = selection_read(&json!({"mode": "everything"})).unwrap_err();
        assert_eq!(err.code, "invalid_request");
    }

    #[cfg(not(windows))]
    #[test]
    fn selection_read_reports_unsupported_off_windows() {
        let err = selection_read(&json!({})).unwrap_err();
        assert_eq!(err.code, "missing_capability");
    }

    #[test]
    fn registration_schema_declares_modes() {
        let schema = selection_read_schema();
        let modes = schema["properties"]["mode"]["enum"].as_array().unwrap();
        assert!(modes.contains(&json!("selection")));
        assert!(modes.contains(&json!("latest")));
    }
}
