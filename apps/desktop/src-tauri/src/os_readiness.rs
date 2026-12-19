//! Cross-OS desktop readiness report (klanker#364, P2-B2).
//!
//! One honest inventory of the OS-level permissions the desktop shell
//! needs for its feeler plane (screen capture, accessibility, microphone,
//! input injection), with platform settings deep-links so the UI can send
//! the user straight to the right pane. Permission state probing is
//! best-effort: what the OS does not tell us is reported `unknown`,
//! never silently assumed granted.

use serde::{Deserialize, Serialize};

/// One OS permission the shell cares about.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionCheck {
    pub id: String,
    pub label: String,
    /// granted | missing | unknown — never silently assumed.
    pub status: String,
    /// Deep-link into the platform settings pane (empty when none exists).
    pub settings_url: String,
    /// app = this process needs it; terminal = the agent terminal runtime does.
    pub scope: String,
}

impl PermissionCheck {
    fn new(
        id: &str,
        label: &str,
        status: &str,
        settings_url: &str,
        scope: &str,
    ) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
            status: status.to_string(),
            settings_url: settings_url.to_string(),
            scope: scope.to_string(),
        }
    }
}

/// Full readiness rollup for the desktop shell on this host.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessReport {
    pub os: String,
    pub arch: String,
    /// linux only: wayland | x11 | unknown — empty on other OSes.
    pub display_server: String,
    pub permissions: Vec<PermissionCheck>,
    /// true when no permission is explicitly `missing` (unknown is honest,
    /// not a blocker — the user may simply need to trigger the OS prompt).
    pub ready: bool,
}

pub fn current_os() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "other"
    }
}

pub fn current_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else if cfg!(target_arch = "x86_64") {
        "x86_64"
    } else {
        "other"
    }
}

/// Linux display server detection — Wayland vs X11 changes the capture/
/// injection story entirely (portal vs XShm, ydotool vs XTEST).
pub fn display_server() -> String {
    if !cfg!(target_os = "linux") {
        return String::new();
    }
    if std::env::var("WAYLAND_DISPLAY").is_ok() {
        return "wayland".to_string();
    }
    if std::env::var("DISPLAY").is_ok() {
        return "x11".to_string();
    }
    "unknown".to_string()
}

fn macos_permissions() -> Vec<PermissionCheck> {
    vec![
        PermissionCheck::new(
            "screen_recording",
            "Screen Recording",
            "unknown",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            "app",
        ),
        PermissionCheck::new(
            "accessibility",
            "Accessibility",
            "unknown",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            "app",
        ),
        PermissionCheck::new(
            "microphone",
            "Microphone",
            "unknown",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            "app",
        ),
    ]
}

fn windows_permissions() -> Vec<PermissionCheck> {
    vec![
        PermissionCheck::new(
            "ui_automation",
            "UI Automation",
            // UIA needs no explicit grant on Windows — it is part of the OS.
            "granted",
            "",
            "app",
        ),
        PermissionCheck::new(
            "microphone",
            "Microphone",
            "unknown",
            "ms-settings:privacy-microphone",
            "app",
        ),
    ]
}

fn linux_permissions(_display: &str) -> Vec<PermissionCheck> {
    // Portal state is not probeable without side effects on either
    // display server — report unknown honestly, never assume granted.
    vec![
        PermissionCheck::new(
            "portal",
            "XDG Desktop Portal (screen capture / input)",
            "unknown",
            "",
            "app",
        ),
        PermissionCheck::new(
            "microphone",
            "Microphone",
            "unknown",
            "",
            "app",
        ),
    ]
}

/// Build the report for the current host. Permission probing beyond what
/// the OS exposes without side effects is deliberately not done here —
/// `unknown` entries are honest and the UI offers the settings deep-link.
pub fn build_report() -> ReadinessReport {
    let os = current_os();
    let display = display_server();
    let permissions = match os {
        "macos" => macos_permissions(),
        "windows" => windows_permissions(),
        "linux" => linux_permissions(&display),
        _ => Vec::new(),
    };
    let ready = permissions.iter().all(|p| p.status != "missing");
    ReadinessReport {
        os: os.to_string(),
        arch: current_arch().to_string(),
        display_server: display,
        permissions,
        ready,
    }
}

/// Tauri command: structured readiness report for the onboarding wizard
/// and settings surfaces.
#[tauri::command]
pub fn desktop_readiness_report() -> ReadinessReport {
    build_report()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_schema_shape() {
        let report = build_report();
        assert!(!report.os.is_empty());
        assert!(!report.arch.is_empty());
        assert!(["macos", "windows", "linux", "other"].contains(&report.os.as_str()));
        assert!(["aarch64", "x86_64", "other"].contains(&report.arch.as_str()));
    }

    #[test]
    fn report_serializes_to_json() {
        let report = build_report();
        let json = serde_json::to_string(&report).unwrap();
        assert!(json.contains("\"os\""));
        assert!(json.contains("\"arch\""));
        assert!(json.contains("\"displayServer\""));
        assert!(json.contains("\"permissions\""));
        assert!(json.contains("\"ready\""));
        let roundtrip: ReadinessReport = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip, report);
    }

    #[test]
    fn permission_status_vocab() {
        for permission in build_report().permissions {
            assert!(
                ["granted", "missing", "unknown"].contains(&permission.status.as_str()),
                "unexpected status {} on {}",
                permission.status,
                permission.id
            );
            assert!(["app", "terminal"].contains(&permission.scope.as_str()));
        }
    }

    #[test]
    fn macos_entries_have_settings_deeplinks() {
        let entries = macos_permissions();
        let ids: Vec<&str> = entries.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["screen_recording", "accessibility", "microphone"]);
        for entry in &entries {
            assert!(
                entry.settings_url.starts_with("x-apple.systempreferences:"),
                "{} missing apple deep-link",
                entry.id
            );
        }
    }

    #[test]
    fn windows_entries_cover_uia_and_microphone() {
        let entries = windows_permissions();
        let ids: Vec<&str> = entries.iter().map(|p| p.id.as_str()).collect();
        assert!(ids.contains(&"ui_automation"));
        assert!(ids.contains(&"microphone"));
        let mic = entries.iter().find(|p| p.id == "microphone").unwrap();
        assert_eq!(mic.settings_url, "ms-settings:privacy-microphone");
        let uia = entries.iter().find(|p| p.id == "ui_automation").unwrap();
        assert_eq!(uia.status, "granted"); // UIA is part of the OS
    }

    #[test]
    fn linux_entries_cover_portal() {
        for display in ["wayland", "x11", "unknown"] {
            let entries = linux_permissions(display);
            assert!(entries.iter().any(|p| p.id == "portal"));
            assert!(entries.iter().any(|p| p.id == "microphone"));
        }
    }

    #[test]
    fn display_server_empty_off_linux() {
        if !cfg!(target_os = "linux") {
            assert_eq!(display_server(), "");
        }
    }

    #[test]
    fn ready_means_no_missing() {
        let report = build_report();
        let any_missing = report.permissions.iter().any(|p| p.status == "missing");
        assert_eq!(report.ready, !any_missing);
    }
}
