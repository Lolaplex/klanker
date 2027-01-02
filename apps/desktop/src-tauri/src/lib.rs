pub mod ambient;
pub mod autostart;
pub mod deep_link;
pub mod discovery;
pub mod host_rpc;
pub mod migrate;
pub mod os_readiness;
pub mod overlay;
pub mod provision;
pub mod quick_ask;
pub mod registry;
pub mod secrets;
pub mod selection;
pub mod serve;
pub mod splash;
pub mod tray;
pub mod updater;
pub mod watchdog;

use serde_json::{Map, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

// --- opt-in startup tracing -------------------------------------------------

pub(crate) const TRACE_PROCESS_START: u8 = 1 << 0;
pub(crate) const TRACE_WINDOW_VISIBLE: u8 = 1 << 1;
pub(crate) const TRACE_SERVE_WARMING: u8 = 1 << 2;
pub(crate) const TRACE_SERVE_READY: u8 = 1 << 3;

fn startup_trace_enabled() -> bool {
    std::env::var("KLANKER_STARTUP_TRACE")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false)
}

/// Emit one `[startup-trace] <mark> +<ms>ms` stderr mark when opted in.
/// `bit` deduplicates repeated probes (health polling) without caller state.
pub(crate) fn startup_trace_mark(mark: &str, bit: u8) {
    if !startup_trace_enabled() {
        return;
    }
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::OnceLock;
    use std::time::Instant;

    static START: OnceLock<Instant> = OnceLock::new();
    static SEEN: AtomicU8 = AtomicU8::new(0);
    if bit != 0 && (SEEN.fetch_or(bit, Ordering::SeqCst) & bit) != 0 {
        return;
    }
    let elapsed = START.get_or_init(Instant::now).elapsed();
    eprintln!("[startup-trace] {} +{}ms", mark, elapsed.as_millis());
}

/// Windows 10 (build < 22000) paints a permanent DWM accent border on
/// undecorated shadowed windows; Windows 11+ does not. Pure so unit tests
/// run on every target.
fn windows_needs_shadow_disabled(build: u32) -> bool {
    build > 0 && build < 22000
}

#[cfg(target_os = "windows")]
fn windows_build_number() -> Option<u32> {
    #[repr(C)]
    struct OsVersionInfoW {
        dw_os_version_info_size: u32,
        dw_major_version: u32,
        dw_minor_version: u32,
        dw_build_number: u32,
        dw_platform_id: u32,
        sz_csd_version: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(lpVersionInformation: *mut OsVersionInfoW) -> i32;
    }
    let mut info = OsVersionInfoW {
        dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
        dw_major_version: 0,
        dw_minor_version: 0,
        dw_build_number: 0,
        dw_platform_id: 0,
        sz_csd_version: [0u16; 128],
    };
    let status = unsafe { RtlGetVersion(&mut info) };
    if status == 0 {
        Some(info.dw_build_number)
    } else {
        None
    }
}

fn startup_trace_url(mut url: tauri::Url) -> tauri::Url {
    if !matches!(url.scheme(), "http" | "https" | "tauri") {
        return url;
    }
    let already_enabled = url.query_pairs().any(|(key, value)| {
        key == "startup_trace" && matches!(value.as_ref(), "1" | "true" | "yes" | "on")
    });
    if !already_enabled {
        url.query_pairs_mut().append_pair("startup_trace", "1");
    }
    url
}

pub(crate) fn desktop_host_dir_with(env_override: Option<&str>) -> Result<PathBuf, String> {
    if let Some(val) = env_override.map(str::trim).filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(val));
    }
    dirs::home_dir()
        .map(|h| h.join(".agents"))
        .ok_or_else(|| "no home dir".to_string())
}

/// Canonical host root for Desktop & CLI (`AGENTS_HOST_DIR` or `~/.agents`).
pub(crate) fn desktop_host_dir() -> Result<PathBuf, String> {
    let raw = std::env::var("AGENTS_HOST_DIR").ok();
    desktop_host_dir_with(raw.as_deref())
}

// --- canonical cross-process agents.json mutation protocol ------------------
//
// This uses the same synchronization protocol as agents-workspace
// `Host.update_host_config`: writers serialize on
// `<host>/run/agents.json.lock`, strictly distinguish a
// missing config from an unreadable/malformed one, then perform one atomic
// read-merge-write. The lock handle itself is the lock; dropping it after a
// crash or normal return releases the OS advisory lock. Windows peers can
// surface ERROR_SHARING_VIOLATION (32) / ERROR_LOCK_VIOLATION (33), which are
// retried like a held lock.
const HOST_CONFIG_LOCK_TIMEOUT: Duration = Duration::from_secs(10);

struct HostConfigLock {
    _file: File,
}

fn host_config_lock_path(host_dir: &Path) -> PathBuf {
    host_dir.join("run").join("agents.json.lock")
}

fn is_lock_sharing_violation(e: &std::io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(32) | Some(33))
}

fn acquire_host_config_lock(host_dir: &Path) -> Result<HostConfigLock, String> {
    let lock_path = host_config_lock_path(host_dir);
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create host lock dir: {e}"))?;
    }
    let deadline = Instant::now() + HOST_CONFIG_LOCK_TIMEOUT;
    let mut delay = Duration::from_millis(5);
    loop {
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        opts.mode(0o600);
        match opts.open(&lock_path) {
            Ok(file) => match file.try_lock() {
                Ok(()) => return Ok(HostConfigLock { _file: file }),
                Err(std::fs::TryLockError::WouldBlock) => {}
                Err(std::fs::TryLockError::Error(e)) => {
                    if !is_lock_sharing_violation(&e) {
                        return Err(format!("lock host config: {e}"));
                    }
                }
            },
            Err(e) => {
                if !is_lock_sharing_violation(&e) {
                    return Err(format!("open host config lockfile: {e}"));
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "host config lock timeout ({})",
                lock_path.display()
            ));
        }
        std::thread::sleep(delay);
        delay = (delay * 2).min(Duration::from_millis(200));
    }
}

fn read_host_config_strict(agents_path: &Path) -> Result<Map<String, Value>, String> {
    let raw = match fs::read_to_string(agents_path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(e) => {
            return Err(format!(
                "unreadable host config: {}: {e}",
                agents_path.display()
            ));
        }
    };
    let value: Value = serde_json::from_str(&raw).map_err(|e| {
        format!("malformed host config: {}: {e}", agents_path.display())
    })?;
    value.as_object().cloned().ok_or_else(|| {
        format!(
            "host config must contain a JSON object: {}",
            agents_path.display()
        )
    })
}

const B58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

fn base58_encode(data: &[u8]) -> String {
    let zeros = data.iter().take_while(|byte| **byte == 0).count();
    let mut digits: Vec<u8> = Vec::new();
    for byte in data.iter().skip(zeros) {
        let mut carry = *byte as u16;
        for digit in digits.iter_mut() {
            carry += (*digit as u16) << 8;
            *digit = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = "1".repeat(zeros);
    for digit in digits.iter().rev() {
        out.push(B58_ALPHABET[*digit as usize] as char);
    }
    out
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn read_public_key_half(
    file: &mut File,
    offset: u64,
    hex_encoded: bool,
) -> Result<Vec<u8>, String> {
    let len = if hex_encoded { 64 } else { 32 };
    let mut raw = vec![0u8; len];
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.read_exact(&mut raw))
        .map_err(|e| format!("read host key public half: {e}"))?;
    if !hex_encoded {
        return Ok(raw);
    }
    let mut out = Vec::with_capacity(32);
    for pair in raw.chunks_exact(2) {
        let hi = hex_nibble(pair[0]).ok_or_else(|| "host key hex is malformed".to_string())?;
        let lo = hex_nibble(pair[1]).ok_or_else(|| "host key hex is malformed".to_string())?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

/// DID fallback for the canonical agents-keys sodium secret layout. The file
/// stores seed||public-key; only the public half is read. Seed-only legacy
/// files stay fail-closed because deriving them here would require reading
/// private key material into the desktop process.
fn legacy_host_key_did(host_dir: &Path) -> Result<Option<String>, String> {
    let path = host_dir.join("keys").join("host.ed25519");
    let mut file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("unreadable host key: {}: {e}", path.display())),
    };
    let len = file
        .metadata()
        .map_err(|e| format!("stat host key: {}: {e}", path.display()))?
        .len();
    if len == 0 {
        return Ok(None);
    }

    let tail_len = len.min(4) as usize;
    let mut tail = vec![0u8; tail_len];
    file.seek(SeekFrom::End(-(tail_len as i64)))
        .and_then(|_| file.read_exact(&mut tail))
        .map_err(|e| format!("read host key trailer: {}: {e}", path.display()))?;
    let trailing = tail
        .iter()
        .rev()
        .take_while(|b| matches!(**b, b'\r' | b'\n'))
        .count() as u64;
    let effective_len = if matches!(len, 64 | 128) {
        len
    } else {
        len.saturating_sub(trailing)
    };
    let (offset, hex_encoded) = match effective_len {
        64 => (32, false),
        128 => (64, true),
        _ => {
            return Err(format!(
                "unsupported host key format: {} (len {effective_len}); refusing to mint a replacement host_id",
                path.display()
            ))
        }
    };
    let public = read_public_key_half(&mut file, offset, hex_encoded)
        .map_err(|e| format!("{}: {}", path.display(), e))?;
    if public.len() != 32 {
        return Err(format!("host key public half is malformed: {}", path.display()));
    }
    let mut prefixed = Vec::with_capacity(34);
    prefixed.extend_from_slice(&[0xed, 0x01]);
    prefixed.extend_from_slice(&public);
    Ok(Some(format!("did:key:z{}", base58_encode(&prefixed))))
}

fn write_host_config_atomic(host_dir: &Path, map: &Map<String, Value>) -> Result<(), String> {
    let agents_path = host_dir.join("agents.json");
    let mut payload = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    payload.push('\n');
    let tmp = host_dir.join(format!(
        ".agents.json.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let write_result = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut file = opts.open(&tmp)?;
        file.write_all(payload.as_bytes())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write agents.json temp: {err}"));
    }
    if let Err(err) = fs::rename(&tmp, &agents_path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename agents.json: {err}"));
    }
    Ok(())
}

/// Resolve persistent `host_id` in canonical order: `agents.json`, then the
/// agents-keys sodium public-half DID, then an atomically persisted `host_<hex>`.
/// Existing valid legacy ids win; corrupt config or unsupported key material
/// fails closed and is never overwritten by a replacement identity.
pub(crate) fn desktop_host_id_at(host_dir: &Path) -> Result<String, String> {
    fs::create_dir_all(host_dir).map_err(|e| format!("create host dir: {e}"))?;
    let _guard = acquire_host_config_lock(host_dir)?;
    let agents_path = host_dir.join("agents.json");
    let mut map = read_host_config_strict(&agents_path)?;

    if let Some(raw) = map.get("host_id") {
        if let Some(existing) = raw
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(existing.to_string());
        }
        return Err(format!(
            "host config has malformed host_id: {}",
            agents_path.display()
        ));
    }

    if let Some(did) = legacy_host_key_did(host_dir)? {
        map.insert("host_id".to_string(), Value::String(did.clone()));
        write_host_config_atomic(host_dir, &map)?;
        return Ok(did);
    }

    let minted = format!("host_{}", uuid::Uuid::new_v4().simple());
    map.insert("host_id".to_string(), Value::String(minted.clone()));
    write_host_config_atomic(host_dir, &map)?;
    Ok(minted)
}

pub(crate) fn require_host_id_at(host_dir: &Path) -> Result<String, String> {
    desktop_host_id_at(host_dir).map_err(|e| format!("host identity unavailable: {e}"))
}

/// Canonical local host identity, failing closed when `agents.json` cannot
/// be trusted. Callers that adopt, spawn, enroll, or kill by identity must
/// propagate this error instead of degrading it to an absent guard.
pub(crate) fn require_desktop_host_id() -> Result<String, String> {
    let host_dir = desktop_host_dir()?;
    require_host_id_at(&host_dir)
}

/// abi/v1 §3.4: raw keyring reads are NOT webview-accessible. The webview
/// may only learn presence (`secret_status`) and write (`secret_set` /
/// `secret_delete`); Rust mediates reads itself for serve/auth flows.
///
/// `legacy_account` names a superseded account (the pre-#56 id-keyed
/// `relay.<id>` slot): when `account` is absent but `legacy_account`
/// holds a value, the secret is migrated account-to-account inside the
/// keyring — presence is still the only thing the webview ever learns.
#[tauri::command]
fn secret_status(account: String, legacy_account: Option<String>) -> bool {
    if !secrets::valid_account(&account) {
        return false;
    }
    if secrets::present(&account) {
        return true;
    }
    if let Some(legacy) = legacy_account
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty() && a != &account)
        .filter(|a| secrets::valid_account(a))
    {
        if let Some(value) = secrets::get(&legacy) {
            if secrets::set(&account, &value).is_ok() {
                secrets::delete(&legacy);
                return true;
            }
        }
    }
    false
}

#[tauri::command]
async fn secret_set(account: String, secret: String) -> Result<(), String> {
    // Keyring writes can block for seconds (Windows Credential Manager,
    // vault lock wait up to 10s) — off the IPC handler thread.
    tauri::async_runtime::spawn_blocking(move || {
        if !secrets::valid_account(&account) {
            return Err("invalid secret account".into());
        }
        let trimmed = secret.trim();
        secrets::set(&account, trimmed)?;
        if account == secrets::relay_account("local") && !trimmed.is_empty() {
            secrets::write_host_vault_secrets(&[
                ("RELAY_WEB_TOKEN", trimmed),
                ("RELAY_SECRET", trimmed),
            ])?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn secret_delete(account: String) -> Result<(), String> {
    if !secrets::valid_account(&account) {
        return Err("invalid secret account".into());
    }
    secrets::delete(&account);
    Ok(())
}

/// Native OS folder picker (klanker#175). `blocking_pick_folder` pumps a
/// Win32/Cocoa modal — never on the IPC handler thread, hence spawn_blocking.
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    tauri::async_runtime::spawn_blocking(move || {
        let picked = app.dialog().file().blocking_pick_folder();
        Ok(picked.and_then(|p| {
            p.into_path()
                .ok()
                .map(|path| path.to_string_lossy().into_owned())
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Native OS Save As dialog for chat and diagnostic exports.
/// Uses spawn_blocking so Win32/Cocoa modal dialogs never block the IPC thread.
#[tauri::command]
async fn save_text_file(
    app: tauri::AppHandle,
    filename: String,
    content: String,
    filter_name: Option<String>,
    extension: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file().set_file_name(&filename);
        if let (Some(name), Some(ext)) = (filter_name.as_deref(), extension.as_deref()) {
            let clean_ext = ext.trim().trim_start_matches('.');
            if !name.trim().is_empty() && !clean_ext.is_empty() {
                dialog = dialog.add_filter(name.trim(), &[clean_ext]);
            }
        }
        let picked = dialog.blocking_save_file();
        match picked {
            None => Ok(None),
            Some(file_path) => {
                let path = file_path.into_path().map_err(|e| e.to_string())?;
                std::fs::write(&path, content.as_bytes())
                    .map_err(|e| format!("write failed: {e}"))?;
                Ok(Some(path.to_string_lossy().into_owned()))
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(url.trim()).map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("refused scheme: {}", parsed.scheme()));
    }
    let href = parsed.as_str();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", href])
        .spawn()
        .map_err(|e| format!("open browser failed: {e}"));
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open")
        .arg(href)
        .spawn()
        .map_err(|e| format!("open browser failed: {e}"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open")
        .arg(href)
        .spawn()
        .map_err(|e| format!("open browser failed: {e}"));
    status.map(|_| ())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    startup_trace_mark("process_start", TRACE_PROCESS_START);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // A `klanker://<surface>` activation launches a second process
            // whose only argv is the URL — forward it into the deep-link
            // pipeline (emits `deep-link://new-url` for configured schemes),
            // then raise the main window for plain re-launches too.
            use tauri_plugin_deep_link::DeepLinkExt;
            app.deep_link().handle_cli_arguments(argv.iter());
            tray::show_main(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build());
    // Dev builds only (opt-in via `--features mcp-bridge`): MCP bridge for
    // agent automation of the webview. Never compiled or linked in release.
    #[cfg(all(debug_assertions, feature = "mcp-bridge"))]
    let builder = builder.plugin(tauri_plugin_mcp_bridge::init());
    builder
        .on_page_load(|webview, payload| {
            if webview.label() != "main"
                || payload.event() != tauri::webview::PageLoadEvent::Started
            {
                return;
            }
            if !startup_trace_enabled() {
                return;
            }
            let traced = startup_trace_url(payload.url().clone());
            if traced != *payload.url() {
                if let Err(err) = webview.navigate(traced) {
                    eprintln!("startup-trace webview navigation failed: {err}");
                }
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                use tauri::Manager;
                if let Some(main_win) = app.get_webview_window(tray::MAIN_LABEL) {
                    let _ = main_win.set_decorations(true);
                    let _ = main_win.set_shadow(true);
                }
            }
            #[cfg(target_os = "windows")]
            {
                use tauri::Manager;
                if windows_build_number().is_some_and(windows_needs_shadow_disabled) {
                    if let Some(main_win) = app.get_webview_window(tray::MAIN_LABEL) {
                        let _ = main_win.set_shadow(false);
                    }
                }
            }
            if let Ok(hd) = desktop_host_dir() {
                secrets::migrate_legacy_openrouter_key(&hd);
            }
            // init() runs blocking TCP probes, tasklist/netstat spawns and
            // keyring I/O — keeping it on the setup path stalls first paint
            // by seconds.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || serve::init(&handle));
            // klanker://<surface> deep links: runtime scheme registration +
            // route onto the React workbench's launch-param contract (live
            // URLs via single-instance argv forwarding; cold-start via
            // get_current).
            deep_link::setup(app.handle());
            // Reverse-RPC client (abi/v1 §9): enrolls a paired-device
            // credential Rust-side and serves host.* providers over the
            // authenticated SSE + POST channel. Polls until serve is ready.
            host_rpc::start(app.handle());
            // Splash first: it must paint before quick-ask spawns a second
            // WebView2 (whose Win32 message pump can mount main early).
            if let Err(err) = splash::setup_splash(app.handle()) {
                eprintln!("splash setup failed: {err}");
                tray::show_main(app.handle());
            }
            if let Err(err) = tray::setup_tray(app.handle()) {
                eprintln!("tray setup failed: {err}");
            }
            if let Err(err) = quick_ask::setup_quick_ask(app.handle()) {
                eprintln!("quick-ask setup failed: {err}");
            }
            // Webview resilience supervisor (dumbo watchdog port): injected
            // heartbeat, sleep/resume recovery, single-attempt gate.
            watchdog::start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            serve::serve_status,
            serve::serve_ensure_local,
            serve::serve_restart,
            serve::serve_stop,
            serve::serve_adopt,
            provision::klanker_version,
            provision::klanker_install,
            provision::klanker_upgrade,
            updater::app_version,
            updater::check_for_updates,
            updater::install_update,
            secret_status,
            secret_set,
            secret_delete,
            open_external_url,
            autostart::autostart_is_enabled,
            autostart::autostart_set,
            migrate::legacy_state,
            registry::instances_list,
            registry::instance_save,
            registry::instance_delete,
            discovery::discover_peers,
            os_readiness::desktop_readiness_report,
            ambient::ambient_shortcuts,
            ambient::ambient_capture_context,
            ambient::ambient_inject_text,
            ambient::ambient_stop_speech,
            quick_ask::get_quick_ask_config,
            quick_ask::set_quick_ask_config,
            quick_ask::hide_quick_ask,
            quick_ask::open_main_session,
            overlay::set_overlay_height,
            overlay::begin_overlay_drag,
            overlay::end_overlay_drag,
            splash::close_splash,
            tray::set_tray_icon,
            watchdog::webview_pulse,
            watchdog::watchdog_status,
            watchdog::watchdog_recover,
            pick_folder,
            save_text_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running klanker desktop application");
}

// `cargo test --lib` binaries carry no application manifest: tauri-winres
// links `resource.lib` (version info + comctl32-v6 activation) into `bin`
// targets only (`cargo:rustc-link-arg-bins`). That is load-time fatal when
// any surviving dependency object statically imports a comctl32-v6-only
// symbol — `muda`'s Windows message dialog references `TaskDialogIndirect`,
// and which dependency objects survive linker GC into the test exe depends
// on CGU assignment luck. The unmanifested exe dies at load with
// STATUS_ENTRYPOINT_NOT_FOUND before a single test runs.
//
// `#[link]` on a link-only extern block resolves only when this item is
// compiled — `cfg(test)` scoping embeds the manifest in the lib test binary
// while the shipped bin keeps exactly one copy via tauri-winres. Unit
// tests then run under the same loader context as the shipped exe.
#[cfg(all(test, windows))]
#[link(name = "resource", kind = "static")]
extern "C" {}

#[cfg(test)]
mod platform_config_tests {
    fn first_window(json: &str) -> serde_json::Value {
        serde_json::from_str::<serde_json::Value>(json).unwrap()["app"]["windows"][0].clone()
    }

    #[test]
    fn macos_config_replaces_the_whole_window_with_native_overlay_chrome() {
        let base = first_window(include_str!("../tauri.conf.json"));
        let macos = first_window(include_str!("../tauri.macos.conf.json"));
        assert_eq!(base["decorations"], false);

        let mut expected = base.clone();
        let object = expected.as_object_mut().unwrap();
        object.insert("decorations".into(), true.into());
        object.insert("titleBarStyle".into(), "Overlay".into());
        object.insert("hiddenTitle".into(), true.into());
        assert_eq!(macos, expected);
    }
}

#[cfg(test)]
mod startup_trace_tests {
    use super::{startup_trace_url, windows_needs_shadow_disabled};

    #[test]
    fn startup_trace_query_is_added_without_dropping_existing_query() {
        let url = tauri::Url::parse("http://localhost:1420/?view=chat").unwrap();
        let traced = startup_trace_url(url);
        assert_eq!(
            traced.as_str(),
            "http://localhost:1420/?view=chat&startup_trace=1"
        );
    }

    #[test]
    fn startup_trace_query_is_not_duplicated() {
        let url = tauri::Url::parse("http://localhost:1420/?startup_trace=1").unwrap();
        assert_eq!(startup_trace_url(url.clone()), url);
    }

    #[test]
    fn startup_trace_query_never_rewrites_non_web_schemes() {
        let url = tauri::Url::parse("about:blank").unwrap();
        assert_eq!(startup_trace_url(url.clone()), url);
    }

    #[test]
    fn windows_needs_shadow_disabled_boundary() {
        assert!(windows_needs_shadow_disabled(19045));
        assert!(!windows_needs_shadow_disabled(22000));
        assert!(!windows_needs_shadow_disabled(22631));
        assert!(!windows_needs_shadow_disabled(0));
    }
}
