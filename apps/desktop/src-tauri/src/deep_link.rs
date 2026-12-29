//! `klanker://` URI scheme — Wave P6 deep-link routing.
//!
//! Registration is two-layered, matching the Tauri 2 deep-link plugin:
//!
//! - **Bundle time:** `plugins.deep-link.desktop.schemes: ["klanker"]` in
//!   `tauri.conf.json` makes installers register the scheme with the OS.
//! - **Runtime:** `register_all()` in [`setup`] re-asserts the scheme for
//!   portable/uninstalled runs (Windows: `HKCU\Software\Classes\klanker`).
//!
//! Delivery: a `klanker://` activation starts a second process with the URL
//! as its only argv — `tauri-plugin-single-instance` forwards that argv to
//! the running instance, `handle_cli_arguments` verifies the scheme against
//! the configured list and emits `deep-link://new-url`. Cold starts get the
//! same URLs via `get_current()`. Both paths land in [`open_url`].
//!
//! Routing contract (React workbench `launchDeepLink.ts`): `klanker://`
//! URLs map onto the app's launch params — `?ws`, `?session`, `?persona`,
//! `?view=inbox|workshop|workbench` — consumed once at mount and stripped. Chat is
//! the workbench's default view, so `klanker://chat?session=<id>` needs no
//! view param. Examples: `klanker://chat?session=<id>`,
//! `klanker://workshop`, `klanker://inbox`.

use tauri::{AppHandle, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

pub(crate) const SCHEME: &str = "klanker";

/// Surface ids that `klanker://<surface>` may name — the workbench views
/// `launchDeepLink.ts` honors (`inbox`, `workshop`, `workbench`) plus `chat`, its
/// default view. Anything else is dropped loudly-quiet rather than
/// navigating the window to a dead route.
const SURFACES: &[&str] = &["workshop", "workbench", "inbox", "chat"];

/// `klanker://<surface>?<params>` → `/<prefix>?<params>#/<surface>` — the
/// path is relative so it lands under whichever origin the main window is
/// on (vite dev vs bundled `tauri://`). `None` for foreign schemes and
/// unknown surfaces.
pub(crate) fn route_target(url: &tauri::Url) -> Option<String> {
    if url.scheme() != SCHEME {
        return None;
    }
    // `klanker://chat` puts the surface in the host slot; also accept the
    // path form `klanker:///chat` (URL parsers disagree on empty hosts).
    let host = url.host_str().unwrap_or("").trim().to_string();
    let surface = if !host.is_empty() {
        host
    } else {
        url.path().trim_matches('/').to_string()
    };
    if surface.is_empty() || !SURFACES.contains(&surface.as_str()) {
        return None;
    }
    // Map onto the workbench launch-param contract: `?view=<view>` for the
    // named views; `chat` is the default view and takes params verbatim.
    // Query params pass through uninterpreted — `launchDeepLink.ts` owns
    // the semantics (`ws`, `session`, `persona`).
    match surface.as_str() {
        "chat" => Some(format!(
            "index.html{}",
            url.query().map(|q| format!("?{q}")).unwrap_or_default()
        )),
        view => Some(format!(
            "index.html?view={view}{}",
            url.query().map(|q| format!("&{q}")).unwrap_or_default()
        )),
    }
}

/// Route one `klanker://` URL onto the main window: navigate to the
/// workbench URL and raise the window. Non-routable URLs are logged
/// and dropped — a malformed link must never blank the workbench.
pub fn open_url(app: &AppHandle, url: &tauri::Url) {
    let Some(target) = route_target(url) else {
        eprintln!("[deep-link] unroutable url: {url}");
        return;
    };
    let Some(window) = app.get_webview_window(crate::tray::MAIN_LABEL) else {
        eprintln!("[deep-link] main window missing — {url} dropped");
        return;
    };
    let current = match window.url() {
        Ok(url) => url,
        Err(err) => {
            eprintln!("[deep-link] cannot read main window url: {err}");
            return;
        }
    };
    let resolved = match current.join(&target) {
        Ok(url) => url,
        Err(err) => {
            eprintln!("[deep-link] cannot resolve {target:?}: {err}");
            return;
        }
    };
    eprintln!("[deep-link] {url} -> {resolved}");
    if let Err(err) = window.navigate(resolved) {
        eprintln!("[deep-link] navigate failed: {err}");
        return;
    }
    crate::tray::show_main(app);
}

/// Install the deep-link plumbing: runtime scheme registration (packaged
/// installs also get it from the bundle config), the live `new-url` leg
/// (single-instance argv forwarding), and the cold-start leg (`get_current`
/// — process launched *by* a `klanker://` activation).
pub fn setup(app: &AppHandle) {
    if let Err(err) = app.deep_link().register_all() {
        eprintln!("[deep-link] register_all failed: {err}");
    }
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            open_url(&handle, &url);
        }
    });
    match app.deep_link().get_current() {
        Ok(Some(urls)) => {
            for url in urls {
                open_url(app, &url);
            }
        }
        Ok(None) => {}
        Err(err) => eprintln!("[deep-link] get_current failed: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> tauri::Url {
        tauri::Url::parse(raw).unwrap()
    }

    #[test]
    fn surface_routes_to_view_param() {
        assert_eq!(
            route_target(&parse("klanker://workshop")).unwrap(),
            "index.html?view=workshop"
        );
        assert_eq!(
            route_target(&parse("klanker://inbox")).unwrap(),
            "index.html?view=inbox"
        );
        // chat is the workbench's default view — no view param needed.
        assert_eq!(
            route_target(&parse("klanker://chat")).unwrap(),
            "index.html"
        );
    }

    #[test]
    fn launch_params_forward_verbatim() {
        // ?session=<id> is the workbench's launch contract — chat opens on it.
        assert_eq!(
            route_target(&parse("klanker://chat?session=s_abc123")).unwrap(),
            "index.html?session=s_abc123"
        );
        assert_eq!(
            route_target(&parse("klanker://chat?session=s_1&persona=ops&ws=ws-a")).unwrap(),
            "index.html?session=s_1&persona=ops&ws=ws-a"
        );
        // Named views keep their launch params alongside ?view=.
        assert_eq!(
            route_target(&parse("klanker://workshop?ws=ws-a")).unwrap(),
            "index.html?view=workshop&ws=ws-a"
        );
    }

    #[test]
    fn path_form_and_case() {
        // URL::parse lowercases the host — surface ids are lowercase anyway.
        assert_eq!(
            route_target(&parse("klanker:///chat")).unwrap(),
            "index.html"
        );
    }

    #[test]
    fn foreign_scheme_and_unknown_surface_drop() {
        assert!(route_target(&parse("https://example.com/chat")).is_none());
        assert!(route_target(&parse("klanker://nope")).is_none());
        assert!(route_target(&parse("klanker://")).is_none());
        assert!(route_target(&parse("klanker:///")).is_none());
    }

    #[test]
    fn routed_target_resolves_under_both_origins() {
        // The route target must land on the bundled tauri:// origin AND
        // the vite dev origin — relative targets join correctly under both.
        let target = route_target(&parse("klanker://chat?session=s_1")).unwrap();
        let dev = tauri::Url::parse("http://localhost:1420/").unwrap();
        assert_eq!(
            dev.join(&target).unwrap().as_str(),
            "http://localhost:1420/index.html?session=s_1"
        );
        let bundled = tauri::Url::parse("tauri://localhost/").unwrap();
        assert_eq!(
            bundled.join(&target).unwrap().as_str(),
            "tauri://localhost/index.html?session=s_1"
        );
    }
}
