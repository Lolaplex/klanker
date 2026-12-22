//! Tray presence: close-to-tray and the native menu.
//!
//! Menu: Open Klanker / Restart serve / Stop serve / Open logs / Quit.
//! Quit is close-to-tray semantics for the daemon too: the resident serve
//! keeps running for a warm next launch. Only the explicit Stop serve action
//! retires it.
//! The global hotkey lives in `quick_ask` — its disabled fallback calls
//! `show_main` here and asks the frontend to focus the chat composer.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

pub const MAIN_LABEL: &str = "main";

static QUITTING: AtomicBool = AtomicBool::new(false);

pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// Raise the workbench and ask the frontend to focus the chat composer.
///
/// This shows the window created at startup. It does not build a splash
/// and it does not replay the launch intro. Dumbo does the same: tray
/// open calls `show_overlay_window` (`Lolaplex/dumbo` `src-tauri/src/overlay.rs`),
/// and the splash is only `show_splash` during setup.
pub fn show_main(app: &AppHandle) {
    // Watchdog gate: a dead/gated webview is never painted as a blank
    // window the user cannot close (dumbo allow_show semantics).
    if !crate::watchdog::allow_show(app, MAIN_LABEL) {
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit("klanker:focus-composer", ());
    }
}

fn open_logs(app: &AppHandle) {
    let Ok(path) = crate::serve::log_path(app) else {
        return;
    };
    let target = path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or(path);
    #[cfg(target_os = "windows")]
    let prog = "explorer";
    #[cfg(target_os = "macos")]
    let prog = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let prog = "xdg-open";
    let mut cmd = std::process::Command::new(prog);
    cmd.arg(&target);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let _ = cmd.spawn();
}

fn restart_serve(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::serve::serve_restart(app, None).await;
    });
}

fn stop_serve(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::serve::serve_stop(app).await;
    });
}

pub(crate) fn validate_tray_icon_rgba(len: usize, width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Err("tray icon width and height must be non-zero".into());
    }
    if width > 128 || height > 128 {
        return Err("tray icon dimensions must be <= 128px".into());
    }
    let expected = width as usize * height as usize * 4;
    if len != expected {
        return Err(format!("tray icon rgba length mismatch: got {len}, expected {expected}"));
    }
    Ok(())
}

/// Push a rasterized persona face into the tray. An empty buffer with
/// `width == 0` resets to the packaged default icon.
#[tauri::command]
pub fn set_tray_icon(app: AppHandle, rgba: Vec<u8>, width: u32, height: u32) -> Result<(), String> {
    let Some(tray) = app.tray_by_id("main") else {
        return Err("tray icon is not initialized".into());
    };
    if rgba.is_empty() && width == 0 {
        let icon = app
            .default_window_icon()
            .cloned()
            .ok_or_else(|| "no default window icon for tray".to_string())?;
        return tray.set_icon(Some(icon)).map_err(|e| e.to_string());
    }
    validate_tray_icon_rgba(rgba.len(), width, height)?;
    let img = tauri::image::Image::new_owned(rgba, width, height);
    tray.set_icon(Some(img)).map_err(|e| e.to_string())
}

pub(crate) fn update_tray_tooltip(app: &AppHandle, st: &crate::serve::ServeStatus) {
    if let Some(tray) = app.tray_by_id("main") {
        let tip = if st.state == "ready" || st.state == "running" {
            format!(
                "Klanker — serve :{} ({})",
                st.port,
                if st.owned { "managed" } else { "external" }
            )
        } else {
            format!("Klanker — serve {}", st.state)
        };
        let _ = tray.set_tooltip(Some(&tip));
    }
}

/// Wire the tray icon, menu, and close-to-tray behavior.
pub fn setup_tray(app: &AppHandle) -> Result<(), String> {
    let open = MenuItemBuilder::with_id("tray-open", "Open Klanker")
        .build(app)
        .map_err(|e| e.to_string())?;
    let restart = MenuItemBuilder::with_id("tray-restart", "Restart serve")
        .build(app)
        .map_err(|e| e.to_string())?;
    let stop = MenuItemBuilder::with_id("tray-stop-serve", "Stop serve")
        .build(app)
        .map_err(|e| e.to_string())?;
    let logs = MenuItemBuilder::with_id("tray-logs", "Open logs")
        .build(app)
        .map_err(|e| e.to_string())?;
    let quit = MenuItemBuilder::with_id("tray-quit", "Quit")
        .build(app)
        .map_err(|e| e.to_string())?;
    let menu = MenuBuilder::new(app)
        .items(&[&open, &restart, &stop, &logs])
        .separator()
        .item(&quit)
        .build()
        .map_err(|e| e.to_string())?;

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| "no default window icon for tray".to_string())?;

    let builder = TrayIconBuilder::with_id("main").icon(icon);
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true);
    builder
        .menu(&menu)
        .tooltip("Klanker")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => show_main(app),
            "tray-restart" => restart_serve(app),
            "tray-stop-serve" => stop_serve(app),
            "tray-logs" => open_logs(app),
            "tray-quit" => {
                QUITTING.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;

    // Close-to-tray: window close hides, the serve keeps running.
    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        let w = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !is_quitting() {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        });
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_tray_icon_rgba;

    #[test]
    fn tray_open_does_not_build_a_splash() {
        let src = include_str!("tray.rs");
        let start = src.find("pub fn show_main").expect("show_main");
        let body = &src[start..start + 500];
        assert!(!body.contains("setup_splash"));
        assert!(!body.contains("SPLASH_LABEL"));
        assert!(body.contains("window.show()"));
    }

    #[test]
    fn tray_quit_leaves_resident_serve_untouched() {
        let src = include_str!("tray.rs");
        let start = src.find("\"tray-quit\" =>").expect("tray-quit handler");
        let body = &src[start..start + 180];
        assert!(!body.contains("kill_owned"), "quit must not kill the resident serve");
        assert!(body.contains("app.exit(0)"));
    }

    #[test]
    fn tray_icon_is_template_only_under_macos_cfg() {
        let src = include_str!("tray.rs");
        let start = src
            .find("let builder = TrayIconBuilder")
            .expect("tray builder");
        let body = &src[start..start + 240];
        assert!(body.contains("#[cfg(target_os = \"macos\")]"));
        assert!(body.contains("icon_as_template(true)"));
    }

    #[test]
    fn tray_icon_rgba_bounds_are_strict() {
        assert!(validate_tray_icon_rgba(32 * 32 * 4, 32, 32).is_ok());
        assert!(validate_tray_icon_rgba(0, 0, 32).is_err());
        assert!(validate_tray_icon_rgba(4, 1, 129).is_err());
        assert!(validate_tray_icon_rgba(15, 2, 2).is_err());
    }

}
