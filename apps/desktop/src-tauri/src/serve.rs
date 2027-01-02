//! Local `klanker serve` lifecycle — LM-Studio model.
//!
//! The app owns at most one user-visible child: `klanker serve` on
//! 127.0.0.1. An already-running serve (CLI, Docker, whatever) is
//! adopted, never killed implicitly. A serve spawned by us is PID-tracked in
//! `~/.agents/run/serve.json`, stays resident across tray Quit, and is retired
//! only by explicit Stop/Replace paths. Logs land in
//! `~/.agents/logs/serve.log`. The web side drives the lifecycle through
//! two commands: `serve_ensure_local` (spawn if dead, bounded respawn)
//! and `serve_restart` (manual retry that resets the respawn budget).
//!
//! Token bootstrap: every app-spawned serve gets `RELAY_WEB_TOKEN` via
//! env — never argv, never logged — synced between the OS keyring
//! (`relay.local`) and `~/.agents/secrets/host.json` (`RELAY_WEB_TOKEN`).

use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
#[cfg(unix)]
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(not(target_os = "windows"))]
use std::os::unix::process::CommandExt;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(target_os = "windows")]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

pub const DEFAULT_PORT: u16 = 8787;
const MAX_RESPAWNS: u8 = 2;
const RESPAWN_WINDOW_SECS: u64 = 300;

#[derive(Clone, Debug, Serialize)]
pub struct ServeStatus {
    /// ready | warming | starting | stopped | lost | not_found | incompatible
    pub state: String,
    pub pid: Option<u32>,
    pub owned: bool,
    pub port: u16,
    /// Bind host the app spawned (or would spawn) with: 127.0.0.1 or
    /// 0.0.0.0 in hub/LAN mode.
    pub host: String,
    pub klanker_version: Option<String>,
    pub detail: Option<String>,
    /// Provider env is set on this process (URL, API key, or an explicit
    /// LOOP_PROVIDER). The web keeps that host default and does not fall
    /// back to Echo.
    pub provider_env: bool,
    /// The local serve's web bearer — the ONLY credential IPC ever hands
    /// the webview (abi/v1 §3.4: no generic keyring read). The frontend
    /// presents this token on every loopback call by design, so Rust
    /// resolves and returns it here rather than exposing `secret_get`.
    /// `None` when no real token exists (the minted-UUID fallback cannot
    /// authenticate and is never a usable web token).
    pub token: Option<String>,
}

impl ServeStatus {
    fn of(state: &Serve) -> Self {
        Self {
            state: state.state.clone(),
            pid: state.pid,
            owned: state.owned,
            port: state.port,
            host: state.host.clone(),
            klanker_version: state.klanker_version.clone(),
            detail: state.detail.clone(),
            provider_env: provider_env_active(),
            token: None,
        }
    }

    /// Resolve the local serve token fresh — applied only on the IPC
    /// boundary (serve_status/ensure/restart/adopt), never on the
    /// `snapshot()` path background supervisors poll.
    pub(crate) fn with_local_token(mut self) -> Self {
        let (token, vault_tok, keyring_tok) = resolved_token();
        if vault_tok.is_some() || keyring_tok.is_some() {
            self.token = Some(token);
        }
        self
    }
}

pub struct Serve {
    state: String,
    pid: Option<u32>,
    owned: bool,
    port: u16,
    host: String,
    klanker_version: Option<String>,
    detail: Option<String>,
    failed_spawns: u8,
    last_spawn: Option<Instant>,
}

impl Default for Serve {
    fn default() -> Self {
        Self {
            state: "stopped".into(),
            pid: None,
            owned: false,
            port: DEFAULT_PORT,
            host: "127.0.0.1".into(),
            klanker_version: None,
            detail: None,
            failed_spawns: 0,
            last_spawn: None,
        }
    }
}

pub struct ServeState(pub Mutex<Serve>);

impl ServeState {
    /// Non-blocking-ish snapshot for background supervisors (host-rpc) —
    /// the lock is held only to clone the status fields.
    pub(crate) fn snapshot(&self) -> ServeStatus {
        match self.0.lock() {
            Ok(s) => ServeStatus::of(&s),
            Err(_) => ServeStatus::of(&Serve::default()),
        }
    }
}

// --- filesystem ---------------------------------------------------------

fn state_path() -> Result<PathBuf, String> {
    let dir = crate::desktop_host_dir()?.join("run");
    fs::create_dir_all(&dir).map_err(|e| format!("create run dir: {e}"))?;
    Ok(dir.join("serve.json"))
}

fn legacy_pid_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("serve.pid"))
}

pub fn log_path(_app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::desktop_host_dir()?.join("logs");
    fs::create_dir_all(&dir).map_err(|e| format!("create logs dir: {e}"))?;
    Ok(dir.join("serve.log"))
}

// --- health / process ----------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct HealthProbe {
    pub port: Option<u16>,
    pub host_id: Option<String>,
    pub version: Option<String>,
    pub ready: Option<bool>,
    pub status: Option<String>,
}

impl HealthProbe {
    /// Older relays answer `/health` without a readiness field; their 200 is
    /// already the historical ready signal.
    pub(crate) fn is_ready(&self) -> bool {
        !self.is_warming()
    }

    pub(crate) fn is_warming(&self) -> bool {
        self.ready == Some(false)
            || self
                .status
                .as_deref()
                .map(|s| s.eq_ignore_ascii_case("warming"))
                .unwrap_or(false)
    }
}

fn probe(port: u16, request: &str) -> Option<String> {
    // connect_timeout: a refused loopback port fails in milliseconds instead
    // of waiting 1-2s for Windows SYN retries.
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().ok()?;
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(250)).ok()?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(3)));
    s.write_all(request.as_bytes()).ok()?;
    let mut out = Vec::with_capacity(1024);
    let mut buf = [0u8; 512];
    loop {
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                out.extend_from_slice(&buf[..n]);
                if out.len() >= 4096 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    (!out.is_empty()).then(|| String::from_utf8_lossy(&out).into_owned())
}

pub(crate) fn parse_health_response(raw: &str) -> Option<HealthProbe> {
    let status_line = raw.lines().next()?;
    if !(status_line.starts_with("HTTP/") && status_line.contains(" 200")) {
        return None;
    }
    let body = raw
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .or_else(|| raw.split_once("\n\n").map(|(_, b)| b))
        .unwrap_or("")
        .trim();
    let mut parsed = HealthProbe::default();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(obj) = val.as_object() {
            parsed.host_id = obj
                .get("host_id")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            parsed.port = obj
                .get("port")
                .and_then(|v| v.as_u64())
                .and_then(|n| u16::try_from(n).ok());
            parsed.version = obj
                .get("version")
                .or_else(|| obj.get("klanker_version"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            parsed.ready = obj.get("ready").and_then(|v| v.as_bool());
            parsed.status = obj
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
    }
    Some(parsed)
}

pub(crate) fn probe_health(port: u16) -> Option<HealthProbe> {
    let raw = probe(port, "GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n")?;
    parse_health_response(&raw)
}

pub fn health_ok(port: u16) -> bool {
    probe_health(port).is_some()
}

pub(crate) fn host_id_matches(health: &HealthProbe, expected_host_id: &str) -> bool {
    match health.host_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(actual) => actual == expected_host_id,
        None => true,
    }
}

/// Port-scan fallback reclaim is destructive (`kill_tree`), so unlike passive
/// health matching it requires an explicit non-empty matching `host_id`.
pub(crate) fn can_reclaim_by_port(health: &HealthProbe, expected_host_id: Option<&str>) -> bool {
    let Some(expected) = expected_host_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    health
        .host_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|actual| actual == expected)
}

pub(crate) fn http_status_code(raw: &str) -> Option<u16> {
    let line = raw.lines().next()?.trim();
    let mut parts = line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse().ok()
}

fn workspaces_request(token: &str) -> String {
    format!(
        "GET /v1/workspaces HTTP/1.0\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\n\r\n"
    )
}

fn probe_workspaces_status(port: u16, token: &str) -> Option<u16> {
    probe(port, &workspaces_request(token))
        .as_deref()
        .and_then(http_status_code)
}

fn auth_ok(port: u16, token: &str) -> bool {
    if token.trim().is_empty() {
        return false;
    }
    // Probe `/v1/workspaces` (bearer-protected) rather than `/v1/auth/status`,
    // which returns 200 even without a valid bearer token.
    probe_workspaces_status(port, token) == Some(200)
}

/// agents-relay 0.2 is the first line that serves `/v1/workspaces` and
/// `/v1/stream`. PyPI klanker 0.2.1 installs 0.1.0, whose `/health` is 200.
pub(crate) const RELAY_API_FLOOR: (u64, u64, u64) = (0, 2, 0);

pub(crate) fn semver_tuple(version: &str) -> Option<(u64, u64, u64)> {
    let core = version.split(['+', '-']).next()?.trim();
    if core.is_empty() {
        return None;
    }
    let mut parts = core.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next().unwrap_or("0").parse().unwrap_or(0);
    let patch: u64 = parts.next().unwrap_or("0").parse().unwrap_or(0);
    Some((major, minor, patch))
}

/// `Some` when this serve must not be reported online. A `/health` version
/// below 0.2.0, or HTTP 404/405/501 on `/v1/workspaces`, is an old relay.
/// 200 and 401 mean the route exists. No status and a new-enough (or absent)
/// version is left for the caller to treat as still starting.
pub(crate) fn incompatible_relay_detail(
    version: Option<&str>,
    workspaces_status: Option<u16>,
) -> Option<String> {
    let ver = version.map(str::trim).filter(|s| !s.is_empty());
    let old = ver
        .and_then(semver_tuple)
        .is_some_and(|t| t < RELAY_API_FLOOR);
    let missing = matches!(workspaces_status, Some(404 | 405 | 501));
    if !old && !missing {
        return None;
    }
    let ver_txt = ver.unwrap_or("unknown");
    let status_txt = match workspaces_status {
        Some(code) => code.to_string(),
        None => "missing".to_string(),
    };
    Some(format!(
        "incompatible relay {ver_txt}: /v1/workspaces is not a current klanker route (HTTP {status_txt}). This desktop needs agents-relay 0.2 or newer; PyPI klanker 0.2.1 installs agents-relay 0.1.0, which answers /health but not /v1."
    ))
}

fn relay_incompatibility(port: u16, token: &str, version: Option<&str>) -> Option<String> {
    incompatible_relay_detail(version, probe_workspaces_status(port, token))
}

const PROVIDER_ENV_KEYS: &[&str] = &[
    "LLM_BASE_URL",
    "OPENAI_BASE_URL",
    "LLM_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY",
    "MISTRAL_API_KEY",
    "GROQ_API_KEY",
    "XAI_API_KEY",
    "AGENTS_ACP_API_KEY",
    "AGENTS_ACP_CMD",
];

/// True when env already selects a provider. `LOOP_PROVIDER=echo` and the
/// packaged `openai.default` stub do not count — those are the empty-host
/// defaults. A URL or API key does.
pub(crate) fn provider_env_wins(get: impl Fn(&str) -> Option<String>) -> bool {
    if let Some(loop_provider) = get("LOOP_PROVIDER") {
        let v = loop_provider.trim();
        if !v.is_empty()
            && !v.eq_ignore_ascii_case("echo")
            && !v.eq_ignore_ascii_case("openai.default")
        {
            return true;
        }
    }
    PROVIDER_ENV_KEYS.iter().any(|key| {
        get(key)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    })
}

fn provider_env_active() -> bool {
    provider_env_wins(|key| std::env::var(key).ok())
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn parse_netstat_listen_pid(text: &str, port: u16) -> Option<u32> {
    let suffix = format!(":{port}");
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 5
            && cols[0].eq_ignore_ascii_case("TCP")
            && cols[1].ends_with(&suffix)
            && (cols[2] == "0.0.0.0:0" || cols[2] == "[::]:0")
        {
            if let Ok(pid) = cols[4].parse::<u32>() {
                if pid > 0 {
                    return Some(pid);
                }
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn netstat_listen() -> Option<String> {
    let out = Command::new("netstat")
        .args(["-ano", "-p", "tcp"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn pid_on_port(port: u16) -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        netstat_listen().and_then(|text| parse_netstat_listen_pid(&text, port))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let out = Command::new("lsof")
            .args(["-nP", "-ti", &format!("tcp:{port}"), "-sTCP:LISTEN"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.trim().parse::<u32>().ok())
            .next()
    }
}

/// Exact-match PID column in `tasklist /FO CSV` output. Every field is
/// `"..."`-quoted; image names can never contain `"` on Windows, so
/// splitting on `","` is safe — column 2 is the bare PID. A substring
/// match would alias 123 onto 1234/9123. The helper is Windows-only at
/// runtime and is compiled on every host so the column parser stays tested.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn tasklist_csv_has_pid(text: &str, pid: u32) -> bool {
    let quoted = format!("\"{pid}\"");
    text.lines().any(|line| {
        let mut fields = line.split("\",\"");
        fields.next(); // image name
        fields
            .next()
            .map(|pid_field| format!("\"{pid_field}\"") == quoted)
            .unwrap_or(false)
    })
}

/// Local-address column of the netstat LISTENING row for `port` — the
/// bind host of an already-running (adopted) serve: "127.0.0.1",
/// "0.0.0.0", "::", or a specific LAN IP. Same locale-independent
/// LISTENING detection as `parse_netstat_listen_pid` (foreign 0.0.0.0:0).
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn parse_netstat_listen_addr(text: &str, port: u16) -> Option<String> {
    let suffix = format!(":{port}");
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 5
            && cols[0].eq_ignore_ascii_case("TCP")
            && cols[1].ends_with(&suffix)
            && (cols[2] == "0.0.0.0:0" || cols[2] == "[::]:0")
        {
            let host = cols[1][..cols[1].len() - suffix.len()]
                .trim_matches(|c| c == '[' || c == ']');
            if !host.is_empty() {
                return Some(host.to_string());
            }
        }
    }
    None
}

/// `lsof -Fn` name-field parse for the LISTEN row of `port` — the
/// non-Windows `port_bind_addr` leg: `n127.0.0.1:8787`, `n*:8787`
/// (wildcard → "0.0.0.0"), `n[::1]:8787`. Same answer shape as
/// `parse_netstat_listen_addr` so `ServeStatus.host` is real on every OS.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(crate) fn parse_lsof_listen_addr(text: &str, port: u16) -> Option<String> {
    let want = port.to_string();
    for line in text.lines() {
        let Some(name) = line.strip_prefix('n') else {
            continue;
        };
        let Some((host, p)) = name.rsplit_once(':') else {
            continue;
        };
        if p != want {
            continue;
        }
        let host = host.trim_matches(|c| c == '[' || c == ']');
        let host = if host == "*" { "0.0.0.0" } else { host };
        if !host.is_empty() {
            return Some(host.to_string());
        }
    }
    None
}

fn port_bind_addr(port: u16) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        netstat_listen().and_then(|text| parse_netstat_listen_addr(&text, port))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new("lsof")
            .args(["-nP", "-sTCP:LISTEN", "-Fn"])
            .arg(format!("-iTCP:{port}"))
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()
            .and_then(|out| parse_lsof_listen_addr(&String::from_utf8_lossy(&out.stdout), port))
    }
}

fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| tasklist_csv_has_pid(&String::from_utf8_lossy(&o.stdout), pid))
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

/// PID reuse is real — a live PID from our pid file is only "ours" when
/// the process image looks like a klanker/python interpreter.
fn pid_is_ours(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| {
                let out = String::from_utf8_lossy(&o.stdout).to_lowercase();
                out.contains("python") || out.contains("klanker") || out.contains("uv")
            })
            .unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        fs::read_to_string(format!("/proc/{pid}/cmdline"))
            .map(|c| {
                let low = c.to_lowercase();
                low.contains("klanker") || low.contains("python") || low.contains("uv")
            })
            .unwrap_or_else(|_| pid_alive(pid))
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
    {
        Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                let low = String::from_utf8_lossy(&o.stdout).to_lowercase();
                low.contains("klanker") || low.contains("python") || low.contains("uv")
            })
            .unwrap_or_else(|| pid_alive(pid))
    }
}

fn parse_serve_json(raw: &str) -> Option<(u32, u16)> {
    let val: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let obj = val.as_object()?;
    let pid = obj
        .get("pid")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())?;
    if pid == 0 {
        return None;
    }
    let port = obj
        .get("port")
        .and_then(|v| v.as_u64())
        .and_then(|n| u16::try_from(n).ok())
        .unwrap_or(DEFAULT_PORT);
    Some((pid, port))
}

fn parse_legacy_pid(raw: &str) -> Option<(u32, u16)> {
    let trimmed = raw.trim();
    if let Ok(pid) = trimmed.parse::<u32>() {
        return (pid > 0).then_some((pid, DEFAULT_PORT));
    }
    let mut pid = None;
    let mut port = None;
    for line in raw.lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        match k.trim() {
            "pid" => pid = v.trim().parse::<u32>().ok(),
            "port" => port = v.trim().parse::<u16>().ok(),
            _ => {}
        }
    }
    pid.filter(|&p| p > 0)
        .map(|p| (p, port.unwrap_or(DEFAULT_PORT)))
}

pub(crate) fn read_serve_state_at(
    state_file: &Path,
    legacy_pid: Option<&Path>,
) -> Option<(u32, u16)> {
    if state_file.exists() {
        return fs::read_to_string(state_file)
            .ok()
            .and_then(|raw| parse_serve_json(&raw));
    }
    legacy_pid
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| parse_legacy_pid(&raw))
}

pub(crate) fn write_serve_state_with_host_at(
    state_file: &Path,
    pid: u32,
    port: u16,
    host_id: Option<&str>,
) -> Result<(), String> {
    let parent = state_file
        .parent()
        .ok_or_else(|| "invalid serve state path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("create run dir: {e}"))?;
    let mut obj = serde_json::Map::new();
    obj.insert("pid".into(), serde_json::json!(pid));
    obj.insert("port".into(), serde_json::json!(port));
    obj.insert("desktop_owned".into(), serde_json::json!(true));
    obj.insert(
        "url".into(),
        serde_json::json!(format!("http://127.0.0.1:{port}")),
    );
    if let Some(hid) = host_id.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("host_id".into(), serde_json::json!(hid));
    }
    let mut payload = serde_json::to_string_pretty(&serde_json::Value::Object(obj))
        .map_err(|e| e.to_string())?;
    payload.push('\n');

    let name = state_file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("serve.json");
    let tmp = parent.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    if let Err(err) = fs::write(&tmp, payload.as_bytes()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write serve state temp: {err}"));
    }
    if let Err(err) = fs::rename(&tmp, state_file) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename serve state: {err}"));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn write_serve_state_at(state_file: &Path, pid: u32, port: u16) -> Result<(), String> {
    write_serve_state_with_host_at(state_file, pid, port, None)
}

pub(crate) fn remove_serve_state_at(
    state_file: &Path,
    legacy_pid: Option<&Path>,
    expected_pid: Option<u32>,
) {
    if state_file.exists() {
        let should_remove = match expected_pid {
            Some(pid) => fs::read_to_string(state_file)
                .ok()
                .and_then(|raw| parse_serve_json(&raw))
                .map(|(p, _)| p == pid)
                .unwrap_or(false),
            None => true,
        };
        if should_remove {
            let _ = fs::remove_file(state_file);
        }
    }
    if let Some(lp) = legacy_pid {
        if lp.exists() {
            let should_remove = match expected_pid {
                Some(pid) => fs::read_to_string(lp)
                    .ok()
                    .and_then(|raw| parse_legacy_pid(&raw))
                    .map(|(p, _)| p == pid)
                    .unwrap_or(false),
                None => true,
            };
            if should_remove {
                let _ = fs::remove_file(lp);
            }
        }
    }
}

fn read_pid_file(app: &AppHandle) -> Option<(u32, u16)> {
    let state = state_path().ok()?;
    let legacy = legacy_pid_path(app);
    read_serve_state_at(&state, legacy.as_deref())
}

/// True only when the state file was written for a desktop-spawned serve.
/// CLI serves share the same `run/serve.json` path; a bare pid in that file
/// is not proof that this app owns the process.
pub(crate) fn serve_state_desktop_owned_at(state_file: &Path) -> bool {
    fs::read_to_string(state_file)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|val| val.get("desktop_owned").and_then(|v| v.as_bool()))
        .unwrap_or(false)
}

fn read_desktop_owned_pid_file(app: &AppHandle) -> Option<(u32, u16)> {
    let state = state_path().ok()?;
    let legacy = legacy_pid_path(app);
    if state.exists() {
        if !serve_state_desktop_owned_at(&state) {
            return None;
        }
        return read_serve_state_at(&state, legacy.as_deref());
    }
    // The pre-serve.json desktop pid file lived inside app-data, unlike the
    // shared host-state file a CLI serve can write. Its existence already
    // proves desktop ownership for warm-upgrade adoption.
    let legacy_path = legacy?;
    parse_legacy_pid(&fs::read_to_string(legacy_path).ok()?)
}

fn write_pid_file(_app: &AppHandle, pid: u32, port: u16, host_id: Option<&str>) {
    if let Ok(path) = state_path() {
        let _ = write_serve_state_with_host_at(&path, pid, port, host_id);
    }
}

fn remove_pid_file(app: &AppHandle, expected_pid: Option<u32>) {
    if let Ok(path) = state_path() {
        let legacy = legacy_pid_path(app);
        remove_serve_state_at(&path, legacy.as_deref(), expected_pid);
    }
}

// --- interpreter ---------------------------------------------------------

/// Probe whether an argv prefix launches klanker at all. `--version`
/// yields the version string when supported; `--help` only proves the
/// interpreter exists (klanker has no --version flag today).
fn try_probe(argv: &[&str]) -> Option<Option<String>> {
    for flag in ["--help"] {
        let mut cmd = Command::new(argv[0]);
        cmd.args(&argv[1..]).arg(flag);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let Ok(out) = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).output() else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Some(if flag == "--version" && !text.is_empty() {
            Some(text)
        } else {
            None
        });
    }
    None
}

/// Interpreter argv prefixes, then the `klanker` entry point. `uv tool run`
/// is last: on a python3-only host it would otherwise install PyPI klanker
/// 0.2.1 (agents-relay 0.1.0, no `/v1`). `python3 -m klanker` is the import
/// check — a bare `python3 --help` succeeds even when the module is missing.
/// Unix only; Windows uses `py` / `python`.
pub(crate) fn module_probe_prefixes() -> Vec<Vec<&'static str>> {
    let mut prefixes = vec![
        vec!["py", "-m", "klanker"],
        vec!["python", "-m", "klanker"],
    ];
    #[cfg(unix)]
    prefixes.push(vec!["python3", "-m", "klanker"]);
    prefixes.push(vec!["klanker"]);
    prefixes
}

/// Bundled python-build-standalone exe candidates under one runtime root
/// (`<root>/python/…` — the archive's `python/` dir extracted verbatim).
pub(crate) fn bundled_python_exes(root: &Path) -> Vec<PathBuf> {
    if cfg!(windows) {
        vec![root.join("python").join("python.exe")]
    } else {
        vec![
            root.join("python").join("bin").join("python3"),
            root.join("python").join("bin").join("python"),
        ]
    }
}

/// Runtime roots searched for the bundled runtime, in priority order:
/// `<resource_dir>/resources/runtime` then `<resource_dir>/runtime`, plus
/// the same pair next to the executable for portable/NSIS layouts where
/// the resource dir resolution differs.
pub(crate) fn runtime_roots(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for base in [resource_dir, exe_dir].into_iter().flatten() {
        out.push(base.join("resources").join("runtime"));
        out.push(base.join("runtime"));
    }
    out
}

/// Repo-local virtualenv python candidates for dev builds (`tauri dev`).
/// Works identically on macOS, Linux (`.venv/bin/python3`) and Windows
/// (`.venv/Scripts/python.exe`).
#[cfg(debug_assertions)]
pub(crate) fn dev_venv_pythons() -> Vec<PathBuf> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    // apps/desktop/src-tauri -> repo root (3 levels up)
    let Some(repo_root) = manifest.parent().and_then(|p| p.parent()).and_then(|p| p.parent())
    else {
        return Vec::new();
    };
    if cfg!(windows) {
        vec![repo_root.join(".venv").join("Scripts").join("python.exe")]
    } else {
        vec![
            repo_root.join(".venv").join("bin").join("python3"),
            repo_root.join(".venv").join("bin").join("python"),
        ]
    }
}

/// Tiered python launch candidates ahead of the system fallbacks.
/// Tier 1: `KLANKER_PYTHON` explicit dev override (not bundled — a dev
/// interpreter keeps its own site semantics). Tier 2: the bundled
/// runtime's python (first existing exe wins, flagged `bundled` so the
/// spawn pins `PYTHONNOUSERSITE=1`). Each entry is (argv prefix, bundled).
pub(crate) fn python_resolution(
    env_override: Option<&str>,
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Vec<(Vec<String>, bool)> {
    let mut out: Vec<(Vec<String>, bool)> = Vec::new();
    if let Some(p) = env_override.map(str::trim).filter(|p| !p.is_empty()) {
        out.push((vec![p.to_string(), "-m".into(), "klanker".into()], false));
    }
    for root in runtime_roots(resource_dir, exe_dir) {
        for exe in bundled_python_exes(&root) {
            if exe.is_file() {
                out.push((
                    vec![
                        exe.to_string_lossy().into_owned(),
                        "-m".into(),
                        "klanker".into(),
                    ],
                    true,
                ));
            }
        }
    }
    out
}

/// Python env pairs for a serve spawn. `PYTHONUTF8` is unconditional;
/// bundled launches additionally pin `PYTHONNOUSERSITE` so host user-site
/// packages never contaminate the bundled runtime.
pub(crate) fn python_env_pairs(bundled: bool) -> Vec<(&'static str, &'static str)> {
    let mut pairs = vec![("PYTHONUTF8", "1")];
    if bundled {
        pairs.push(("PYTHONNOUSERSITE", "1"));
    }
    pairs
}

/// Resolve how to run `klanker`. Probe order: `KLANKER_PYTHON` override,
/// the bundled runtime python, then `py -m klanker`, `python -m klanker`,
/// `python3 -m klanker` (Unix), `klanker` on PATH, and finally
/// `uv tool run klanker`.
/// Interpreter forms come first: the `klanker.exe` entry-point shim is a
/// console launcher that dies silently (exit 0, no output) when spawned
/// from a console-less GUI parent under CREATE_NO_WINDOW.
/// Returns (argv_prefix, version, bundled).
fn find_klanker(app: &AppHandle) -> Option<(Vec<String>, Option<String>, bool)> {
    let resource_dir = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let env_override = std::env::var("KLANKER_PYTHON").ok();
    for (prefix, bundled) in python_resolution(
        env_override.as_deref(),
        resource_dir.as_deref(),
        exe_dir.as_deref(),
    ) {
        let refs: Vec<&str> = prefix.iter().map(|s| s.as_str()).collect();
        if let Some(v) = try_probe(&refs) {
            return Some((prefix, v, bundled));
        }
    }
    #[cfg(debug_assertions)]
    for exe in dev_venv_pythons() {
        if exe.is_file() {
            let exe_s = exe.to_string_lossy().into_owned();
            if let Some(v) = try_probe(&[exe_s.as_str(), "-m", "klanker"]) {
                return Some((vec![exe_s, "-m".into(), "klanker".into()], v, false));
            }
        }
    }
    for prefix in module_probe_prefixes() {
        if let Some(v) = try_probe(&prefix) {
            return Some((prefix.iter().map(|s| (*s).to_string()).collect(), v, false));
        }
    }
    if let Some(uv) = crate::provision::uv_bin(app) {
        if let Some(v) = try_probe(&[&uv.to_string_lossy(), "tool", "run", "klanker"]) {
            return Some((
                vec![
                    uv.to_string_lossy().into_owned(),
                    "tool".into(),
                    "run".into(),
                    "klanker".into(),
                ],
                v,
                false,
            ));
        }
    }
    None
}

#[cfg(unix)]
const LOGIN_SHELL_PATH_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(unix)]
const LOGIN_PATH_BEGIN: &str = "__KLANKER_PATH_BEGIN__";
#[cfg(unix)]
const LOGIN_PATH_END: &str = "__KLANKER_PATH_END__";

#[cfg(unix)]
fn parse_login_shell_path_output(output: &str) -> Option<String> {
    let start = output.rfind(LOGIN_PATH_BEGIN)? + LOGIN_PATH_BEGIN.len();
    let rest = output.get(start..)?;
    let end = rest.find(LOGIN_PATH_END)?;
    let path = rest[..end].trim_matches(|c| c == '\r' || c == '\n');
    if path.is_empty() || path.contains(['\r', '\n']) {
        None
    } else {
        Some(path.to_string())
    }
}

#[cfg(unix)]
fn login_shell_candidate() -> Option<PathBuf> {
    if let Some(shell) = std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
    {
        return Some(shell);
    }
    for fallback in [PathBuf::from("/bin/zsh"), PathBuf::from("/bin/sh")] {
        if fallback.is_file() {
            return Some(fallback);
        }
    }
    None
}

#[cfg(unix)]
fn login_shell_path() -> Option<String> {
    let shell = login_shell_candidate()?;
    let mut command = Command::new(shell);
    command
        .arg("-lic")
        .arg(r#"printf '\n__KLANKER_PATH_BEGIN__\n%s\n__KLANKER_PATH_END__\n' "$PATH""#)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        let _ = tx.send(bytes);
    });

    let deadline = Instant::now() + LOGIN_SHELL_PATH_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Err(_) => break None,
        }
    }?;
    if !status.success() {
        return None;
    }
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(20));
    let bytes = rx.recv_timeout(remaining).ok()?;
    parse_login_shell_path_output(&String::from_utf8_lossy(&bytes))
}

#[cfg(unix)]
fn merge_posix_path(base: &str, additions: &[&str]) -> String {
    let mut entries: Vec<&str> = Vec::new();
    for entry in base
        .split(':')
        .chain(additions.iter().flat_map(|addition| addition.split(':')))
    {
        if !entry.is_empty() && !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    entries.join(":")
}

#[cfg(unix)]
fn posix_path_augmentation_dirs() -> Vec<String> {
    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join(".local").join("bin"));
    }
    candidates
        .into_iter()
        .filter(|path| path.is_dir())
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

#[cfg(unix)]
fn posix_spawn_path() -> Option<String> {
    static PATH: OnceLock<Option<String>> = OnceLock::new();
    PATH.get_or_init(|| {
        let login = login_shell_path();
        let inherited = std::env::var("PATH").unwrap_or_default();
        let base = login.clone().unwrap_or_else(|| inherited.clone());
        let mut additions = Vec::new();
        if login.is_some() {
            additions.push(inherited);
        }
        additions.extend(posix_path_augmentation_dirs());
        let addition_refs: Vec<&str> = additions.iter().map(String::as_str).collect();
        let merged = merge_posix_path(&base, &addition_refs);
        (!merged.is_empty()).then_some(merged)
    })
    .clone()
}

fn spawn_klanker(
    argv: &[String],
    port: u16,
    token: &str,
    log: &Path,
    host_dir: &Path,
    relay_host: &str,
    bundled: bool,
) -> Result<u32, String> {
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
        .map_err(|e| format!("open serve.log: {e}"))?;
    let err = file.try_clone().map_err(|e| e.to_string())?;

    {
        let mut f = OpenOptions::new()
            .append(true)
            .open(log)
            .map_err(|e| e.to_string())?;
        let _ = writeln!(f, "[shell] spawn: {}", argv.join(" "));
    }
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .arg("serve")
        .env("RELAY_HOST", relay_host)
        .env("RELAY_PORT", port.to_string())
        // Bearer/API gate (checked by every /v1/* route) plus the cookie
        // login token for the web surface — same minted secret.
        .env("RELAY_SECRET", token)
        .env("RELAY_WEB_TOKEN", token)
        .env("AGENTS_NO_UPDATE_CHECK", "1")
        // Data lives under the host root (~/.agents by default, or AGENTS_HOST_DIR).
        .env("AGENTS_HOST_DIR", host_dir)
        // The bundled webview fetches cross-origin; relay CORS is opt-in
        // via RELAY_CORS_ORIGINS. tauri.localhost covers the packaged app,
        // localhost:1420 covers `tauri dev`.
        .env(
            "RELAY_CORS_ORIGINS",
            "http://tauri.localhost,https://tauri.localhost,tauri://localhost,http://localhost:1420",
        )
        .stdin(Stdio::null())
        .stdout(Stdio::from(file))
        .stderr(Stdio::from(err));
    #[cfg(unix)]
    if let Some(path) = posix_spawn_path() {
        cmd.env("PATH", path);
    }
    // PYTHONUTF8 always; PYTHONNOUSERSITE only for the bundled runtime so
    // host user-site packages never leak into it.
    for (k, v) in python_env_pairs(bundled) {
        cmd.env(k, v);
    }
    cmd.env("KLANKER_DESKTOP_OWNED", "1");
    // `klanker serve` needs an entry workspace and refuses to guess once the
    // host holds several. Always pin it: an ambient AGENTS_WORKSPACE leaked
    // from a terminal session would silently pick a different entry ws than
    // a desktop-spawned serve on the same host.
    match entry_workspace(host_dir) {
        Some(ws) => {
            cmd.env("AGENTS_WORKSPACE", ws);
        }
        None => {
            cmd.env_remove("AGENTS_WORKSPACE");
        }
    }
    // No DETACHED_PROCESS: the python entry-point shim dies instantly
    // without a console. CREATE_NO_WINDOW hides it for our GUI parent.
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    #[cfg(not(target_os = "windows"))]
    cmd.process_group(0);

    // Diagnose spawn failures in the same log the child would write to —
    // a silent death otherwise leaves only "respawned" markers behind.
    let log_err = |msg: &str| {
        if let Ok(mut f) = OpenOptions::new().append(true).open(log) {
            let _ = writeln!(f, "[shell] spawn failed: {msg}");
        }
    };
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("spawn klanker serve: {e}");
            log_err(&msg);
            return Err(msg);
        }
    };
    let pid = child.id();
    let mut child = child;
    // Poll every 100ms for up to 2s: surface early exits fast, and return the
    // instant /health answers instead of sleeping a fixed 3s.
    for tick in 0..20 {
        match child.try_wait() {
            Ok(Some(status)) => {
                let msg = format!("klanker serve exited early ({status})");
                log_err(&msg);
                return Err(msg);
            }
            Ok(None) => {}
            Err(e) => {
                let msg = format!("wait klanker serve: {e}");
                log_err(&msg);
                return Err(msg);
            }
        }
        if tick >= 2 && health_ok(port) {
            return Ok(pid);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(pid)
}

// --- lifecycle -----------------------------------------------------------

fn emit_serve_state(app: &AppHandle, st: &ServeStatus) {
    crate::tray::update_tray_tooltip(app, st);
    let _ = app.emit("klanker:serve-state", st);
}

/// At most one readiness watcher runs at a time.
static READY_WATCHER: AtomicBool = AtomicBool::new(false);

/// Poll /health every 250ms for up to 30s after a spawn reported "starting".
/// `/health` can answer while the relay is still warming; only `ready: true`
/// (or a legacy body without `ready`) flips the state to "ready". If the
/// child dies first, emit "lost".
fn spawn_ready_watcher(app: &AppHandle, pid: u32, port: u16, token: String) {
    if READY_WATCHER.swap(true, Ordering::SeqCst) {
        return; // a watcher is already running
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        struct ResetGuard;
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                READY_WATCHER.store(false, Ordering::SeqCst);
            }
        }
        let _guard = ResetGuard;
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut last_emitted: Option<String> = None;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(250));
            if !pid_alive(pid) {
                let serve_state = handle.state::<ServeState>();
                let st = {
                    if let Ok(mut s) = serve_state.0.lock() {
                        if (s.state == "starting" || s.state == "warming") && s.pid == Some(pid) {
                            s.state = "lost".into();
                            s.detail = Some("spawned klanker serve exited before /health answered".into());
                            Some(ServeStatus::of(&s))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                };
                if let Some(st) = st {
                    emit_serve_state(&handle, &st);
                }
                return;
            }
            let Some(health) = probe_health(port) else {
                continue;
            };
            let compat = relay_incompatibility(port, &token, health.version.as_deref());
            let serve_state = handle.state::<ServeState>();
            let mut terminal = false;
            let st = {
                if let Ok(mut s) = serve_state.0.lock() {
                    if (s.state == "starting" || s.state == "warming") && s.pid == Some(pid) {
                        if let Some(detail) = compat {
                            s.state = "incompatible".into();
                            s.detail = Some(detail);
                            terminal = true;
                        } else if health.is_ready() {
                            s.state = "ready".into();
                            s.detail = None;
                            terminal = true;
                            crate::startup_trace_mark("serve_health_ready", crate::TRACE_SERVE_READY);
                        } else {
                            s.state = "warming".into();
                            s.detail = Some("serve warming".into());
                            crate::startup_trace_mark("serve_health_warming", crate::TRACE_SERVE_WARMING);
                        }
                        Some(ServeStatus::of(&s))
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(st) = st {
                if last_emitted.as_deref() != Some(st.state.as_str()) || terminal {
                    emit_serve_state(&handle, &st);
                    last_emitted = Some(st.state.clone());
                }
            }
            if terminal {
                return;
            }
        }
    });
}

fn sync_vault_to_keyring() {
    let vault_tok = crate::secrets::read_host_vault_secret("RELAY_WEB_TOKEN")
        .or_else(|| crate::secrets::read_host_vault_secret("RELAY_SECRET"));
    if let Some(tok) = vault_tok {
        let account = crate::secrets::relay_account("local");
        if crate::secrets::get(&account).as_deref() != Some(tok.as_str()) {
            let _ = crate::secrets::set(&account, &tok);
        }
    }
}

pub(crate) fn resolved_token() -> (String, Option<String>, Option<String>) {
    let vault_tok = crate::secrets::read_host_vault_secret("RELAY_WEB_TOKEN")
        .or_else(|| crate::secrets::read_host_vault_secret("RELAY_SECRET"));
    let keyring_tok = crate::secrets::get(&crate::secrets::relay_account("local"));
    let legacy_pin = dirs::home_dir().map(|h| h.join(".klanker").join("relay-secret"));
    let token = resolve_serve_token(
        vault_tok.clone(),
        keyring_tok.clone(),
        legacy_pin.as_deref(),
    );
    (token, vault_tok, keyring_tok)
}

/// Write the resolved token back to keyring + host vault. Write failures
/// propagate — a silently skipped persist leaves keyring and vault
/// diverged and the next spawn 401s forever.
fn persist_token(token: &str, vault_tok: Option<&str>, keyring_tok: Option<&str>) -> Result<(), String> {
    if keyring_tok != Some(token) {
        crate::secrets::set(&crate::secrets::relay_account("local"), token)?;
    }
    if vault_tok != Some(token)
        || crate::secrets::read_host_vault_secret("RELAY_SECRET").as_deref() != Some(token)
    {
        crate::secrets::write_host_vault_secrets(&[
            ("RELAY_WEB_TOKEN", token),
            ("RELAY_SECRET", token),
        ])?;
    }
    Ok(())
}

/// Blocking half of adopt — pid-file read, `pid_is_ours` (tasklist/proc
/// spawn) and the keyring sync all take real time, so they run BEFORE the
/// ServeState mutex is taken. Returns the recorded PID when our spawned
/// child is still alive, else None (external serve we must not kill).
fn adopt_probe(app: &AppHandle) -> Option<u32> {
    let mut ours = None;
    if let Some((pid, _)) = read_desktop_owned_pid_file(app) {
        if pid_is_ours(pid) {
            ours = Some(pid);
        } else {
            remove_pid_file(app, Some(pid));
        }
    }
    sync_vault_to_keyring();
    ours
}

/// Locked half of adopt — a short commit under the ServeState mutex.
fn adopt_commit(s: &mut Serve, live_port: u16, owned_pid: Option<u32>) {
    s.state = "ready".into();
    s.pid = owned_pid;
    s.port = live_port;
    s.owned = owned_pid.is_some();
    s.failed_spawns = 0;
    s.detail = if owned_pid.is_some() {
        None
    } else {
        Some("external serve (not app-managed)".into())
    };
}

/// Port the child can actually bind. `bind` is the RELAY_HOST the child
/// will get: a wildcard (0.0.0.0) test fails against services bound to a
/// specific LAN IP that a loopback test would miss.
fn pick_port_excluding(avoid: &[u16], bind: &str) -> u16 {
    if !avoid.contains(&DEFAULT_PORT) && TcpListener::bind((bind, DEFAULT_PORT)).is_ok() {
        return DEFAULT_PORT;
    }
    for _ in 0..8 {
        if let Ok(listener) = TcpListener::bind((bind, 0)) {
            if let Ok(addr) = listener.local_addr() {
                let p = addr.port();
                if !avoid.contains(&p) {
                    return p;
                }
            }
        }
    }
    DEFAULT_PORT
}

fn candidate_ports(s: &Serve, app: &AppHandle) -> Vec<u16> {
    let mut out = Vec::new();
    if let Some((_, file_port)) = read_pid_file(app) {
        if !out.contains(&file_port) {
            out.push(file_port);
        }
    }
    if s.port > 0 && !out.contains(&s.port) {
        out.push(s.port);
    }
    if !out.contains(&DEFAULT_PORT) {
        out.push(DEFAULT_PORT);
    }
    out
}

fn valid_ws_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':'])
        && !name.contains("..")
}

/// Entry workspace for `klanker serve`:
/// 1. `<host>/agents.json -> default_workspace` (if present under `<host>/workspaces/`),
/// 2. `"default"`,
/// 3. first workspace directory under `<host>/workspaces/`.
/// None when the host has no workspaces yet — serve still boots.
pub(crate) fn entry_workspace(host_dir: &Path) -> Option<String> {
    let ws_root = host_dir.join("workspaces");
    if let Ok(raw) = fs::read_to_string(host_dir.join("agents.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(configured) = val.get("default_workspace").and_then(|v| v.as_str()) {
                let configured = configured.trim();
                if valid_ws_name(configured) && ws_root.join(configured).is_dir() {
                    return Some(configured.to_string());
                }
            }
        }
    }
    if ws_root.join("default").is_dir() {
        return Some("default".into());
    }
    let mut dirs_found: Vec<String> = fs::read_dir(&ws_root)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            (e.path().is_dir() && valid_ws_name(&name)).then_some(name)
        })
        .collect();
    dirs_found.sort();
    dirs_found.into_iter().next()
}

fn read_legacy_pin(pin_path: Option<&Path>) -> Option<String> {
    let path = pin_path?;
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Resolve the shared host bearer token without writing `~/.klanker/relay-secret`:
/// `<home>/.agents/secrets/host.json` (`RELAY_WEB_TOKEN`) <-> OS Keyring (`relay.local`),
/// 1-release read-only fallback to `~/.klanker/relay-secret`, else mint a fresh UUID.
pub(crate) fn resolve_serve_token(
    vault_token: Option<String>,
    keyring_token: Option<String>,
    legacy_pin: Option<&Path>,
) -> String {
    vault_token
        .or(keyring_token)
        .or_else(|| read_legacy_pin(legacy_pin))
        .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string())
}

/// Auth-mismatched foreign serves are user-choice territory: Adopt or an
/// explicit Replace. Owned desktop children may still self-heal.
pub(crate) fn auth_mismatch_needs_user_choice(force_own: bool, desktop_owned_pid: Option<u32>) -> bool {
    !force_own && desktop_owned_pid.is_none()
}

fn do_ensure(app: &AppHandle, hub_mode: bool, force_own: bool) -> Result<ServeStatus, String> {
    let host_dir = crate::desktop_host_dir()?;
    fs::create_dir_all(&host_dir).map_err(|e| format!("create host dir: {e}"))?;
    let expected_host_id = crate::require_host_id_at(&host_dir)?;
    let relay_host = if hub_mode { "0.0.0.0" } else { "127.0.0.1" };
    let serve_state = app.state::<ServeState>();

    // Every ServeState critical section below is a snapshot or a short
    // commit — TCP probes, process spawns, kill waits and sleep polling
    // all run unlocked inside the spawn_blocking worker.
    let candidates = {
        let s = serve_lock(&serve_state)?;
        candidate_ports(&s, app)
    };
    let mut foreign_ports: Vec<u16> = Vec::new();

    for port in candidates {
        let Some(health) = probe_health(port) else {
            continue;
        };
        if !host_id_matches(&health, &expected_host_id) {
            foreign_ports.push(port);
            continue;
        }
        let (token, vault_tok, keyring_tok) = resolved_token();
        if health.is_warming() && !force_own {
            let bind = port_bind_addr(port);
            let owned_pid = read_desktop_owned_pid_file(app)
                .filter(|(pid, fport)| *fport == port && pid_alive(*pid) && pid_is_ours(*pid))
                .map(|(pid, _)| pid);
            let st = {
                let mut s = serve_lock(&serve_state)?;
                s.state = "warming".into();
                s.port = port;
                s.pid = owned_pid;
                s.owned = owned_pid.is_some();
                s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
                s.detail = Some("serve warming".into());
                ServeStatus::of(&s)
            };
            crate::startup_trace_mark("serve_health_warming", crate::TRACE_SERVE_WARMING);
            emit_serve_state(app, &st);
            return Ok(st);
        }
        if let Some(detail) = relay_incompatibility(port, &token, health.version.as_deref()) {
            let owned_pid = read_desktop_owned_pid_file(app)
                .filter(|(pid, fport)| *fport == port && pid_alive(*pid) && pid_is_ours(*pid))
                .map(|(pid, _)| pid);
            let st = {
                let mut s = serve_lock(&serve_state)?;
                s.state = "incompatible".into();
                s.port = port;
                s.pid = owned_pid;
                s.owned = owned_pid.is_some();
                s.detail = Some(detail);
                ServeStatus::of(&s)
            };
            emit_serve_state(app, &st);
            return Ok(st);
        }
        if !force_own && auth_ok(port, &token) {
            persist_token(&token, vault_tok.as_deref(), keyring_tok.as_deref())?;
            let bind = port_bind_addr(port);
            let owned_pid = adopt_probe(app);
            let st = {
                let mut s = serve_lock(&serve_state)?;
                adopt_commit(&mut s, port, owned_pid);
                s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
                ServeStatus::of(&s)
            };
            emit_serve_state(app, &st);
            return Ok(st);
        }

        // A token-mismatched foreign serve is never killed implicitly: the
        // user must either Adopt it with its token or explicitly Replace it.
        // Owned desktop children remain self-healing and may be restarted.
        let desktop_owned_pid = read_desktop_owned_pid_file(app)
            .filter(|(pid, fport)| *fport == port && pid_alive(*pid) && pid_is_ours(*pid))
            .map(|(pid, _)| pid);
        if auth_mismatch_needs_user_choice(force_own, desktop_owned_pid) {
            let st = {
                let mut s = serve_lock(&serve_state)?;
                s.state = "lost".into();
                s.owned = false;
                s.pid = None;
                s.port = port;
                s.detail = Some("auth token mismatch — adopt the running serve or replace it".into());
                ServeStatus::of(&s)
            };
            emit_serve_state(app, &st);
            return Ok(st);
        }

        // Strict 1-serve-per-device: same-host serve on `port` (force_own restart
        // or owned-child repair). Reclaim cleanly instead of spawning a 2nd instance.
        let target_pid = desktop_owned_pid.or_else(|| {
            read_pid_file(app)
                .filter(|(pid, fport)| *fport == port && pid_alive(*pid))
                .map(|(pid, _)| pid)
                .or_else(|| {
                    can_reclaim_by_port(&health, Some(expected_host_id.as_str()))
                        .then(|| pid_on_port(port))
                        .flatten()
                })
        });
        if let Some(pid) = target_pid {
            if pid_is_ours(pid) {
                kill_tree(pid);
                for _ in 0..40 {
                    if !pid_alive(pid) && !health_ok(port) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                remove_pid_file(app, Some(pid));
                let mut s = serve_lock(&serve_state)?;
                s.pid = None;
                s.owned = false;
            } else {
                foreign_ports.push(port);
            }
        } else {
            // Live same-host serve without discoverable PID — refuse duplicate spawn.
            let st = {
                let mut s = serve_lock(&serve_state)?;
                s.state = "lost".into();
                s.owned = false;
                s.port = port;
                s.detail = Some("cannot reclaim same-host serve without PID".into());
                ServeStatus::of(&s)
            };
            emit_serve_state(app, &st);
            return Ok(st);
        }
    }

    // A booting child needs grace — python imports take seconds. Only
    // reap it once the boot window passed without health, or it died.
    {
        let (state_name, pid, last_spawn) = {
            let s = serve_lock(&serve_state)?;
            (s.state.clone(), s.pid, s.last_spawn)
        };
        if state_name == "starting" || state_name == "warming" {
            let booted_long = last_spawn
                .map(|t| t.elapsed() > Duration::from_secs(60))
                .unwrap_or(false);
            if let Some(pid) = pid {
                if pid_alive(pid) && !booted_long {
                    let st = {
                        let s = serve_lock(&serve_state)?;
                        ServeStatus::of(&s)
                    };
                    crate::tray::update_tray_tooltip(app, &st);
                    return Ok(st);
                }
            }
        }
    }

    // Dead. An owned zombie gets reaped before respawn.
    let reap_pid = {
        let s = serve_lock(&serve_state)?;
        if s.owned {
            s.pid
        } else {
            None
        }
    };
    if let Some(pid) = reap_pid {
        if pid_alive(pid) {
            kill_tree(pid);
        }
    }

    {
        let mut s = serve_lock(&serve_state)?;
        if s.failed_spawns >= MAX_RESPAWNS {
            if let Some(t) = s.last_spawn {
                if t.elapsed() > Duration::from_secs(RESPAWN_WINDOW_SECS) {
                    s.failed_spawns = 0; // window elapsed — budget refills
                }
            }
            if s.failed_spawns >= MAX_RESPAWNS {
                s.state = "lost".into();
                s.detail = Some("serve died repeatedly — restart manually".into());
                let st = ServeStatus::of(&s);
                drop(s);
                emit_serve_state(app, &st);
                return Ok(st);
            }
        }
    }

    let found = find_klanker(app);
    let Some((argv, version, bundled)) = found else {
        let st = {
            let mut s = serve_lock(&serve_state)?;
            s.state = "not_found".into();
            s.detail = Some(
                "klanker not found — install via `uv tool install klanker` or `pip install klanker`"
                    .into(),
            );
            ServeStatus::of(&s)
        };
        emit_serve_state(app, &st);
        return Ok(st);
    };

    let port = pick_port_excluding(&foreign_ports, relay_host);
    let (token, vault_tok, keyring_tok) = resolved_token();
    let log = log_path(app)?;
    match spawn_klanker(&argv, port, &token, &log, &host_dir, relay_host, bundled) {
        Ok(pid) => {
            // A serve we cannot authenticate to is an orphan — reap it
            // instead of leaking a child the app will never adopt.
            if let Err(e) = persist_token(&token, vault_tok.as_deref(), keyring_tok.as_deref()) {
                kill_tree(pid);
                remove_pid_file(app, Some(pid));
                let st = {
                    let mut s = serve_lock(&serve_state)?;
                    s.klanker_version = version;
                    s.failed_spawns += 1;
                    s.last_spawn = Some(Instant::now());
                    s.state = "stopped".into();
                    s.detail = Some(format!("token persist failed: {e}"));
                    ServeStatus::of(&s)
                };
                emit_serve_state(app, &st);
                return Err(e);
            }
            write_pid_file(app, pid, port, Some(expected_host_id.as_str()));
            let health = probe_health(port);
            let compat = health.as_ref().and_then(|h| {
                relay_incompatibility(port, &token, h.version.as_deref())
            });
            let st = {
                let mut s = serve_lock(&serve_state)?;
                s.klanker_version = version;
                s.failed_spawns += 1;
                s.last_spawn = Some(Instant::now());
                s.pid = Some(pid);
                s.port = port;
                s.host = relay_host.into();
                s.owned = true;
                if let Some(detail) = compat {
                    s.state = "incompatible".into();
                    s.detail = Some(detail);
                } else if let Some(h) = health.as_ref() {
                    if h.is_ready() {
                        s.state = "ready".into();
                        s.detail = None;
                        crate::startup_trace_mark("serve_health_ready", crate::TRACE_SERVE_READY);
                    } else {
                        s.state = "warming".into();
                        s.detail = Some("serve warming".into());
                        crate::startup_trace_mark("serve_health_warming", crate::TRACE_SERVE_WARMING);
                    }
                } else {
                    s.state = "starting".into();
                    s.detail = None;
                }
                ServeStatus::of(&s)
            };
            emit_serve_state(app, &st);
            if st.state == "starting" || st.state == "warming" {
                spawn_ready_watcher(app, pid, port, token.clone());
            }
            Ok(st)
        }
        Err(e) => {
            let st = {
                let mut s = serve_lock(&serve_state)?;
                s.klanker_version = version;
                s.failed_spawns += 1;
                s.last_spawn = Some(Instant::now());
                s.state = "stopped".into();
                s.detail = Some(e);
                ServeStatus::of(&s)
            };
            emit_serve_state(app, &st);
            Ok(st)
        }
    }
}

/// Short-lived ServeState guard — blocking probes/kills never hold it.
/// Takes `&State` (not `&AppHandle`): the guard borrows through the
/// caller-owned State, which outlives every block it is used in.
fn serve_lock<'s>(
    state: &'s tauri::State<'_, ServeState>,
) -> Result<std::sync::MutexGuard<'s, Serve>, String> {
    state.0.lock().map_err(|e| e.to_string())
}

/// Serializes ensure/restart/status so two lifecycle ops never interleave
/// (double-spawn). Only ever locked inside spawn_blocking workers, so
/// waiting here never stalls an async runtime thread.
static LIFECYCLE: Mutex<()> = Mutex::new(());

enum ProbeOutcome {
    Adopt(u16, Option<String>),
    Warming(u16, Option<String>),
    AuthLost(u16),
    Incompatible(u16, String),
}

fn status(app: &AppHandle) -> Result<(ServeStatus, bool), String> {
    let expected_host_id = crate::require_desktop_host_id()?;
    let serve_state = app.state::<ServeState>();
    let (prev, candidates) = {
        let s = serve_lock(&serve_state)?;
        (
            (s.state.clone(), s.port, s.owned, s.pid, s.host.clone()),
            candidate_ports(&s, app),
        )
    };

    let mut handled = false;
    let mut outcome: Option<ProbeOutcome> = None;
    for port in candidates {
        let Some(health) = probe_health(port) else {
            continue;
        };
        if !host_id_matches(&health, &expected_host_id) {
            continue;
        }
        handled = true;
        let (token, vault_tok, keyring_tok) = resolved_token();
        if health.is_warming() {
            outcome = Some(ProbeOutcome::Warming(port, port_bind_addr(port)));
        } else if let Some(detail) = relay_incompatibility(port, &token, health.version.as_deref()) {
            outcome = Some(ProbeOutcome::Incompatible(port, detail));
        } else if auth_ok(port, &token) {
            persist_token(&token, vault_tok.as_deref(), keyring_tok.as_deref())?;
            outcome = Some(ProbeOutcome::Adopt(port, port_bind_addr(port)));
        } else {
            outcome = Some(ProbeOutcome::AuthLost(port));
        }
        break;
    }

    let mark_lost = if !handled {
        let (state_name, owned, pid) = {
            let s = serve_lock(&serve_state)?;
            (s.state.clone(), s.owned, s.pid)
        };
        (state_name == "ready" || state_name == "warming" || state_name == "starting")
            && (!owned || pid.is_some_and(|p| !pid_alive(p)))
    } else {
        false
    };

    // The adopt probe spawns tasklist/proc reads and touches the keyring —
    // resolve it before the commit lock, never under it.
    let adopt_pid = if matches!(outcome, Some(ProbeOutcome::Adopt(..)))
        || matches!(outcome, Some(ProbeOutcome::Warming(..)))
    {
        adopt_probe(app)
    } else {
        None
    };
    let mut s = serve_lock(&serve_state)?;
    match outcome {
        Some(ProbeOutcome::Adopt(port, bind)) => {
            adopt_commit(&mut s, port, adopt_pid);
            s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
            crate::startup_trace_mark("serve_health_ready", crate::TRACE_SERVE_READY);
        }
        Some(ProbeOutcome::Warming(port, bind)) => {
            s.state = "warming".into();
            s.pid = adopt_pid;
            s.owned = adopt_pid.is_some();
            s.port = port;
            s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
            s.detail = Some("serve warming".into());
            crate::startup_trace_mark("serve_health_warming", crate::TRACE_SERVE_WARMING);
        }
        Some(ProbeOutcome::AuthLost(port)) => {
            s.state = "lost".into();
            s.owned = false;
            s.port = port;
            s.detail =
                Some("auth token mismatch — restart respawns a serve we can reach".into());
        }
        Some(ProbeOutcome::Incompatible(port, detail)) => {
            s.state = "incompatible".into();
            s.port = port;
            s.detail = Some(detail);
        }
        None => {}
    }
    if mark_lost {
        s.state = "lost".into();
        s.detail = Some("serve stopped answering".into());
    }
    let changed = (s.state.clone(), s.port, s.owned, s.pid, s.host.clone()) != prev;
    Ok((ServeStatus::of(&s), changed))
}

fn kill_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let pgid_arg = format!("-{pid}");
        let pg_ok = Command::new("kill")
            .args(["-TERM", &pgid_arg])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|st| st.success())
            .unwrap_or(false);
        if !pg_ok {
            let _ = Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        for _ in 0..12 {
            if !pid_alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if pg_ok {
            let _ = Command::new("kill")
                .args(["-KILL", &pgid_arg])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

// --- commands ------------------------------------------------------------

/// All lifecycle work (TCP probes, tasklist/netstat, kill_tree, spawn
/// grace sleeps) is blocking — it runs on `spawn_blocking` so tokio
/// worker threads stay free and the UI never stalls.
#[tauri::command]
pub async fn serve_status(app: AppHandle) -> Result<ServeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _cycle = LIFECYCLE.lock().map_err(|e| e.to_string())?;
        let (st, changed) = status(&app)?;
        if changed {
            emit_serve_state(&app, &st);
        } else {
            crate::tray::update_tray_tooltip(&app, &st);
        }
        Ok(st.with_local_token())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ensure a local serve answers. Called by the web layer when the active
/// instance is the managed `local` entry — spawn policy lives in JS.
/// `hub_mode` binds the spawned serve on 0.0.0.0 (LAN-reachable hub)
/// instead of the 127.0.0.1 default.
#[tauri::command]
pub async fn serve_ensure_local(app: AppHandle, hub_mode: Option<bool>) -> Result<ServeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _cycle = LIFECYCLE.lock().map_err(|e| e.to_string())?;
        do_ensure(&app, hub_mode.unwrap_or(false), false).map(ServeStatus::with_local_token)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resolve_restart_hub_mode(explicit: Option<bool>, prev_host: &str) -> bool {
    explicit.unwrap_or_else(|| prev_host == "0.0.0.0")
}

/// Manual retry from the "server lost" state — resets the respawn budget.
/// Both owned and external same-host serves are stopped cleanly before respawn
/// so at most one serve runs per host.
#[tauri::command]
pub async fn serve_restart(app: AppHandle, hub_mode: Option<bool>) -> Result<ServeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _cycle = LIFECYCLE.lock().map_err(|e| e.to_string())?;
        let serve_state = app.state::<ServeState>();
        let (killed, prev_host) = {
            let mut s = serve_lock(&serve_state)?;
            s.failed_spawns = 0;
            let prev_host = s.host.clone();
            let pid = if s.owned { s.pid.take() } else { None };
            if pid.is_some() {
                s.state = "stopped".into();
                s.owned = false;
            }
            (pid, prev_host)
        };
        if let Some(pid) = killed {
            kill_tree(pid);
            for _ in 0..40 {
                if !pid_alive(pid) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            remove_pid_file(&app, Some(pid));
        }
        let target_hub_mode = resolve_restart_hub_mode(hub_mode, &prev_host);
        do_ensure(&app, target_hub_mode, true).map(ServeStatus::with_local_token)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn stop_serve_blocking(app: &AppHandle) -> Result<ServeStatus, String> {
    let serve_state = app.state::<ServeState>();
    let (state_name, state_pid, state_port, state_host, state_owned, state_detail) = {
        let s = serve_lock(&serve_state)?;
        (
            s.state.clone(),
            s.pid,
            s.port,
            s.host.clone(),
            s.owned,
            s.detail.clone(),
        )
    };
    let port = if state_port > 0 { state_port } else { DEFAULT_PORT };
    let mut target_pid = state_pid.filter(|pid| pid_alive(*pid) && pid_is_ours(*pid));
    // A never-adopted foreign serve is outside Stop serve's mandate. The
    // pid-file and port fallbacks apply only to an owned child or to an
    // external serve this desktop actually adopted/attached as ready.
    let adopted_external = !state_owned
        && (state_pid.is_some()
            || (matches!(state_name.as_str(), "ready" | "running" | "warming")
                && state_detail
                    .as_deref()
                    .map(|d| d.contains("external serve") || d.contains("adopted"))
                    .unwrap_or(false)));
    let may_stop_external = state_owned || adopted_external;
    if target_pid.is_none() && may_stop_external {
        target_pid = read_pid_file(app)
            .filter(|(pid, file_port)| {
                *file_port == port && pid_alive(*pid) && pid_is_ours(*pid)
            })
            .map(|(pid, _)| pid);
    }
    if target_pid.is_none() && may_stop_external {
        // Adopted same-host serve without a live state PID: only reclaim a
        // port process when /health proves it belongs to this host and the
        // process image still looks like klanker/python.
        if let Some(health) = probe_health(port) {
            let expected_host_id = crate::require_desktop_host_id()?;
            if host_id_matches(&health, &expected_host_id) {
                target_pid = pid_on_port(port).filter(|pid| pid_alive(*pid) && pid_is_ours(*pid));
            }
        }
    }

    if let Some(pid) = target_pid {
        kill_tree(pid);
        for _ in 0..40 {
            if !pid_alive(pid) {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        remove_pid_file(app, Some(pid));
    }

    let st = {
        let mut s = serve_lock(&serve_state)?;
        s.state = "stopped".into();
        s.pid = None;
        s.owned = false;
        s.port = port;
        s.host = state_host;
        s.detail = Some(if target_pid.is_some() {
            "serve stopped".into()
        } else {
            "no local serve running".into()
        });
        ServeStatus::of(&s)
    };
    emit_serve_state(app, &st);
    Ok(st)
}

/// Explicit Stop serve action. Unlike full app Quit, this intentionally
/// retires the resident owned/adopted same-host serve.
pub async fn stop_serve(app: AppHandle) -> Result<ServeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _cycle = LIFECYCLE.lock().map_err(|e| e.to_string())?;
        stop_serve_blocking(&app)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn serve_stop(app: AppHandle) -> Result<ServeStatus, String> {
    stop_serve(app).await
}

pub(crate) fn validate_adopt_token(token: &str) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("Token is empty".into());
    }
    Ok(trimmed.to_string())
}

/// Adopt a foreign same-host serve by learning its web/relay token. The
/// process remains explicitly unowned: Quit never kills it, only Stop serve
/// or Replace does after the same host/pid verification above.
#[tauri::command]
pub async fn serve_adopt(app: AppHandle, token: String) -> Result<ServeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _cycle = LIFECYCLE.lock().map_err(|e| e.to_string())?;
        let token = validate_adopt_token(&token)?;
        let serve_state = app.state::<ServeState>();
        let port = {
            let s = serve_lock(&serve_state)?;
            if s.port > 0 { s.port } else { DEFAULT_PORT }
        };
        let expected_host_id = crate::require_desktop_host_id()?;
        let Some(health) = probe_health(port) else {
            return Err(format!("No local serve answering on port {port}"));
        };
        if !host_id_matches(&health, &expected_host_id) {
            return Err(format!(
                "local serve host_id mismatch on port {port}; refusing adoption"
            ));
        }
        if !auth_ok(port, &token) {
            return Err("Token rejected by local serve".into());
        }
        let (_, vault_tok, keyring_tok) = resolved_token();
        persist_token(&token, vault_tok.as_deref(), keyring_tok.as_deref())?;
        let bind = port_bind_addr(port);
        let pid = read_pid_file(&app)
            .filter(|(pid, file_port)| *file_port == port && pid_alive(*pid) && pid_is_ours(*pid))
            .map(|(pid, _)| pid)
            .or_else(|| pid_on_port(port).filter(|pid| pid_alive(*pid) && pid_is_ours(*pid)));
        let st = {
            let mut s = serve_lock(&serve_state)?;
            s.state = "ready".into();
            s.pid = pid;
            s.owned = false;
            s.port = port;
            s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
            s.detail = Some("adopted external serve".into());
            s.failed_spawns = 0;
            ServeStatus::of(&s)
        };
        crate::startup_trace_mark("serve_health_ready", crate::TRACE_SERVE_READY);
        emit_serve_state(&app, &st);
        Ok(st.with_local_token())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// init() cannot propagate errors — persist failures land in the serve
/// log instead of vanishing.
fn log_persist_err(app: &AppHandle, res: Result<(), String>) {
    if let Err(e) = res {
        if let Ok(log) = log_path(app) {
            if let Ok(mut f) = OpenOptions::new().append(true).open(log) {
                let _ = writeln!(f, "[shell] token persist failed: {e}");
            }
        }
    }
}

/// Warm the state at app start: adopt recorded or canonical port serve ONLY
/// when host_id and bearer token verify cleanly.
pub fn init(app: &AppHandle) {
    app.manage(ServeState(Mutex::new(Serve::default())));
    let expected_host_id = match crate::require_desktop_host_id() {
        Ok(id) => id,
        Err(e) => {
            let state = app.state::<ServeState>();
            if let Ok(mut s) = state.0.lock() {
                s.state = "lost".into();
                s.detail = Some(e.clone());
            }
            eprintln!("[serve] {e}");
            return;
        }
    };
    if let Some((pid, port)) = read_pid_file(app) {
        let desktop_owned_pid = read_desktop_owned_pid_file(app)
            .map(|(owned_pid, owned_port)| owned_pid == pid && owned_port == port)
            .unwrap_or(false);
        let health = probe_health(port).filter(|h| host_id_matches(h, &expected_host_id));
        let host_ok = health.is_some();
        let (token, vault_tok, keyring_tok) = resolved_token();
        if let Some(health) = health.as_ref() {
            if let Some(detail) =
                relay_incompatibility(port, &token, health.version.as_deref())
            {
                let state = app.state::<ServeState>();
                if let Ok(mut s) = state.0.lock() {
                    s.state = "incompatible".into();
                    s.pid = Some(pid);
                    s.port = port;
                    s.owned = desktop_owned_pid;
                    s.detail = Some(detail);
                }
                return;
            }
        }
        if desktop_owned_pid && host_ok && auth_ok(port, &token) {
            log_persist_err(app, persist_token(&token, vault_tok.as_deref(), keyring_tok.as_deref()));
            let bind = port_bind_addr(port);
            let state = app.state::<ServeState>();
            if let Ok(mut s) = state.0.lock() {
                s.state = "ready".into();
                s.pid = Some(pid);
                s.port = port;
                s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
                s.owned = true;
            };
            return;
        }
        if !pid_alive(pid) {
            remove_pid_file(app, Some(pid));
        }
    }
    if let Some(health) = probe_health(DEFAULT_PORT) {
        let host_ok = host_id_matches(&health, &expected_host_id);
        let (token, vault_tok, keyring_tok) = resolved_token();
        if host_ok {
            if let Some(detail) =
                relay_incompatibility(DEFAULT_PORT, &token, health.version.as_deref())
            {
                let state = app.state::<ServeState>();
                if let Ok(mut s) = state.0.lock() {
                    s.state = "incompatible".into();
                    s.port = DEFAULT_PORT;
                    s.detail = Some(detail);
                }
                return;
            }
        }
        if host_ok && auth_ok(DEFAULT_PORT, &token) {
            log_persist_err(app, persist_token(&token, vault_tok.as_deref(), keyring_tok.as_deref()));
            let bind = port_bind_addr(DEFAULT_PORT);
            let owned_pid = adopt_probe(app);
            let state = app.state::<ServeState>();
            if let Ok(mut s) = state.0.lock() {
                adopt_commit(&mut s, DEFAULT_PORT, owned_pid);
                s.host = bind.unwrap_or_else(|| "127.0.0.1".into());
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "klanker-serve-{tag}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn entry_workspace_honors_agents_json_default_workspace_then_default_then_first() {
        let tmp = TempDir::new("ws");
        let host = &tmp.0;
        assert_eq!(entry_workspace(host), None);

        fs::create_dir_all(host.join("workspaces").join(".trash").join("old")).unwrap();
        fs::create_dir_all(host.join("workspaces").join("beta")).unwrap();
        fs::create_dir_all(host.join("workspaces").join("alpha")).unwrap();
        assert_eq!(entry_workspace(host).as_deref(), Some("alpha"));

        fs::create_dir_all(host.join("workspaces").join("default")).unwrap();
        assert_eq!(entry_workspace(host).as_deref(), Some("default"));

        // Invalid or missing configured default_workspace falls back to "default".
        fs::write(host.join("agents.json"), r#"{"default_workspace":"missing"}"#).unwrap();
        assert_eq!(entry_workspace(host).as_deref(), Some("default"));

        fs::write(host.join("agents.json"), r#"{"default_workspace":"../escape"}"#).unwrap();
        assert_eq!(entry_workspace(host).as_deref(), Some("default"));

        // Valid existing default_workspace wins over "default".
        fs::write(host.join("agents.json"), r#"{"default_workspace":"beta"}"#).unwrap();
        assert_eq!(entry_workspace(host).as_deref(), Some("beta"));
    }

    #[test]
    fn serve_json_round_trip_and_legacy_pid_fallback() {
        let tmp = TempDir::new("state");
        let state_file = tmp.0.join("run").join("serve.json");
        let legacy_pid = tmp.0.join("legacy").join("serve.pid");
        fs::create_dir_all(legacy_pid.parent().unwrap()).unwrap();

        assert_eq!(read_serve_state_at(&state_file, Some(&legacy_pid)), None);

        // Legacy key=value serve.pid fallback when serve.json is absent.
        fs::write(&legacy_pid, "pid=4321\nport=8888\n").unwrap();
        assert_eq!(
            read_serve_state_at(&state_file, Some(&legacy_pid)),
            Some((4321, 8888))
        );

        // serve.json takes precedence once written.
        write_serve_state_at(&state_file, 9999, 9123).unwrap();
        assert_eq!(
            read_serve_state_at(&state_file, Some(&legacy_pid)),
            Some((9999, 9123))
        );

        // CLI-written serve.json with extra "url" field parses cleanly.
        fs::write(
            &state_file,
            r#"{"pid": 5555, "port": 8787, "url": "http://127.0.0.1:8787"}"#,
        )
        .unwrap();
        assert_eq!(
            read_serve_state_at(&state_file, Some(&legacy_pid)),
            Some((5555, 8787))
        );

        // Removing with mismatched PID preserves serve.json; matching PID removes it.
        remove_serve_state_at(&state_file, Some(&legacy_pid), Some(1111));
        assert!(state_file.exists());
        remove_serve_state_at(&state_file, Some(&legacy_pid), Some(5555));
        assert!(!state_file.exists());
    }

    #[test]
    fn resolve_serve_token_precedence_and_read_only_legacy_pin() {
        let tmp = TempDir::new("tok");
        let pin = tmp.0.join(".klanker").join("relay-secret");
        fs::create_dir_all(pin.parent().unwrap()).unwrap();
        fs::write(&pin, "legacy-pin\n").unwrap();

        assert_eq!(
            resolve_serve_token(Some("vault-tok".into()), Some("kr-tok".into()), Some(&pin)),
            "vault-tok"
        );
        assert_eq!(
            resolve_serve_token(None, Some("kr-tok".into()), Some(&pin)),
            "kr-tok"
        );
        assert_eq!(
            resolve_serve_token(None, None, Some(&pin)),
            "legacy-pin"
        );
        // Legacy pin stays untouched; missing all sources mints a fresh UUID without creating pin.
        let missing_pin = tmp.0.join("missing").join("relay-secret");
        let minted = resolve_serve_token(None, None, Some(&missing_pin));
        assert!(!minted.is_empty());
        assert!(!missing_pin.exists());
    }

    #[test]
    fn desktop_host_dir_honors_override_and_host_id_persists() {
        let tmp = TempDir::new("hostid");
        let custom = tmp.0.to_string_lossy().to_string();
        assert_eq!(crate::desktop_host_dir_with(Some(&custom)).unwrap(), tmp.0);
        assert_ne!(crate::desktop_host_dir_with(Some("   ")).unwrap(), tmp.0);

        fs::write(tmp.0.join("agents.json"), r#"{"default_workspace":"work"}"#).unwrap();
        let id1 = crate::desktop_host_id_at(&tmp.0).unwrap();
        assert!(id1.starts_with("host_"));
        let id2 = crate::desktop_host_id_at(&tmp.0).unwrap();
        assert_eq!(id1, id2);
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(tmp.0.join("agents.json")).unwrap()).unwrap();
        assert_eq!(saved["default_workspace"], "work");
        assert_eq!(saved["host_id"], id1);
        assert!(tmp.0.join("run").join("agents.json.lock").exists());
    }

    #[test]
    fn desktop_host_id_concurrent_first_boot_converges() {
        let tmp = TempDir::new("hostid-race");
        let host = &tmp.0;
        let ids = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..12)
                .map(|_| scope.spawn(move || crate::desktop_host_id_at(host)))
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(ids.iter().all(|id| id.is_ok()), "ids: {ids:?}");
        let first = ids[0].as_ref().unwrap();
        assert!(first.starts_with("host_"));
        assert!(ids.iter().all(|id| id.as_ref().unwrap() == first));
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(host.join("agents.json")).unwrap()).unwrap();
        assert_eq!(saved["host_id"].as_str(), Some(first.as_str()));
    }

    #[test]
    fn desktop_host_id_corrupt_config_fails_closed_and_recovers_after_repair() {
        let tmp = TempDir::new("hostid-corrupt");
        let agents = tmp.0.join("agents.json");
        fs::write(&agents, "{corrupt").unwrap();
        let before = fs::read(&agents).unwrap();
        let err = crate::desktop_host_id_at(&tmp.0).unwrap_err();
        assert!(err.contains("malformed host config"), "err: {err}");
        assert_eq!(fs::read(&agents).unwrap(), before);

        // Recovery is explicit repair, never silent replacement: a valid legacy
        // id wins and unrelated config survives.
        fs::write(
            &agents,
            r#"{"host_id":"host_legacy","default_workspace":"work"}"#,
        )
        .unwrap();
        assert_eq!(crate::desktop_host_id_at(&tmp.0).unwrap(), "host_legacy");
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&agents).unwrap()).unwrap();
        assert_eq!(saved["default_workspace"], "work");
        assert_eq!(saved["host_id"], "host_legacy");
    }

    #[test]
    fn desktop_host_id_preserves_did_legacy_identity_exactly() {
        let tmp = TempDir::new("hostid-did");
        let agents = tmp.0.join("agents.json");
        let original = r#"{"host_id":"did:key:zLegacyDevice","custom":"kept"}"#;
        fs::write(&agents, original).unwrap();
        assert_eq!(
            crate::desktop_host_id_at(&tmp.0).unwrap(),
            "did:key:zLegacyDevice"
        );
        assert_eq!(fs::read_to_string(&agents).unwrap(), original);
    }

    #[test]
    fn desktop_host_id_uses_host_key_did_before_minting() {
        let tmp = TempDir::new("hostid-key-did");
        let keys = tmp.0.join("keys");
        fs::create_dir_all(&keys).unwrap();
        let secret = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
            0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
            0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
            0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
            0x03, 0xa1, 0x07, 0xbf, 0xf3, 0xce, 0x10, 0xbe,
            0x1d, 0x70, 0xdd, 0x18, 0xe7, 0x4b, 0xc0, 0x99,
            0x67, 0xe4, 0xd6, 0x30, 0x9b, 0xa5, 0x0d, 0x5f,
            0x1d, 0xdc, 0x86, 0x64, 0x12, 0x55, 0x31, 0xb8,
        ];
        fs::write(keys.join("host.ed25519"), secret).unwrap();
        let expected = "did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd";
        assert_eq!(crate::desktop_host_id_at(&tmp.0).unwrap(), expected);
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(tmp.0.join("agents.json")).unwrap()).unwrap();
        assert_eq!(saved["host_id"].as_str(), Some(expected));
    }

    #[test]
    fn desktop_host_id_reads_hex_host_key_public_half_with_crlf() {
        let tmp = TempDir::new("hostid-key-hex");
        let keys = tmp.0.join("keys");
        fs::create_dir_all(&keys).unwrap();
        let hex_secret = concat!(
            "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
            "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8",
            "\r\n"
        );
        fs::write(keys.join("host.ed25519"), hex_secret).unwrap();
        assert_eq!(
            crate::desktop_host_id_at(&tmp.0).unwrap(),
            "did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd"
        );
    }

    #[test]
    fn desktop_host_id_seed_only_key_fails_instead_of_reminting() {
        let tmp = TempDir::new("hostid-key-seed");
        let keys = tmp.0.join("keys");
        fs::create_dir_all(&keys).unwrap();
        fs::write(keys.join("host.ed25519"), [7u8; 32]).unwrap();
        let err = crate::desktop_host_id_at(&tmp.0).unwrap_err();
        assert!(err.contains("unsupported host key format"), "err: {err}");
        assert!(err.contains("refusing to mint"), "err: {err}");
        assert!(!tmp.0.join("agents.json").exists());
    }

    #[test]
    fn require_host_id_wraps_corrupt_config_as_fatal_identity_error() {
        let tmp = TempDir::new("hostid-required");
        let agents = tmp.0.join("agents.json");
        fs::write(&agents, "{corrupt").unwrap();
        let before = fs::read(&agents).unwrap();
        let err = crate::require_host_id_at(&tmp.0).unwrap_err();
        assert!(err.contains("host identity unavailable"), "err: {err}");
        assert!(err.contains("malformed host config"), "err: {err}");
        assert_eq!(fs::read(&agents).unwrap(), before);
    }

    #[test]
    fn host_identity_errors_are_fatal_in_serve_and_rpc_consumers() {
        // Regression guard for the corrupt-config bypass: identity errors must
        // stay fatal on every adoption/spawn/enroll path, never degrade to None.
        let serve_src = include_str!("serve.rs");
        let serve_production = serve_src.split("#[cfg(test)]\nmod tests").next().unwrap();
        let serve_compact: String = serve_production.split_whitespace().collect();
        assert!(serve_production
            .contains("let expected_host_id = crate::require_host_id_at(&host_dir)?;"));
        assert!(serve_production
            .contains("let expected_host_id = crate::require_desktop_host_id()?;"));
        assert!(!serve_production.contains("require_desktop_host_id().ok()"));
        assert!(!serve_compact.contains("desktop_host_id_at(&host_dir).ok()"));
        assert!(!serve_compact.contains("desktop_host_id_at(&d).ok()"));

        let rpc_src = include_str!("host_rpc.rs");
        let rpc_production = rpc_src.split("#[cfg(test)]\nmod tests").next().unwrap();
        let rpc_compact: String = rpc_production.split_whitespace().collect();
        assert!(rpc_production.contains("crate::require_desktop_host_id()"));
        assert!(rpc_production.contains("host rpc paused"));
        assert!(!rpc_production.contains("require_desktop_host_id().ok()"));
        assert!(!rpc_compact.contains("desktop_host_id_at(&d)).unwrap_or_default()"));
    }

    #[cfg(unix)]
    #[test]
    fn desktop_host_id_config_and_lock_files_are_private() {
        use std::os::unix::fs::MetadataExt;

        let tmp = TempDir::new("hostid-private");
        crate::desktop_host_id_at(&tmp.0).unwrap();
        assert_eq!(
            fs::metadata(tmp.0.join("agents.json")).unwrap().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(tmp.0.join("run").join("agents.json.lock"))
                .unwrap()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[test]
    fn desktop_host_id_non_object_and_bad_host_id_fail_closed() {
        let tmp = TempDir::new("hostid-shape");
        let agents = tmp.0.join("agents.json");

        fs::write(&agents, r#"["not","object"]"#).unwrap();
        let before = fs::read(&agents).unwrap();
        let err = crate::desktop_host_id_at(&tmp.0).unwrap_err();
        assert!(err.contains("must contain a JSON object"), "err: {err}");
        assert_eq!(fs::read(&agents).unwrap(), before);

        fs::write(&agents, r#"{"host_id":""}"#).unwrap();
        let before = fs::read(&agents).unwrap();
        let err = crate::desktop_host_id_at(&tmp.0).unwrap_err();
        assert!(err.contains("malformed host_id"), "err: {err}");
        assert_eq!(fs::read(&agents).unwrap(), before);
    }

    #[test]
    fn health_probe_and_host_id_guard_refuse_mismatch() {
        let ok_raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"host_id\":\"host_abc\",\"port\":9010}";
        let parsed = parse_health_response(ok_raw).unwrap();
        assert_eq!(parsed.host_id.as_deref(), Some("host_abc"));
        assert_eq!(parsed.port, Some(9010));
        assert!(host_id_matches(&parsed, "host_abc"));
        assert!(!host_id_matches(&parsed, "host_other"));

        let did_health = HealthProbe {
            host_id: Some("did:key:zLegacyDevice".into()),
            ..Default::default()
        };
        assert!(host_id_matches(&did_health, "did:key:zLegacyDevice"));
        assert!(!host_id_matches(&did_health, "host_abc"));

        // Legacy relay omitting host_id stays compatible.
        let legacy_raw = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}";
        let legacy = parse_health_response(legacy_raw).unwrap();
        assert!(host_id_matches(&legacy, "host_abc"));

        assert!(parse_health_response("HTTP/1.1 500 ERR\r\n\r\n").is_none());
    }

    #[test]
    fn serve_json_writes_url_and_host_id() {
        let tmp = TempDir::new("serve-hid");
        let state_file = tmp.0.join("run").join("serve.json");
        write_serve_state_with_host_at(&state_file, 7777, 9444, Some("host_xyz")).unwrap();
        let val: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&state_file).unwrap()).unwrap();
        assert_eq!(val["pid"], 7777);
        assert_eq!(val["port"], 9444);
        assert_eq!(val["url"], "http://127.0.0.1:9444");
        assert_eq!(val["host_id"], "host_xyz");
        assert_eq!(val["desktop_owned"], true);
        assert!(serve_state_desktop_owned_at(&state_file));
        assert_eq!(read_serve_state_at(&state_file, None), Some((7777, 9444)));

        // A CLI-written state file shares pid/port/url but lacks the desktop
        // ownership marker, so adoption must not treat it as app-managed.
        fs::write(
            &state_file,
            r#"{"pid": 7777, "port": 9444, "url": "http://127.0.0.1:9444", "host_id": "host_xyz"}"#,
        )
        .unwrap();
        assert!(!serve_state_desktop_owned_at(&state_file));
    }

    #[test]
    fn parse_netstat_listen_pid_is_locale_independent() {
        let sample = "\
Aktive Verbindungen
  Proto  Lokale Adresse         Remoteadresse          Status           PID
  TCP    127.0.0.1:19010        0.0.0.0:0              ABHÖREN         1111
  TCP    127.0.0.1:9010         127.0.0.1:54321        HERGESTELLT     2222
  TCP    127.0.0.1:9010         0.0.0.0:0              ABHÖREN         3333
  TCP    [::1]:9011             [::]:0                 LISTENING       4444
";
        assert_eq!(parse_netstat_listen_pid(sample, 9010), Some(3333));
        assert_eq!(parse_netstat_listen_pid(sample, 9011), Some(4444));
        assert_eq!(parse_netstat_listen_pid(sample, 8787), None);
    }

    #[test]
    fn can_reclaim_by_port_requires_explicit_matching_host_id() {
        let matched = HealthProbe {
            host_id: Some("host_abc".into()),
            port: Some(8787),
            version: None,
            ..Default::default()
        };
        let missing_hid = HealthProbe {
            host_id: None,
            port: Some(8787),
            version: None,
            ..Default::default()
        };
        let blank_hid = HealthProbe {
            host_id: Some("   ".into()),
            port: Some(8787),
            version: None,
            ..Default::default()
        };
        assert!(can_reclaim_by_port(&matched, Some("host_abc")));
        assert!(!can_reclaim_by_port(&matched, Some("host_other")));
        assert!(!can_reclaim_by_port(&matched, None));
        assert!(!can_reclaim_by_port(&matched, Some(" ")));
        assert!(!can_reclaim_by_port(&missing_hid, Some("host_abc")));
        assert!(!can_reclaim_by_port(&blank_hid, Some("host_abc")));
    }

    #[test]
    fn parse_lsof_listen_addr_maps_wildcard_loopback_and_v6() {
        let sample = "p1234\nf3\nn*:8787\np5555\nf4\nn127.0.0.1:9010\nn[::1]:9011\n";
        assert_eq!(parse_lsof_listen_addr(sample, 8787).as_deref(), Some("0.0.0.0"));
        assert_eq!(parse_lsof_listen_addr(sample, 9010).as_deref(), Some("127.0.0.1"));
        assert_eq!(parse_lsof_listen_addr(sample, 9011).as_deref(), Some("::1"));
        // A listener on a different port never aliases (host suffix match only).
        assert_eq!(parse_lsof_listen_addr(sample, 787).as_deref(), None);
        assert_eq!(parse_lsof_listen_addr("", 8787).as_deref(), None);
    }

    #[test]
    fn tasklist_csv_pid_match_is_exact_column_not_substring() {
        let out = "\"python.exe\",\"1234\",\"Console\",\"1\",\"45,120 K\"\r\n\
                   \"uv.exe\",\"9123\",\"Console\",\"1\",\"8,912 K\"\r\n\
                   \"klanker.exe\",\"123\",\"Services\",\"0\",\"12,000 K\"\r\n";
        assert!(tasklist_csv_has_pid(out, 123));
        assert!(tasklist_csv_has_pid(out, 1234));
        assert!(tasklist_csv_has_pid(out, 9123));
        // Substring matches that the old `.contains(&pid.to_string())` hit.
        assert!(!tasklist_csv_has_pid(out, 12));
        assert!(!tasklist_csv_has_pid(out, 23));
        assert!(!tasklist_csv_has_pid(out, 45));
        assert!(!tasklist_csv_has_pid(out, 120));
        // tasklist /NH "no tasks" line + empty output.
        assert!(!tasklist_csv_has_pid("INFO: No tasks are running which match the specified criteria.\r\n", 123));
        assert!(!tasklist_csv_has_pid("", 123));
    }

    #[test]
    fn health_probe_parses_version_and_klanker_version() {
        let raw = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"version\":\"0.9.1\",\"host_id\":\"host_v\",\"port\":8787}";
        let p = parse_health_response(raw).unwrap();
        assert_eq!(p.version.as_deref(), Some("0.9.1"));
        let raw2 = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"klanker_version\":\"0.9.2\"}";
        assert_eq!(parse_health_response(raw2).unwrap().version.as_deref(), Some("0.9.2"));
    }

    #[test]
    fn restart_hub_mode_preserves_prior_lan_bind_when_explicit_none() {
        assert!(resolve_restart_hub_mode(None, "0.0.0.0"));
        assert!(!resolve_restart_hub_mode(None, "127.0.0.1"));
        assert!(!resolve_restart_hub_mode(None, ""));
        assert!(!resolve_restart_hub_mode(Some(false), "0.0.0.0"));
        assert!(resolve_restart_hub_mode(Some(true), "127.0.0.1"));
    }

    #[test]
    fn http_status_code_reads_the_status_token() {
        assert_eq!(http_status_code("HTTP/1.0 200 OK\r\n\r\n{}"), Some(200));
        assert_eq!(http_status_code("HTTP/1.1 404 Not Found\r\n\r\n"), Some(404));
        assert_eq!(http_status_code("HTTP/1.1 501 Unsupported\r\n"), Some(501));
        assert_eq!(http_status_code("not http"), None);
    }

    #[test]
    fn old_relay_version_or_missing_v1_is_incompatible() {
        let old = incompatible_relay_detail(Some("0.1.0"), Some(404)).unwrap();
        assert!(old.contains("incompatible relay 0.1.0"));
        assert!(old.contains("HTTP 404"));
        assert!(old.contains("agents-relay 0.2"));
        let missing = incompatible_relay_detail(None, Some(501)).unwrap();
        assert!(missing.contains("incompatible relay unknown"));
        assert!(missing.contains("HTTP 501"));
        assert!(incompatible_relay_detail(Some("0.1.0"), Some(200)).is_some());
        assert!(incompatible_relay_detail(Some("0.2.0"), Some(200)).is_none());
        assert!(incompatible_relay_detail(Some("0.2.0"), Some(401)).is_none());
        assert!(incompatible_relay_detail(Some("0.2.1+gabcdef"), Some(200)).is_none());
        assert!(incompatible_relay_detail(None, Some(200)).is_none());
        assert!(incompatible_relay_detail(None, None).is_none());
    }

    #[test]
    fn unix_probe_order_tries_python3_module_before_the_uv_fallback() {
        let prefixes = module_probe_prefixes();
        assert_eq!(prefixes[0], vec!["py", "-m", "klanker"]);
        assert_eq!(prefixes[1], vec!["python", "-m", "klanker"]);
        #[cfg(unix)]
        {
            assert_eq!(prefixes[2], vec!["python3", "-m", "klanker"]);
            assert_eq!(prefixes.last().map(|p| p.as_slice()), Some(["klanker"].as_slice()));
            assert!(prefixes.iter().all(|p| p.as_slice() != ["uv", "tool", "run", "klanker"]));
        }
        #[cfg(not(unix))]
        assert!(prefixes.iter().all(|p| p[0] != "python3"));
    }

    #[test]
    fn python_resolution_env_override_is_tier1_and_not_bundled() {
        let tmp = TempDir::new("pyres");
        let out = python_resolution(Some("C:\\dev\\python.exe"), Some(&tmp.0), None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0[0], "C:\\dev\\python.exe");
        assert_eq!(out[0].0[1], "-m");
        assert_eq!(out[0].0[2], "klanker");
        assert!(!out[0].1, "KLANKER_PYTHON override is a dev interpreter");
    }

    #[test]
    fn python_resolution_blank_override_is_ignored() {
        let tmp = TempDir::new("pyblank");
        assert!(python_resolution(Some("  "), Some(&tmp.0), None).is_empty());
        assert!(python_resolution(Some(""), Some(&tmp.0), None).is_empty());
    }

    #[test]
    fn python_resolution_finds_bundled_runtime_under_resource_root() {
        let tmp = TempDir::new("pybundled");
        let rt = tmp.0.join("resources").join("runtime");
        let exe = bundled_python_exes(&rt)[0].clone();
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"x").unwrap();
        let out = python_resolution(None, Some(&tmp.0), None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0[0], exe.to_string_lossy());
        assert!(out[0].1, "bundled runtime python must be flagged bundled");
    }

    #[test]
    fn python_resolution_exe_relative_fallback_when_resource_dir_empty() {
        let res = TempDir::new("pyres-none");
        let exe_root = TempDir::new("pyexe");
        let rt = exe_root.0.join("runtime");
        let exe = bundled_python_exes(&rt)[0].clone();
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"x").unwrap();
        let out = python_resolution(None, Some(&res.0), Some(&exe_root.0));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0[0], exe.to_string_lossy());
    }

    #[test]
    fn python_resolution_skips_missing_runtime_and_orders_override_first() {
        let tmp = TempDir::new("pymiss");
        assert!(python_resolution(None, Some(&tmp.0), None).is_empty());
        let rt = tmp.0.join("runtime");
        let exe = bundled_python_exes(&rt)[0].clone();
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"x").unwrap();
        let out = python_resolution(Some("/opt/dev/bin/python3"), None, Some(&tmp.0));
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].0[0], "/opt/dev/bin/python3");
        assert!(!out[0].1);
        assert_eq!(out[1].0[0], exe.to_string_lossy());
        assert!(out[1].1);
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_path_parser_extracts_marked_path_despite_shell_noise() {
        let output = "noise before\n\u{1b}[0m\n__KLANKER_PATH_BEGIN__\n/opt/homebrew/bin:/tmp/example-home/.nvm/versions/node/v24/bin:/usr/bin:/bin\n__KLANKER_PATH_END__\nnoise after\n";
        assert_eq!(
            parse_login_shell_path_output(output).as_deref(),
            Some("/opt/homebrew/bin:/tmp/example-home/.nvm/versions/node/v24/bin:/usr/bin:/bin")
        );
        assert_eq!(parse_login_shell_path_output("/usr/bin:/bin"), None);
        assert_eq!(
            parse_login_shell_path_output(
                "__KLANKER_PATH_BEGIN__\n/usr/bin\n/bad\n__KLANKER_PATH_END__\n"
            ),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn merge_posix_path_appends_missing_entries_and_deduplicates() {
        assert_eq!(
            merge_posix_path(
                "/usr/bin:/bin",
                &["/opt/homebrew/bin:/usr/bin", "/usr/local/bin", ""],
            ),
            "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"
        );
        assert_eq!(merge_posix_path("", &[]), "");
    }

    #[cfg(unix)]
    #[test]
    fn posix_path_augmentation_dirs_are_absolute_existing_dirs() {
        for dir in posix_path_augmentation_dirs() {
            let path = Path::new(&dir);
            assert!(path.is_absolute());
            assert!(path.is_dir());
        }
    }

    #[test]
    fn python_env_pairs_pin_nousersite_only_for_bundled() {
        let bundled = python_env_pairs(true);
        assert!(bundled.contains(&("PYTHONNOUSERSITE", "1")));
        assert!(bundled.contains(&("PYTHONUTF8", "1")));
        let system = python_env_pairs(false);
        assert!(!system.contains(&("PYTHONNOUSERSITE", "1")));
        assert!(system.contains(&("PYTHONUTF8", "1")));
    }

    #[test]
    fn runtime_roots_cover_resource_dir_then_exe_fallback() {
        let res = PathBuf::from("/res");
        let exe = PathBuf::from("/exe");
        let roots = runtime_roots(Some(&res), Some(&exe));
        assert_eq!(roots[0], res.join("resources").join("runtime"));
        assert_eq!(roots[1], res.join("runtime"));
        assert_eq!(roots[2], exe.join("resources").join("runtime"));
        assert_eq!(roots[3], exe.join("runtime"));
    }

    #[test]
    fn provider_env_wins_over_echo_only_when_set() {
        let empty = provider_env_wins(|_| None);
        assert!(!empty);
        let echo = provider_env_wins(|key| (key == "LOOP_PROVIDER").then(|| "echo".into()));
        assert!(!echo);
        let stub = provider_env_wins(|key| (key == "LOOP_PROVIDER").then(|| "openai.default".into()));
        assert!(!stub);
        let url = provider_env_wins(|key| (key == "LLM_BASE_URL").then(|| "http://127.0.0.1:1234/v1".into()));
        assert!(url);
        let named = provider_env_wins(|key| (key == "LOOP_PROVIDER").then(|| "openrouter".into()));
        assert!(named);
        let blank = provider_env_wins(|key| (key == "LLM_API_KEY").then(|| "  ".into()));
        assert!(!blank);
    }
    #[test]
    fn health_probe_warming_ready_and_legacy_compatibility() {
        let legacy = parse_health_response("HTTP/1.1 200 OK\n\n{\"ok\":true}").unwrap();
        assert!(legacy.is_ready());
        assert!(!legacy.is_warming());

        let warming = parse_health_response(
            "HTTP/1.1 200 OK\n\n{\"ok\":true,\"ready\":false,\"status\":\"warming\"}",
        )
        .unwrap();
        assert!(warming.is_warming());
        assert!(!warming.is_ready());

        let status_only = parse_health_response(
            "HTTP/1.1 200 OK\n\n{\"ok\":true,\"status\":\"Warming\"}",
        )
        .unwrap();
        assert!(status_only.is_warming());

        let ready = parse_health_response(
            "HTTP/1.1 200 OK\n\n{\"ok\":true,\"ready\":true,\"status\":\"ready\"}",
        )
        .unwrap();
        assert!(ready.is_ready());
        assert!(!ready.is_warming());
    }

    #[test]
    fn foreign_auth_mismatch_requires_choice_until_explicit_replace() {
        assert!(auth_mismatch_needs_user_choice(false, None));
        assert!(!auth_mismatch_needs_user_choice(true, None));
        assert!(!auth_mismatch_needs_user_choice(false, Some(1234)));
    }

    #[test]
    fn adopt_token_validation_trims_and_rejects_empty() {
        assert_eq!(validate_adopt_token("  relay-token  ").unwrap(), "relay-token");
        assert!(validate_adopt_token("").is_err());
        assert!(validate_adopt_token("   \t\n").is_err());
    }
}
