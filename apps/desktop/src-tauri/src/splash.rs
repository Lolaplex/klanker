//! Lightweight startup splash window.
//!
//! Desktop cold start always shows this static mark (Fabian, chat, 2026-11-30).
//! A tray open does not build this window. The SVG intro is step 1 of the
//! first-launch flow in the web shell, and it plays only while that flow is
//! on the intro step.
//!
//! The splash is a static frontend asset with no JavaScript. React closes it
//! after the main app mounts; a six-second native deadline closes it even when
//! the webview never gets that far.

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub const SPLASH_LABEL: &str = "splash";
static SPLASH_DISMISSED: AtomicBool = AtomicBool::new(false);
const SPLASH_TIMEOUT: Duration = Duration::from_secs(6);

// Same ten-bot D geometry as apps/web KlankerMark. The bundled file is
// copied verbatim into the Vite dev server and dist root.
#[allow(dead_code)]
const SPLASH_HTML: &str = include_str!("../../../web/public/splash.html");

#[allow(dead_code)]
fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[allow(dead_code)]
pub(crate) fn splash_data_url() -> String {
    format!(
        "data:text/html;charset=utf-8,{}",
        percent_encode(SPLASH_HTML)
    )
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(crate::tray::MAIN_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub(crate) fn close_splash_and_show_main(app: &AppHandle) {
    SPLASH_DISMISSED.store(true, Ordering::SeqCst);
    if let Some(splash) = app.get_webview_window(SPLASH_LABEL) {
        let _ = splash.hide();
        if splash.destroy().is_err() {
            let _ = splash.close();
        }
    }
    show_main(app);
}

pub fn setup_splash(app: &AppHandle) -> Result<(), String> {
    if SPLASH_DISMISSED.load(Ordering::SeqCst) {
        show_main(app);
        return Ok(());
    }
    let main_visible = app
        .get_webview_window(crate::tray::MAIN_LABEL)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    if main_visible {
        SPLASH_DISMISSED.store(true, Ordering::SeqCst);
        crate::startup_trace_mark("window_visible", crate::TRACE_WINDOW_VISIBLE);
        return Ok(());
    }
    if app.get_webview_window(SPLASH_LABEL).is_some() {
        return Ok(());
    }
    let splash_url = WebviewUrl::App("splash.html".into());
    WebviewWindowBuilder::new(app, SPLASH_LABEL, splash_url)
        .title("Klanker")
        .inner_size(360.0, 220.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(true)
        .center()
        .focused(false)
        .background_color(tauri::utils::config::Color(0, 0, 0, 255))
        .build()
        .map_err(|e| format!("create splash window: {e}"))?;
    crate::startup_trace_mark("window_visible", crate::TRACE_WINDOW_VISIBLE);

    let handle = app.clone();
    thread::spawn(move || {
        thread::sleep(SPLASH_TIMEOUT);
        let closer = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if closer.get_webview_window(SPLASH_LABEL).is_some() {
                close_splash_and_show_main(&closer);
            }
        });
    });
    Ok(())
}

#[tauri::command]
pub fn close_splash(app: AppHandle) {
    close_splash_and_show_main(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splash_window_uses_the_bundled_asset_without_document_write() {
        let src = include_str!("splash.rs");
        let start = src.find("pub fn setup_splash").expect("setup_splash");
        let end = src[start..]
            .find("#[tauri::command]")
            .map(|offset| start + offset)
            .expect("setup_splash end");
        let body = &src[start..end];
        assert!(body.contains("WebviewUrl::App(\"splash.html\".into())"));
        assert!(!body.contains("about:blank"));
        assert!(!body.contains("document.write"));
        assert!(!body.contains("initialization_script"));
    }

    #[test]
    fn splash_payload_is_embedded_monochrome_and_scriptless() {
        assert!(SPLASH_HTML.contains("background:rgb(0,0,0)"));
        assert!(!SPLASH_HTML.contains('#'));
        let shell = SPLASH_HTML.find(r##"<rect width="24" height="24" rx="5" fill="rgb(0,0,0)"/>"##);
        let bots = SPLASH_HTML.find(r##"<g transform="rotate(45 12 12)" fill="rgb(255,255,255)">"##);
        let eyes = SPLASH_HTML.find(r##"<g transform="rotate(45 12 12)" fill="rgb(0,0,0)">"##);
        assert!(shell.is_some() && bots.is_some() && eyes.is_some());
        assert!(shell < bots && bots < eyes);
        assert!(!SPLASH_HTML.contains("@keyframes"));
        assert!(!SPLASH_HTML.contains("animation:"));
        assert!(SPLASH_HTML.contains("<svg"));
        assert!(!SPLASH_HTML.contains("<script"));
        assert!(!SPLASH_HTML.contains("http://") && !SPLASH_HTML.contains("https://"));
    }

    #[test]
    fn splash_data_url_is_encoded_data_html() {
        let url = splash_data_url();
        assert!(url.starts_with("data:text/html;charset=utf-8,"));
        assert!(url.contains("%3Csvg"));
        assert!(!url.contains('<'));
        assert!(!url.contains('#'));
        tauri::Url::parse(&url).unwrap();
    }

    #[test]
    fn percent_encoding_leaves_only_unreserved_ascii() {
        let encoded = percent_encode("<tag a=\"#x\">ä");
        assert_eq!(encoded, "%3Ctag%20a%3D%22%23x%22%3E%C3%A4");
    }
}
