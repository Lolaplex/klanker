//! Quick-ask persisted config and the global hotkey.
//!
//! Window mechanics (frameless overlay, fractional positioning, drag
//! persistence, blur-hide, present flow) live in `crate::overlay` — the
//! dumbo port of Wave P3b. This module keeps what the overlay consumes:
//! the `quick_ask` section of `desktop.json`, the shared desktop.json
//! read/update helpers (the `overlay` anchor section rides the same file),
//! and the validated single-hotkey registration.
//!
//! The window is created hidden at app setup so the first hotkey press is a
//! focus operation, not a webview cold start. The same hotkey stays registered
//! when quick-ask is disabled as the main-workbench fallback; the IPC state
//! reports quick-ask itself as inactive in that mode rather than hiding the
//! fallback registration behind a silent second shortcut.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub const QUICK_ASK_LABEL: &str = "quick-ask";
pub const DEFAULT_SHORTCUT: &str = "Alt+Space";
const CONFIG_KEY: &str = "quick_ask";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct QuickAskConfig {
    pub enabled: bool,
    pub shortcut: String,
}

impl Default for QuickAskConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            shortcut: DEFAULT_SHORTCUT.to_string(),
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct QuickAskConfigResponse {
    pub enabled: bool,
    pub shortcut: String,
    pub registered: bool,
    pub registered_shortcut: Option<String>,
    pub registration_error: Option<String>,
}

impl Default for QuickAskConfigResponse {
    fn default() -> Self {
        let config = QuickAskConfig::default();
        Self {
            enabled: config.enabled,
            shortcut: config.shortcut,
            registered: false,
            registered_shortcut: None,
            registration_error: None,
        }
    }
}

struct QuickAskRuntime {
    config: QuickAskConfig,
    registered: bool,
    registered_shortcut: Option<String>,
    registration_error: Option<String>,
}

impl QuickAskRuntime {
    fn response(&self) -> QuickAskConfigResponse {
        let active = self.config.enabled
            && self.registered
            && self.registered_shortcut.as_deref() == Some(self.config.shortcut.as_str());
        QuickAskConfigResponse {
            enabled: self.config.enabled,
            shortcut: self.config.shortcut.clone(),
            registered: active,
            registered_shortcut: if self.config.enabled {
                self.registered_shortcut.clone()
            } else {
                None
            },
            registration_error: if self.config.enabled {
                self.registration_error.clone()
            } else {
                None
            },
        }
    }

    fn apply_saved_config(&mut self, config: QuickAskConfig, registration: Result<(), String>) {
        let shortcut = config.shortcut.clone();
        self.config = config;
        match registration {
            Ok(()) => {
                self.registered = true;
                self.registered_shortcut = Some(shortcut);
                self.registration_error = None;
            }
            Err(err) => {
                self.registered = false;
                self.registered_shortcut = None;
                self.registration_error = Some(err);
            }
        }
    }
}

pub struct QuickAskState(Mutex<QuickAskRuntime>);

fn config_path_at(host_dir: &Path) -> PathBuf {
    host_dir.join("desktop.json")
}

fn config_from_map(map: &Map<String, Value>) -> Result<QuickAskConfig, String> {
    let default = QuickAskConfig::default();
    let empty = Map::new();
    let source = map
        .get(CONFIG_KEY)
        .and_then(|v| v.as_object())
        .unwrap_or(&empty);
    let enabled = source
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(default.enabled);
    let shortcut = source
        .get("shortcut")
        .and_then(|v| v.as_str())
        .unwrap_or(&default.shortcut);
    validate_shortcut(shortcut).map(|shortcut| QuickAskConfig { enabled, shortcut })
}

/// Read `desktop.json` as a mutable top-level object. Missing/empty file →
/// empty map; corrupt JSON or a non-object root → Err, so no caller ever
/// overwrites a broken file with a fresh one.
pub(crate) fn read_desktop_json_at(host_dir: &Path) -> Result<Map<String, Value>, String> {
    let path = config_path_at(host_dir);
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    serde_json::from_str::<Value>(&raw)
        .map_err(|e| format!("parse {}: {e}", path.display()))?
        .as_object()
        .cloned()
        .ok_or_else(|| format!("parse {}: root must be an object", path.display()))
}

/// Read-modify-write `desktop.json` atomically (temp file + rename). Every
/// section (`quick_ask`, `overlay`) rides this so unrelated keys survive.
pub(crate) fn update_desktop_json_at(
    host_dir: &Path,
    update: impl FnOnce(&mut Map<String, Value>),
) -> Result<(), String> {
    fs::create_dir_all(host_dir).map_err(|e| format!("create host dir: {e}"))?;
    let path = config_path_at(host_dir);
    let mut map = read_desktop_json_at(host_dir)?;
    update(&mut map);
    let mut payload =
        serde_json::to_string_pretty(&Value::Object(map)).map_err(|e| e.to_string())?;
    payload.push('\n');
    let tmp = host_dir.join(format!(
        ".desktop.json.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    if let Err(err) = fs::write(&tmp, payload.as_bytes()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write desktop.json temp: {err}"));
    }
    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename desktop.json: {err}"));
    }
    Ok(())
}

pub(crate) fn load_config_at(host_dir: &Path) -> Result<QuickAskConfig, String> {
    let path = config_path_at(host_dir);
    if !path.exists() {
        return Ok(QuickAskConfig::default());
    }
    let map = read_desktop_json_at(host_dir)?;
    if map.is_empty() {
        return Ok(QuickAskConfig::default());
    }
    config_from_map(&map)
}

pub(crate) fn save_config_at(host_dir: &Path, config: &QuickAskConfig) -> Result<(), String> {
    validate_shortcut(&config.shortcut)?;
    update_desktop_json_at(host_dir, |map| {
        map.insert(
            CONFIG_KEY.to_string(),
            serde_json::json!({
                "enabled": config.enabled,
                "shortcut": config.shortcut,
            }),
        );
    })
}

fn canonical_key(code: tauri_plugin_global_shortcut::Code) -> String {
    let raw = code.to_string();
    if raw.len() == 4 && raw.starts_with("Key") {
        return raw[3..].to_string();
    }
    if raw.len() == 6 && raw.starts_with("Digit") {
        return raw[5..].to_string();
    }
    raw
}

fn canonical_modifier(token: &str) -> Option<&'static str> {
    match token.trim().to_ascii_lowercase().as_str() {
        "alt" | "option" | "altgr" => Some("Alt"),
        "ctrl" | "control" | "strg" | "steuerung" => Some("Ctrl"),
        "shift" | "umschalt" => Some("Shift"),
        "cmd" | "command" | "super" | "win" | "windows" | "meta" => Some("Super"),
        "cmdorctrl" | "cmdorcontrol" | "commandorctrl" | "commandorcontrol" => Some("CmdOrCtrl"),
        _ => None,
    }
}

/// English key-name synonyms the plugin parser also needs canonicalized —
/// dumbo `normalize_hotkey` accepted German modifiers AND key names
/// ("Leer(taste)" = Space); the parser only speaks the English spellings.
fn canonical_key_token(token: &str) -> String {
    match token.trim().to_ascii_lowercase().as_str() {
        "leer" | "leertaste" | "space" | "spacebar" => "Space".to_string(),
        other => other.to_string(),
    }
}

/// Normalize a user-typed accelerator into plugin-parseable English tokens
/// before validation — dumbo `normalize_hotkey`'s EN/DE tolerance, folded
/// into the validated path so a German "Strg+Leer" registers like the EN
/// "Ctrl+Space" instead of failing the parser outright.
fn normalize_shortcut_input(input: &str) -> String {
    let tokens: Vec<&str> = input.trim().split('+').map(str::trim).collect();
    if tokens.len() < 2 || tokens.iter().any(|t| t.is_empty()) {
        return input.trim().to_string();
    }
    let mut out: Vec<String> = Vec::with_capacity(tokens.len());
    for token in &tokens[..tokens.len() - 1] {
        let normalized = canonical_modifier(token)
            .map(str::to_string)
            .unwrap_or_else(|| token.to_string());
        out.push(normalized);
    }
    out.push(canonical_key_token(tokens[tokens.len() - 1]));
    out.join("+")
}

/// Validate and canonicalize the user-facing accelerator. Validation is
/// deliberately done against the same parser the global-shortcut plugin uses,
/// with one extra product rule: a modifier is required (a bare `K` must never
/// steal every keystroke system-wide).
pub(crate) fn validate_shortcut(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("shortcut is empty".to_string());
    }
    let normalized = normalize_shortcut_input(trimmed);
    let parsed = Shortcut::from_str(&normalized)
        .map_err(|e| format!("invalid shortcut '{trimmed}': {e}"))?;
    if parsed.mods.is_empty() {
        return Err("shortcut needs at least one modifier".to_string());
    }
    let tokens: Vec<&str> = normalized.split('+').map(str::trim).collect();
    if tokens.len() < 2 || tokens.iter().any(|t| t.is_empty()) {
        return Err(format!("invalid shortcut '{trimmed}'"));
    }
    let mut modifiers: Vec<&'static str> = Vec::new();
    for token in &tokens[..tokens.len() - 1] {
        let modifier = canonical_modifier(token)
            .ok_or_else(|| format!("invalid shortcut modifier '{token}'"))?;
        if modifiers.contains(&modifier) {
            return Err(format!("duplicate shortcut modifier '{modifier}'"));
        }
        modifiers.push(modifier);
    }
    Ok(format!(
        "{}+{}",
        modifiers.join("+"),
        canonical_key(parsed.key)
    ))
}

fn initial_config() -> QuickAskConfig {
    match crate::desktop_host_dir().and_then(|dir| load_config_at(&dir)) {
        Ok(config) => config,
        Err(err) => {
            eprintln!("quick-ask config invalid, using defaults: {err}");
            QuickAskConfig::default()
        }
    }
}

fn register_shortcut(app: &AppHandle, shortcut: &str) -> Result<(), String> {
    app.global_shortcut()
        .on_shortcut(shortcut, |app_handle, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                toggle_quick_ask(app_handle);
            }
        })
        .map_err(|e| format!("register global shortcut {shortcut}: {e}"))
}

fn unregister_shortcut(app: &AppHandle, shortcut: &str) {
    if let Err(err) = app.global_shortcut().unregister(shortcut) {
        eprintln!("quick-ask: unregister global shortcut {shortcut}: {err}");
    }
}

fn quick_ask_enabled(app: &AppHandle) -> bool {
    app.try_state::<QuickAskState>()
        .and_then(|state| state.0.lock().ok().map(|rt| rt.config.enabled))
        .unwrap_or(true)
}

/// Hotkey callback: enabled gate → dumbo `on_hotkey` semantics (visible →
/// hide, else the capture-before-focus present flow in `crate::overlay`);
/// disabled → raise the main workbench like before.
pub fn toggle_quick_ask(app: &AppHandle) {
    if !quick_ask_enabled(app) {
        crate::tray::show_main(app);
        return;
    }
    crate::overlay::toggle(app);
}

/// Install state, pre-warm the overlay window, and register the configured
/// hotkey. Hotkey registration failure is non-fatal (another OS app may own
/// the key); the settings command retries and surfaces the error loudly.
pub fn setup_quick_ask(app: &AppHandle) -> Result<(), String> {
    let config = initial_config();
    let (registered, registered_shortcut, registration_error) =
        match register_shortcut(app, &config.shortcut) {
            Ok(()) => (true, Some(config.shortcut.clone()), None),
            Err(err) => {
                eprintln!("quick-ask: {err}");
                (false, None, Some(err))
            }
        };
    app.manage(QuickAskState(Mutex::new(QuickAskRuntime {
        config,
        registered,
        registered_shortcut,
        registration_error,
    })));
    crate::overlay::setup_overlay(app)
}

#[tauri::command]
pub fn get_quick_ask_config(state: State<'_, QuickAskState>) -> QuickAskConfigResponse {
    state.0.lock().map(|rt| rt.response()).unwrap_or_default()
}

#[tauri::command]
pub fn set_quick_ask_config(
    app: AppHandle,
    state: State<'_, QuickAskState>,
    enabled: bool,
    shortcut: String,
) -> Result<QuickAskConfigResponse, String> {
    let shortcut = validate_shortcut(&shortcut)?;
    let next = QuickAskConfig { enabled, shortcut };
    let old_shortcut = {
        let rt = state
            .0
            .lock()
            .map_err(|_| "quick-ask state lock poisoned".to_string())?;
        rt.registered_shortcut.clone()
    };

    let host_dir = crate::desktop_host_dir()?;
    save_config_at(&host_dir, &next)?;

    let needs_register = old_shortcut.as_deref() != Some(next.shortcut.as_str());
    let registration = if needs_register {
        register_shortcut(&app, &next.shortcut)
    } else {
        Ok(())
    };
    if needs_register {
        if let Some(old) = old_shortcut {
            unregister_shortcut(&app, &old);
        }
    }

    let mut rt = state
        .0
        .lock()
        .map_err(|_| "quick-ask state lock poisoned".to_string())?;
    rt.apply_saved_config(next, registration);
    Ok(rt.response())
}

#[tauri::command]
pub fn hide_quick_ask(app: AppHandle) {
    let _ = crate::overlay::hide_overlay(&app);
}

#[derive(Clone, Debug, Serialize)]
struct OpenSessionPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    persona: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
}

fn clean_optional(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[tauri::command]
pub fn open_main_session(
    app: AppHandle,
    workspace: Option<String>,
    persona: Option<String>,
    session: Option<String>,
) {
    let _ = crate::overlay::hide_overlay(&app);
    if let Some(window) = app.get_webview_window(crate::tray::MAIN_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let payload = OpenSessionPayload {
        workspace: clean_optional(workspace),
        persona: clean_optional(persona),
        session: clean_optional(session),
    };
    let _ = app.emit("klanker:open-session", payload);
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "klanker-quick-ask-{tag}-{}",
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
    fn default_config_is_enabled_alt_space() {
        assert_eq!(
            QuickAskConfig::default(),
            QuickAskConfig {
                enabled: true,
                shortcut: "Alt+Space".to_string(),
            }
        );
    }

    #[test]
    fn config_round_trip_preserves_unknown_desktop_keys() {
        let tmp = TempDir::new("roundtrip");
        fs::write(
            tmp.0.join("desktop.json"),
            r#"{"unrelated":{"keep":true},"quick_ask":{"enabled":false,"shortcut":"Ctrl+Shift+K"}}"#,
        )
        .unwrap();
        let loaded = load_config_at(&tmp.0).unwrap();
        assert_eq!(
            loaded,
            QuickAskConfig {
                enabled: false,
                shortcut: "Ctrl+Shift+K".to_string(),
            }
        );

        let next = QuickAskConfig {
            enabled: true,
            shortcut: "Alt+K".to_string(),
        };
        save_config_at(&tmp.0, &next).unwrap();
        assert_eq!(load_config_at(&tmp.0).unwrap(), next);
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(tmp.0.join("desktop.json")).unwrap()).unwrap();
        assert_eq!(saved["unrelated"]["keep"], true);
        assert_eq!(saved["quick_ask"]["shortcut"], "Alt+K");
    }

    #[test]
    fn corrupt_config_is_never_overwritten_by_a_save() {
        let tmp = TempDir::new("corrupt");
        let path = tmp.0.join("desktop.json");
        fs::write(&path, "{not json").unwrap();
        assert!(save_config_at(&tmp.0, &QuickAskConfig::default()).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not json");
    }

    #[test]
    fn missing_config_loads_defaults() {
        let tmp = TempDir::new("missing");
        assert_eq!(load_config_at(&tmp.0).unwrap(), QuickAskConfig::default());
    }

    fn runtime(config: QuickAskConfig) -> QuickAskRuntime {
        QuickAskRuntime {
            config,
            registered: false,
            registered_shortcut: None,
            registration_error: None,
        }
    }

    #[test]
    fn healthy_registration_is_reported_additively() {
        let config = QuickAskConfig::default();
        let mut rt = runtime(config.clone());
        rt.apply_saved_config(config.clone(), Ok(()));
        let response = rt.response();
        assert!(response.registered);
        assert_eq!(response.registered_shortcut.as_deref(), Some("Alt+Space"));
        assert_eq!(response.registration_error, None);
        let wire = serde_json::to_value(&response).unwrap();
        assert_eq!(wire["enabled"], true);
        assert_eq!(wire["shortcut"], "Alt+Space");
        assert_eq!(wire["registered"], true);
        assert_eq!(wire["registered_shortcut"], "Alt+Space");
        assert_eq!(wire["registration_error"], Value::Null);
    }

    #[test]
    fn conflicted_registration_is_state_not_a_silent_fallback() {
        let config = QuickAskConfig::default();
        let mut rt = runtime(config.clone());
        let err = "register global shortcut Alt+Space: HotKey already registered".to_string();
        rt.apply_saved_config(config, Err(err.clone()));
        let response = rt.response();
        assert!(!response.registered);
        assert_eq!(response.registered_shortcut, None);
        assert_eq!(response.registration_error.as_deref(), Some(err.as_str()));
    }

    #[test]
    fn successful_save_clears_prior_registration_error() {
        let config = QuickAskConfig {
            enabled: true,
            shortcut: "Ctrl+Shift+K".to_string(),
        };
        let mut rt = runtime(config.clone());
        rt.apply_saved_config(
            config.clone(),
            Err("register global shortcut Ctrl+Shift+K: HotKey already registered".to_string()),
        );
        assert!(rt.registration_error.is_some());
        rt.apply_saved_config(config, Ok(()));
        let response = rt.response();
        assert!(response.registered);
        assert_eq!(
            response.registered_shortcut.as_deref(),
            Some("Ctrl+Shift+K")
        );
        assert_eq!(response.registration_error, None);
    }

    #[test]
    fn disabling_reports_inactive_and_hides_error_state() {
        let mut rt = runtime(QuickAskConfig::default());
        rt.apply_saved_config(
            QuickAskConfig::default(),
            Err("register global shortcut Alt+Space: HotKey already registered".to_string()),
        );
        rt.apply_saved_config(
            QuickAskConfig {
                enabled: false,
                shortcut: "Alt+Space".to_string(),
            },
            Err("register global shortcut Alt+Space: HotKey already registered".to_string()),
        );
        let response = rt.response();
        assert!(!response.enabled);
        assert!(!response.registered);
        assert_eq!(response.registered_shortcut, None);
        assert_eq!(response.registration_error, None);
        assert!(rt.registration_error.is_some());
    }

    #[test]
    fn disabled_main_fallback_registration_is_not_reported_as_quick_ask_active() {
        let mut rt = runtime(QuickAskConfig::default());
        rt.apply_saved_config(
            QuickAskConfig {
                enabled: false,
                shortcut: "Alt+Space".to_string(),
            },
            Ok(()),
        );
        assert!(rt.registered);
        assert_eq!(rt.registered_shortcut.as_deref(), Some("Alt+Space"));
        let response = rt.response();
        assert!(!response.registered);
        assert_eq!(response.registered_shortcut, None);
        assert_eq!(response.registration_error, None);
    }

    #[test]
    fn legacy_disk_config_without_runtime_fields_stays_compatible() {
        let tmp = TempDir::new("legacy-runtime-fields");
        fs::write(
            tmp.0.join("desktop.json"),
            r#"{"quick_ask":{"enabled":true,"shortcut":"Alt+Space"}}"#,
        )
        .unwrap();
        assert_eq!(load_config_at(&tmp.0).unwrap(), QuickAskConfig::default());
        save_config_at(&tmp.0, &QuickAskConfig::default()).unwrap();
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(tmp.0.join("desktop.json")).unwrap()).unwrap();
        let quick = saved["quick_ask"].as_object().unwrap();
        assert_eq!(
            quick.keys().map(String::as_str).collect::<Vec<_>>(),
            vec!["enabled", "shortcut"]
        );
    }

    #[test]
    fn shortcut_validation_accepts_required_presets() {
        for (input, expected) in [
            ("Alt+Space", "Alt+Space"),
            ("Ctrl+Shift+K", "Ctrl+Shift+K"),
            ("alt+k", "Alt+K"),
            ("Control+Shift+KeyK", "Ctrl+Shift+K"),
        ] {
            let canonical = validate_shortcut(input).unwrap();
            assert_eq!(canonical, expected);
            assert!(
                Shortcut::from_str(&canonical).is_ok(),
                "canonical shortcut no longer parses: {canonical}"
            );
        }
    }

    #[test]
    fn shortcut_validation_rejects_empty_garbage_and_bare_keys() {
        for invalid in [
            "",
            "   ",
            "not-a-real-shortcut",
            "Alt+",
            "K",
            "Shift+Shift+K",
        ] {
            assert!(
                validate_shortcut(invalid).is_err(),
                "invalid shortcut accepted: {invalid:?}"
            );
        }
    }

    #[test]
    fn shortcut_validation_accepts_german_modifier_and_key_names() {
        // dumbo normalize_hotkey parity: DE spellings register like EN ones.
        for (input, expected) in [
            ("Strg+Leer", "Ctrl+Space"),
            ("Strg+Umschalt+A", "Ctrl+Shift+A"),
            ("Steuerung+Leertaste", "Ctrl+Space"),
            ("Ctrl+Leer", "Ctrl+Space"),
        ] {
            let canonical = validate_shortcut(input).unwrap();
            assert_eq!(canonical, expected);
            assert!(
                Shortcut::from_str(&canonical).is_ok(),
                "canonical shortcut no longer parses: {canonical}"
            );
        }
    }

    #[test]
    fn overlay_url_join_resolves_under_both_origins() {
        // WebviewUrl::App("index.html?view=quick-ask") must resolve under the
        // dev server AND the bundled tauri:// origin — the overlay is a
        // React workbench view, not a separate document.
        let dev = tauri::Url::parse("http://localhost:1420/").unwrap();
        assert_eq!(
            dev.join("index.html?view=quick-ask").unwrap().as_str(),
            "http://localhost:1420/index.html?view=quick-ask"
        );
        let bundled = tauri::Url::parse("tauri://localhost/").unwrap();
        assert_eq!(
            bundled.join("index.html?view=quick-ask").unwrap().as_str(),
            "tauri://localhost/index.html?view=quick-ask"
        );
    }
}
