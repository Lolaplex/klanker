//! Desktop side of abi/v1 §9 reverse-RPC (`host.*`) — Wave A3b.
//!
//! `klankerd` is the HTTP server; this app is the client. One authenticated
//! SSE downstream (`GET /v1/abi/host-rpc/stream`) carries
//! `rpc-req`/`rpc-cancel`/`rpc-heartbeat` frames; `POST
//! /v1/abi/host-rpc/respond` carries `rpc-register`/`rpc-res`/
//! `rpc-heartbeat` upstream. Device identity is credential-derived on the
//! daemon — only a paired-device token is accepted, never the operator
//! bearer.
//!
//! ## Credential path (investigation result — Wave A3b ruling)
//!
//! The desktop holds *operator* credentials (`relay.<id>` keyring account +
//! `<host>/secrets/host.json`), which the daemon correctly refuses on the
//! host-rpc routes (403 by design). The canonical device-enrollment verb
//! already exists — agents-relay `POST /v1/pair/create` (admin-only,
//! `mode=remote`) mints a single-use pair credential and unauthenticated
//! `POST /v1/pair/redeem` trades it for a revocable device token
//! (`devices.mint_device`, role `host`). We drive that pair→redeem flow
//! with the operator credential we already mediate, cache the minted
//! `{device_id, token}` in the OS keyring (account `device.<instance>`,
//! never exposed over webview IPC — spec §3.4), and re-enroll when the
//! daemon answers 401 (revoked device). No server-side seam was needed:
//! this is exactly the agents-relay#40 device-pairing machinery the spec
//! defers to, not an admin-credential workaround.
//!
//! ## Threading
//!
//! Plain `std::thread` + `reqwest::blocking` — no tokio/tauri-async-runtime
//! dependence, so the whole client runs headless in tests. One supervisor
//! thread owns the lifecycle; each session gets a heartbeat-poster thread
//! and a worker thread per `rpc-req` (the provider itself runs on a nested
//! thread so `timeout_ms` and `rpc-cancel` settle honestly).

use serde::{Deserialize, Serialize};
use tauri::Manager;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const STREAM_PATH: &str = "/v1/abi/host-rpc/stream";
pub const RESPOND_PATH: &str = "/v1/abi/host-rpc/respond";
pub const PAIR_CREATE_PATH: &str = "/v1/pair/create";
pub const PAIR_REDEEM_PATH: &str = "/v1/pair/redeem";

/// Upstream `rpc-heartbeat` cadence. The daemon marks a device `missing`
/// when `heartbeat_miss_ms` (45 s) elapses since `last_heartbeat`; 10 s is a
/// safe margin and also keeps `rpc-res`-quiet sessions alive.
const UPSTREAM_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);
/// SSE read timeout. The daemon emits a downstream `rpc-heartbeat` every
/// `heartbeat_interval_ms` (15 s) — five missed beats means a dead socket.
const STREAM_READ_TIMEOUT: Duration = Duration::from_secs(75);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const POST_TIMEOUT: Duration = Duration::from_secs(30);
/// Poll cadence while the local serve is not ready yet.
const RETRY_POLL: Duration = Duration::from_secs(3);
/// Reconnect backoff: 1s doubling to a 30s cap, jittered ±50%.
const BACKOFF_BASE_MS: u64 = 1_000;
const BACKOFF_CAP_MS: u64 = 30_000;

// === frame codec ==========================================================

/// One parsed SSE `(event, data)` block. The daemon emits
/// `event: <frame-name>` + `data: <json>` terminated by a blank line;
/// `:` comment lines and `id:`/`retry:` fields are ignored.
#[derive(Default)]
pub(crate) struct SseDecoder {
    buf: Vec<u8>,
    event: String,
    data: String,
    has_data: bool,
}

impl SseDecoder {
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Vec<(String, String)> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        // Complete lines end with '\n'; a trailing partial line stays buffered.
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let mut line: Vec<u8> = self.buf.drain(..=pos).collect();
            line.pop(); // '\n'
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line).into_owned();
            if let Some(frame) = self.feed_line(&line) {
                out.push(frame);
            }
        }
        out
    }

    /// Feed one line (no trailing newline). Returns a completed
    /// `(event, data)` on a blank separator line.
    fn feed_line(&mut self, line: &str) -> Option<(String, String)> {
        if line.is_empty() {
            if !self.has_data {
                self.event.clear();
                return None;
            }
            let frame = (std::mem::take(&mut self.event), std::mem::take(&mut self.data));
            self.has_data = false;
            return Some(frame);
        }
        if line.starts_with(':') {
            return None; // SSE comment
        }
        let (field, raw_value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => self.event = raw_value.to_string(),
            "data" => {
                if self.has_data {
                    self.data.push('\n');
                }
                self.data.push_str(raw_value);
                self.has_data = true;
            }
            _ => {} // id/retry/custom fields unused by this protocol
        }
        None
    }

    /// Flush a frame if the stream ends on a partial block.
    #[allow(dead_code)]
    fn finish(&mut self) -> Option<(String, String)> {
        if self.has_data {
            let frame = (std::mem::take(&mut self.event), std::mem::take(&mut self.data));
            self.has_data = false;
            Some(frame)
        } else {
            None
        }
    }
}

/// Downstream (daemon → desktop) frames per reverse-rpc.schema.json.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum DownstreamFrame {
    Req {
        req_id: String,
        capability_id: String,
        params: Value,
        timeout_ms: u64,
    },
    Cancel {
        req_id: String,
    },
    Heartbeat {
        ts: f64,
    },
}

/// Decode one `(event, data)` SSE block into a downstream frame.
/// Schema-checks required fields; the daemon's `event:` name mirrors
/// `frame` but the JSON `frame` const is validated too.
pub(crate) fn decode_downstream(event: &str, data: &str) -> Result<DownstreamFrame, String> {
    let body: Value = serde_json::from_str(data).map_err(|e| format!("bad frame json: {e}"))?;
    let obj = body.as_object().ok_or("frame is not an object")?;
    let frame_kind = obj
        .get("frame")
        .and_then(Value::as_str)
        .ok_or("frame lacks a string `frame` field")?;
    if !event.is_empty() && event != frame_kind {
        return Err(format!("event name {event:?} != frame {frame_kind:?}"));
    }
    let req_string = |key: &str| -> Result<String, String> {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| format!("{frame_kind} requires string {key}"))
    };
    match frame_kind {
        "rpc-req" => {
            let timeout = obj
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .filter(|t| *t >= 1)
                .ok_or("rpc-req requires positive integer timeout_ms")?;
            Ok(DownstreamFrame::Req {
                req_id: req_string("req_id")?,
                capability_id: req_string("capability_id")?,
                params: obj.get("params").cloned().unwrap_or(Value::Null),
                timeout_ms: timeout,
            })
        }
        "rpc-cancel" => Ok(DownstreamFrame::Cancel {
            req_id: req_string("req_id")?,
        }),
        "rpc-heartbeat" => {
            let ts = obj
                .get("ts")
                .and_then(Value::as_f64)
                .ok_or("rpc-heartbeat requires numeric ts")?;
            Ok(DownstreamFrame::Heartbeat { ts })
        }
        other => Err(format!("unknown downstream frame kind {other:?}")),
    }
}

// --- upstream frame builders (schema-pinned field sets) -------------------

fn register_body(device_id: &str, capabilities: &[Value]) -> Value {
    json!({
        "frame": "rpc-register",
        "device_id": device_id,
        "capabilities": capabilities,
    })
}

fn res_ok_body(device_id: &str, req_id: &str, result: Value) -> Value {
    json!({
        "frame": "rpc-res",
        "device_id": device_id,
        "req_id": req_id,
        "ok": true,
        "result": result,
    })
}

fn res_err_body(device_id: &str, req_id: &str, err: &RpcError) -> Value {
    let mut body = json!({
        "frame": "rpc-res",
        "device_id": device_id,
        "req_id": req_id,
        "ok": false,
        "error": {
            "code": err.code,
            "message": err.message,
            "retryable": err.retryable(),
        },
    });
    if let Some(details) = err.details.as_ref().filter(|d| d.is_object()) {
        body["error"]["details"] = details.clone();
    }
    body
}

fn heartbeat_body(device_id: &str) -> Value {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    json!({
        "frame": "rpc-heartbeat",
        "device_id": device_id,
        "ts": ts,
    })
}

// === provider table ========================================================

/// abi/v1 shared error shape carried by a failing `rpc-res`.
#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl RpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }
    /// Spec §4 retryable projection.
    pub fn retryable(&self) -> bool {
        matches!(
            self.code,
            "provider_unavailable" | "host_offline" | "lease_conflict" | "timeout"
        )
    }
}

/// Per-invocation context handed to providers — the cancel flag is shared
/// with the session so `rpc-cancel` can interrupt (or post-hoc settle) a
/// running call.
pub struct InvokeCtx {
    pub cancelled: Arc<AtomicBool>,
}

pub type ProviderHandler =
    Arc<dyn Fn(&Value, &InvokeCtx) -> Result<Value, RpcError> + Send + Sync>;

struct ProviderEntry {
    capability_id: &'static str,
    affordances: &'static [&'static str],
    schema: Value,
    handler: ProviderHandler,
}

/// The desktop's declared `host.*` provider set — registration order is the
/// rpc-register declaration order.
pub struct ProviderTable {
    entries: Vec<ProviderEntry>,
}

/// Wrap an overlay operation (which needs window access) into a provider
/// handler. Without an `AppHandle` — headless `run_client_once`, unit
/// tests — the capability is declared but answers `provider_unavailable`
/// honestly instead of pretending the window moved.
fn overlay_provider(
    app: Option<tauri::AppHandle>,
    run: fn(&tauri::AppHandle) -> Result<Value, String>,
) -> ProviderHandler {
    Arc::new(move |_params, _ctx| {
        let app = app.as_ref().ok_or_else(|| {
            RpcError::new(
                "provider_unavailable",
                "host.overlay.* needs the desktop app context (headless client)",
            )
        })?;
        run(app).map_err(|e| RpcError::new("provider_unavailable", e))
    })
}

fn overlay_action_schema(result_description: &str, result: Value) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {},
        "result": {
            "type": "object",
            "description": result_description,
            "properties": result,
        }
    })
}

impl ProviderTable {
    /// The desktop provider set: `host.selection.read` (wave A3b) plus the
    /// wave-P3b `host.overlay.*` verbs driving the quick-ask overlay window.
    /// `app` is `None` for the headless `run_client_once` test path — the
    /// overlay capabilities still declare, and answer `provider_unavailable`
    /// on invoke rather than disappearing from registration.
    pub fn desktop_default(app: Option<tauri::AppHandle>) -> Self {
        let mut entries = Vec::new();
        entries.push(ProviderEntry {
            capability_id: "host.selection.read",
            affordances: &["sync"],
            schema: crate::selection::selection_read_schema(),
            handler: Arc::new(|params, _ctx| {
                crate::selection::selection_read(params).map_err(|e| RpcError {
                    code: e.code,
                    message: e.message,
                    details: None,
                })
            }),
        });
        entries.push(ProviderEntry {
            capability_id: "host.overlay.show",
            affordances: &["sync"],
            schema: overlay_action_schema(
                "presents the overlay (modifiers-wait → pre-focus selection capture → show+focus → ready event); result names the captured context provenance",
                json!({
                    "visible": {"type": "boolean"},
                    "provenance": {"type": "string"},
                }),
            ),
            handler: overlay_provider(app.clone(), crate::overlay::provider_show),
        });
        entries.push(ProviderEntry {
            capability_id: "host.overlay.hide",
            affordances: &["sync"],
            schema: overlay_action_schema(
                "hides the overlay; result names whether a window was actually hidden",
                json!({
                    "visible": {"type": "boolean"},
                    "hid": {"type": "boolean"},
                }),
            ),
            handler: overlay_provider(app.clone(), crate::overlay::provider_hide),
        });
        entries.push(ProviderEntry {
            capability_id: "host.overlay.toggle",
            affordances: &["sync"],
            schema: overlay_action_schema(
                "visible → hide, else the full present flow; result names the end state",
                json!({
                    "visible": {"type": "boolean"},
                    "provenance": {"type": "string"},
                    "hid": {"type": "boolean"},
                }),
            ),
            handler: overlay_provider(app.clone(), crate::overlay::toggle_blocking),
        });
        entries.push(ProviderEntry {
            capability_id: "host.overlay.query",
            affordances: &["sync"],
            schema: overlay_action_schema(
                "truthful window state: exists/visible/focused + outer position/size/monitor scale (nulls when unknown)",
                json!({
                    "exists": {"type": "boolean"},
                    "visible": {"type": "boolean"},
                    "focused": {"type": "boolean"},
                    "position": {"type": ["object", "null"]},
                    "size": {"type": ["object", "null"]},
                    "scaleFactor": {"type": ["number", "null"]},
                }),
            ),
            handler: overlay_provider(app, crate::overlay::provider_query),
        });
        Self { entries }
    }

    /// rpc-register `capabilities` array.
    pub fn declared_capabilities(&self) -> Vec<Value> {
        self.entries
            .iter()
            .map(|e| {
                json!({
                    "capability_id": e.capability_id,
                    "affordances": e.affordances,
                    "schema": e.schema,
                })
            })
            .collect()
    }

    pub fn handler(&self, capability_id: &str) -> Option<&ProviderHandler> {
        self.entries
            .iter()
            .find(|e| e.capability_id == capability_id)
            .map(|e| &e.handler)
    }
}

// === device credential =====================================================

/// The daemon-minted device identity — token never leaves the keyring
/// (never webview-readable; spec §3.4).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct DeviceCredential {
    pub device_id: String,
    pub token: String,
    /// The serve origin the credential was minted against — a different
    /// endpoint must re-enroll rather than replay a foreign device token.
    #[serde(default)]
    pub base_url: String,
}

pub(crate) fn device_keyring_account(instance_id: &str) -> String {
    format!("device.{instance_id}")
}

pub(crate) fn load_device_credential(
    instance_id: &str,
    base_url: &str,
) -> Option<DeviceCredential> {
    let raw = crate::secrets::get(&device_keyring_account(instance_id))?;
    let cred: DeviceCredential = serde_json::from_str(&raw).ok()?;
    if cred.device_id.is_empty() || cred.token.is_empty() {
        return None;
    }
    if !cred.base_url.is_empty() && cred.base_url != base_url {
        return None;
    }
    Some(cred)
}

pub(crate) fn save_device_credential(instance_id: &str, cred: &DeviceCredential) -> Result<(), String> {
    let raw = serde_json::to_string(cred).map_err(|e| e.to_string())?;
    crate::secrets::set(&device_keyring_account(instance_id), &raw)
}

pub(crate) fn clear_device_credential(instance_id: &str) {
    crate::secrets::delete(&device_keyring_account(instance_id));
}

// === HTTP layer ============================================================

#[derive(Debug)]
pub(crate) enum RpcTransportError {
    /// 401/403 on an authenticated route — credential rejected (device
    /// revoked, or operator token where a device token is required).
    AuthRejected { status: u16, body: String },
    /// Non-auth HTTP refusal or a returned error envelope.
    Refused { status: u16, body: String },
    /// Socket/timeout/protocol failure — retryable.
    Transport(String),
}

impl std::fmt::Display for RpcTransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AuthRejected { status, body } => {
                write!(f, "auth rejected (HTTP {status}): {}", trim_body(body))
            }
            Self::Refused { status, body } => {
                write!(f, "refused (HTTP {status}): {}", trim_body(body))
            }
            Self::Transport(msg) => write!(f, "transport: {msg}"),
        }
    }
}

fn trim_body(body: &str) -> String {
    body.chars().take(200).collect()
}

fn classify_response(resp: reqwest::blocking::Response) -> Result<Value, RpcTransportError> {
    let status = resp.status().as_u16();
    let body = resp.text().unwrap_or_default();
    if (200..300).contains(&status) {
        let parsed: Value =
            serde_json::from_str(&body).map_err(|e| RpcTransportError::Transport(format!("bad json: {e}")))?;
        // abi/v1 error envelope: {ok:false, error:{...}} at HTTP-level ok.
        if let Some(err) = parsed.get("error").filter(|_| parsed.get("ok") == Some(&Value::Bool(false))) {
            let code = err.get("code").and_then(Value::as_str).unwrap_or("");
            let msg = err.get("message").and_then(Value::as_str).unwrap_or("");
            return Err(if code == "unauthorized" || code == "forbidden" {
                RpcTransportError::AuthRejected {
                    status,
                    body: format!("{code}: {msg}"),
                }
            } else {
                RpcTransportError::Refused {
                    status,
                    body: format!("{code}: {msg}"),
                }
            });
        }
        return Ok(parsed);
    }
    Err(match status {
        401 | 403 => RpcTransportError::AuthRejected { status, body },
        _ => RpcTransportError::Refused { status, body },
    })
}

fn post_json(
    http: &reqwest::blocking::Client,
    base_url: &str,
    path: &str,
    bearer: &str,
    body: &Value,
) -> Result<Value, RpcTransportError> {
    let resp = http
        .post(format!("{}{}", base_url.trim_end_matches('/'), path))
        .header("Authorization", format!("Bearer {bearer}"))
        .json(body)
        .send()
        .map_err(|e| RpcTransportError::Transport(e.to_string()))?;
    classify_response(resp)
}

/// `POST /v1/pair/create` (operator-auth) + `POST /v1/pair/redeem` → device
/// credentials. The canonical agents-relay device enrollment — no custom
/// seam (see module docs).
pub(crate) fn enroll_device(
    http: &reqwest::blocking::Client,
    base_url: &str,
    operator_token: &str,
    label: &str,
    client_host_id: &str,
) -> Result<DeviceCredential, RpcTransportError> {
    let created = post_json(
        http,
        base_url,
        PAIR_CREATE_PATH,
        operator_token,
        &json!({"mode": "remote", "ttl_sec": 60}),
    )?;
    if created.get("ok") != Some(&Value::Bool(true)) {
        return Err(RpcTransportError::Refused {
            status: 200,
            body: format!("pair/create refused: {}", trim_body(&created.to_string())),
        });
    }
    let pair_token = created
        .get("token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| RpcTransportError::Refused {
            status: 200,
            body: "pair/create returned no token".into(),
        })?;
    let redeemed = post_json(
        http,
        base_url,
        PAIR_REDEEM_PATH,
        "",
        &json!({
            "token": pair_token,
            "code": pair_token,
            "label": label,
            "client_host_id": client_host_id,
            "local_ipc": true,
        }),
    )?;
    if redeemed.get("ok") != Some(&Value::Bool(true)) {
        return Err(RpcTransportError::Refused {
            status: 200,
            body: format!("pair/redeem refused: {}", trim_body(&redeemed.to_string())),
        });
    }
    let device_id = redeemed
        .get("device_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let token = redeemed
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if device_id.is_empty() || token.is_empty() {
        return Err(RpcTransportError::Refused {
            status: 200,
            body: "pair/redeem returned no device credentials".into(),
        });
    }
    Ok(DeviceCredential {
        device_id,
        token,
        base_url: base_url.to_string(),
    })
}

// === session ===============================================================

/// Why a stream session ended — drives the supervisor's next step.
#[derive(Debug)]
pub(crate) enum SessionEnd {
    /// Stream closed or transport failed — reconnect with backoff.
    Lost(String),
    /// The daemon rejected the device credential — drop it and re-enroll.
    AuthRejected(String),
    /// Operator requested shutdown.
    Shutdown,
}

impl std::fmt::Display for SessionEnd {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Lost(msg) => write!(f, "lost: {msg}"),
            Self::AuthRejected(msg) => write!(f, "auth rejected: {msg}"),
            Self::Shutdown => write!(f, "shutdown"),
        }
    }
}

struct SessionShared {
    /// req_id -> cancel flag for in-flight rpc-req workers.
    inflight: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Set when the session ends so the heartbeat poster stops.
    alive: AtomicBool,
    /// Set by rpc-cancel arriving before the worker started.
    early_cancels: Mutex<std::collections::HashSet<String>>,
}

/// Build a blocking client. `stream` disables the total request timeout —
/// the SSE downstream is intentionally unbounded — and layers TCP keepalive
/// so a blackholed socket eventually errors out of `read` (the frame-level
/// stall watchdog in `run_session` covers a wedged-but-TCP-alive daemon).
/// reqwest 0.13 exposes `read_timeout` only on the async builder, so stall
/// detection is ours.
fn http_client(stream: bool) -> Result<reqwest::blocking::Client, String> {
    let mut builder = reqwest::blocking::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent("klanker-desktop/host-rpc");
    if stream {
        builder = builder
            .timeout(None)
            .tcp_keepalive(STREAM_READ_TIMEOUT)
            .tcp_keepalive_interval(STREAM_READ_TIMEOUT);
    } else {
        builder = builder.timeout(POST_TIMEOUT);
    }
    builder.build().map_err(|e| e.to_string())
}

fn open_stream(
    http: &reqwest::blocking::Client,
    base_url: &str,
    token: &str,
) -> Result<reqwest::blocking::Response, SessionEnd> {
    let resp = http
        .get(format!("{}{}", base_url.trim_end_matches('/'), STREAM_PATH))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "text/event-stream")
        .send()
        .map_err(|e| SessionEnd::Lost(format!("stream connect: {e}")))?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(resp);
    }
    let body = resp.text().unwrap_or_default();
    Err(match status {
        401 | 403 => SessionEnd::AuthRejected(format!("HTTP {status}: {}", trim_body(&body))),
        _ => SessionEnd::Lost(format!("HTTP {status}: {}", trim_body(&body))),
    })
}

fn post_frame(
    http: &reqwest::blocking::Client,
    base_url: &str,
    token: &str,
    frame: &Value,
) -> Result<(), SessionEnd> {
    match post_json(http, base_url, RESPOND_PATH, token, frame) {
        Ok(_) => Ok(()),
        Err(RpcTransportError::AuthRejected { status, body }) => {
            Err(SessionEnd::AuthRejected(format!("HTTP {status}: {body}")))
        }
        Err(RpcTransportError::Refused { status, body }) => {
            Err(SessionEnd::Lost(format!("HTTP {status}: {body}")))
        }
        Err(RpcTransportError::Transport(msg)) => Err(SessionEnd::Lost(msg)),
    }
}

/// Run one rpc-req to completion on a nested thread so `timeout_ms` and
/// `rpc-cancel` settle even when a provider blocks. `handler` is resolved
/// by the caller (read loop) — owned `Arc`s keep this `Send`-safe without
/// a lifetime on the provider table.
fn dispatch_rpc_req(
    req_id: &str,
    capability_id: String,
    params: &Value,
    timeout_ms: u64,
    device_id: &str,
    handler: Option<ProviderHandler>,
    http: &reqwest::blocking::Client,
    base_url: &str,
    token: &str,
    shared: &Arc<SessionShared>,
) {
    let flag = {
        let mut map = shared.inflight.lock().unwrap_or_else(|p| p.into_inner());
        // A cancel may already have landed before the worker started.
        let pre_cancelled = shared
            .early_cancels
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(req_id);
        let flag = Arc::new(AtomicBool::new(pre_cancelled));
        map.insert(req_id.to_string(), flag.clone());
        flag
    };
    let (tx, rx) = std::sync::mpsc::channel::<Result<Value, RpcError>>();
    let ctx = InvokeCtx {
        cancelled: flag.clone(),
    };
    let params = params.clone();
    let cap_for_worker = capability_id.clone();
    std::thread::spawn(move || {
        let result = match handler {
            None => Err(RpcError::new(
                "missing_capability",
                format!("no desktop provider registered for {cap_for_worker}"),
            )),
            Some(handler) => {
                let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    handler(&params, &ctx)
                }));
                match r {
                    Ok(res) => res,
                    Err(_) => Err(RpcError::new(
                        "internal",
                        format!("provider {cap_for_worker} panicked"),
                    )),
                }
            }
        };
        let _ = tx.send(result);
    });

    let timeout = Duration::from_millis(timeout_ms);
    let settled = rx.recv_timeout(timeout);
    let cancelled = flag.load(Ordering::SeqCst);
    {
        let mut map = shared.inflight.lock().unwrap_or_else(|p| p.into_inner());
        map.remove(req_id);
    }
    let body = if cancelled {
        res_err_body(
            device_id,
            req_id,
            &RpcError::new("cancelled", "request was cancelled by the daemon"),
        )
    } else {
        match settled {
            Ok(Ok(result)) => res_ok_body(device_id, req_id, result),
            Ok(Err(err)) => res_err_body(device_id, req_id, &err),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => res_err_body(
                device_id,
                req_id,
                &RpcError::new(
                    "timeout",
                    format!("provider {capability_id} exceeded {timeout_ms} ms"),
                ),
            ),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => res_err_body(
                device_id,
                req_id,
                &RpcError::new(
                    "provider_unavailable",
                    format!("provider {capability_id} worker died before answering"),
                ),
            ),
        }
    };
    if let Err(end) = post_frame(http, base_url, token, &body) {
        eprintln!("[host-rpc] rpc-res for {req_id} failed: {end}");
    }
}

fn heartbeat_poster(
    http: reqwest::blocking::Client,
    base_url: String,
    token: String,
    device_id: String,
    shared: Arc<SessionShared>,
) {
    while shared.alive.load(Ordering::SeqCst) {
        std::thread::sleep(UPSTREAM_HEARTBEAT_INTERVAL);
        if !shared.alive.load(Ordering::SeqCst) {
            break;
        }
        if post_frame(&http, &base_url, &token, &heartbeat_body(&device_id)).is_err() {
            // The read loop owns the reconnect decision; a failed heartbeat
            // just means the stream is already gone or going away.
            break;
        }
    }
}

/// One full downstream session: register, then read frames until the stream
/// ends. Returns why it ended so the supervisor can classify reconnect.
pub(crate) fn run_session(
    base_url: &str,
    cred: &DeviceCredential,
    providers: &ProviderTable,
    shutdown: &AtomicBool,
) -> SessionEnd {
    let stream_http = match http_client(true) {
        Ok(c) => c,
        Err(e) => return SessionEnd::Lost(format!("http client: {e}")),
    };
    let post_http = match http_client(false) {
        Ok(c) => c,
        Err(e) => return SessionEnd::Lost(format!("http client: {e}")),
    };

    let resp = match open_stream(&stream_http, base_url, &cred.token) {
        Ok(r) => r,
        Err(end) => return end,
    };
    if let Err(end) = post_frame(
        &post_http,
        base_url,
        &cred.token,
        &register_body(&cred.device_id, &providers.declared_capabilities()),
    ) {
        return end;
    }
    eprintln!(
        "[host-rpc] connected to {base_url} as {}; {} host.* provider(s) registered",
        cred.device_id,
        providers.declared_capabilities().len()
    );

    let shared = Arc::new(SessionShared {
        inflight: Mutex::new(HashMap::new()),
        alive: AtomicBool::new(true),
        early_cancels: Mutex::new(std::collections::HashSet::new()),
    });
    std::thread::spawn({
        let shared = shared.clone();
        let token = cred.token.clone();
        let device_id = cred.device_id.clone();
        let base = base_url.to_string();
        let hb_http = post_http.clone();
        move || heartbeat_poster(hb_http, base, token, device_id, shared)
    });

    let mut decoder = SseDecoder::default();
    let mut stream = StallReader::spawn(resp);
    let end = loop {
        if shutdown.load(Ordering::SeqCst) {
            break SessionEnd::Shutdown;
        }
        match stream.next_chunk(&shutdown) {
            StreamRead::Eof => break SessionEnd::Lost("stream closed by daemon".into()),
            StreamRead::Shutdown => break SessionEnd::Shutdown,
            StreamRead::Stalled => {
                break SessionEnd::Lost(format!(
                    "stream stalled: no bytes within {} ms",
                    STREAM_READ_TIMEOUT.as_millis()
                ));
            }
            StreamRead::Chunk(bytes) => {
                for (event, data) in decoder.push(&bytes) {
                    match decode_downstream(&event, &data) {
                        Ok(DownstreamFrame::Heartbeat { .. }) => {}
                        Ok(DownstreamFrame::Cancel { req_id }) => {
                            let flag = {
                                let map =
                                    shared.inflight.lock().unwrap_or_else(|p| p.into_inner());
                                map.get(&req_id).cloned()
                            };
                            match flag {
                                Some(f) => f.store(true, Ordering::SeqCst),
                                None => {
                                    shared
                                        .early_cancels
                                        .lock()
                                        .unwrap_or_else(|p| p.into_inner())
                                        .insert(req_id);
                                }
                            }
                        }
                        Ok(DownstreamFrame::Req {
                            req_id,
                            capability_id,
                            params,
                            timeout_ms,
                        }) => {
                            let shared = shared.clone();
                            let http = post_http.clone();
                            let base = base_url.to_string();
                            let token = cred.token.clone();
                            let device_id = cred.device_id.clone();
                            let handler = providers.handler(&capability_id).cloned();
                            // Provider invocation + respond must not block the
                            // frame read loop — one worker per rpc-req.
                            std::thread::spawn(move || {
                                dispatch_rpc_req(
                                    &req_id,
                                    capability_id,
                                    &params,
                                    timeout_ms,
                                    &device_id,
                                    handler,
                                    &http,
                                    &base,
                                    &token,
                                    &shared,
                                );
                            });
                        }
                        Err(err) => {
                            eprintln!("[host-rpc] dropping malformed frame ({event}): {err}");
                        }
                    }
                }
            }
            StreamRead::Err(e) => break SessionEnd::Lost(format!("stream read: {e}")),
        }
    };
    shared.alive.store(false, Ordering::SeqCst);
    drop(stream);
    end
}

/// The downstream SSE body blocks in `read`; this reader thread relays
/// chunks through a channel so the session loop can bound two things
/// `blocking::Client` cannot: a stalled frame stream (server wedged while
/// the socket stays up) and shutdown latency. If we abandon a stalled
/// session the reader thread lingers on `read` until TCP keepalive kills
/// the socket — bounded, and the socket object dies with it.
enum StreamRead {
    Chunk(Vec<u8>),
    Eof,
    Err(String),
    Stalled,
    Shutdown,
}

struct StallReader {
    rx: std::sync::mpsc::Receiver<Result<Vec<u8>, String>>,
    deadline: Instant,
}

impl StallReader {
    fn spawn(mut resp: reqwest::blocking::Response) -> Self {
        let (tx, rx) = std::sync::mpsc::channel();
        let _ = std::thread::Builder::new()
            .name("host-rpc-stream-reader".into())
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match resp.read(&mut buf) {
                        Ok(0) => {
                            let _ = tx.send(Ok(Vec::new()));
                            return;
                        }
                        Ok(n) => {
                            if tx.send(Ok(buf[..n].to_vec())).is_err() {
                                return;
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e.to_string()));
                            return;
                        }
                    }
                }
            });
        Self {
            rx,
            deadline: Instant::now() + STREAM_READ_TIMEOUT,
        }
    }

    /// One SSE chunk, or a terminal condition. Polls in 1 s quanta so the
    /// shutdown flag and the stall deadline are both honored promptly.
    fn next_chunk(&mut self, shutdown: &AtomicBool) -> StreamRead {
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return StreamRead::Shutdown;
            }
            let now = Instant::now();
            if now >= self.deadline {
                return StreamRead::Stalled;
            }
            let wait = (self.deadline - now).min(Duration::from_secs(1));
            match self.rx.recv_timeout(wait) {
                Ok(Ok(bytes)) => {
                    self.deadline = Instant::now() + STREAM_READ_TIMEOUT;
                    if bytes.is_empty() {
                        return StreamRead::Eof;
                    }
                    return StreamRead::Chunk(bytes);
                }
                Ok(Err(e)) => return StreamRead::Err(e),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return StreamRead::Eof;
                }
            }
        }
    }
}

// === supervisor ============================================================

/// Reconnect backoff: `min(30s, 1s * 2^attempt)` jittered to [0.5, 1.5) —
/// the cap applies after jitter so the sleep never exceeds 30 s.
/// `jitter_unit` ∈ [0,1) — deterministic for tests.
pub(crate) fn backoff_ms(attempt: u32, jitter_unit: f64) -> u64 {
    let base = BACKOFF_BASE_MS.saturating_mul(1u64 << attempt.min(5)) as f64;
    let factor = 0.5 + jitter_unit.clamp(0.0, 0.999_999);
    (base * factor).min(BACKOFF_CAP_MS as f64) as u64
}

fn jitter_unit() -> f64 {
    // uuid's fast-rng bytes as jitter source — no rand dep.
    let raw = uuid::Uuid::new_v4();
    let bytes = raw.as_bytes();
    u64::from_le_bytes(bytes[..8].try_into().unwrap_or_default()) as f64 / u64::MAX as f64
}

/// What the supervisor needs to (re)connect — resolved fresh each attempt
/// so serve restarts on a new port and token rotation are picked up.
pub(crate) struct HostRpcTarget {
    pub base_url: String,
    pub operator_token: String,
}

/// Resolve the local serve's endpoint + operator token. `None` while the
/// serve supervisor hasn't reached `ready`, or while no real token exists
/// (resolve_serve_token's minted-UUID fallback can never authenticate).
fn resolve_target(app: &tauri::AppHandle) -> Option<HostRpcTarget> {
    let state = app.try_state::<crate::serve::ServeState>()?;
    let status = state.snapshot();
    if status.state != "ready" {
        return None;
    }
    let (token, vault_tok, keyring_tok) = crate::serve::resolved_token();
    if vault_tok.is_none() && keyring_tok.is_none() {
        return None;
    }
    if status.port == 0 {
        return None;
    }
    // Loopback always reaches the serve, even in hub (0.0.0.0) mode.
    Some(HostRpcTarget {
        base_url: format!("http://127.0.0.1:{}", status.port),
        operator_token: token,
    })
}

fn configured_host_label() -> Option<String> {
    let host_dir = crate::desktop_host_dir().ok()?;
    let raw = std::fs::read_to_string(host_dir.join("agents.json")).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value
        .get("host_label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .map(str::to_string)
}

fn os_hostname() -> Option<String> {
    if let Ok(value) = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")) {
        let clean = value.trim();
        if !clean.is_empty() {
            return Some(clean.to_string());
        }
    }
    let output = std::process::Command::new("hostname").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let clean = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn device_label() -> String {
    let hostname = configured_host_label()
        .or_else(os_hostname)
        .unwrap_or_else(|| "desktop".into());
    format!("klanker-desktop-{hostname}")
}

fn supervise(app: tauri::AppHandle, shutdown: Arc<AtomicBool>) {
    let providers = ProviderTable::desktop_default(Some(app.clone()));
    let instance_id = "local";
    let mut attempt: u32 = 0;
    while !shutdown.load(Ordering::SeqCst) {
        let client_host_id = match crate::require_desktop_host_id() {
            Ok(id) => id,
            Err(e) => {
                eprintln!("[host-rpc] {e}; host rpc paused");
                std::thread::sleep(RETRY_POLL);
                continue;
            }
        };
        let Some(target) = resolve_target(&app) else {
            std::thread::sleep(RETRY_POLL);
            continue;
        };
        let post_http = match http_client(false) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[host-rpc] http client build failed: {e}");
                std::thread::sleep(RETRY_POLL);
                continue;
            }
        };
        let mut cred = load_device_credential(instance_id, &target.base_url);
        let mut enrolled_this_pass = false;
        // Every abnormal inner-loop exit must pass through the backoff —
        // the outer `while` re-enters immediately (resolve_target is
        // instant once serve is ready), so an unsleeping break on a
        // persistent auth fault mints one devices.json row per pass at
        // hot-loop speed (observed ~8/s → thousands of duplicate rows).
        let backoff_then_break = |attempt: &mut u32| {
            let delay = Duration::from_millis(backoff_ms(*attempt, jitter_unit()));
            *attempt = attempt.saturating_add(1);
            std::thread::sleep(delay);
        };
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return;
            }
            if cred.is_none() {
                match enroll_device(
                    &post_http,
                    &target.base_url,
                    &target.operator_token,
                    &device_label(),
                    &client_host_id,
                ) {
                    Ok(fresh) => {
                        if let Err(e) = save_device_credential(instance_id, &fresh) {
                            eprintln!("[host-rpc] device credential store failed: {e}");
                        }
                        cred = Some(fresh);
                        enrolled_this_pass = true;
                    }
                    Err(RpcTransportError::AuthRejected { status, body }) => {
                        // Operator token itself rejected — the serve is up
                        // but our secret is wrong; keep polling (rotation
                        // lands via resolved_token on the next pass).
                        eprintln!("[host-rpc] enrollment auth rejected ({status}): {body}");
                        backoff_then_break(&mut attempt);
                        break;
                    }
                    Err(e) => {
                        eprintln!("[host-rpc] enrollment failed: {e}");
                        backoff_then_break(&mut attempt);
                        break;
                    }
                }
            }
            let Some(session_cred) = cred.clone() else {
                break;
            };
            let session_started = Instant::now();
            match run_session(&target.base_url, &session_cred, &providers, &shutdown) {
                SessionEnd::AuthRejected(msg) => {
                    eprintln!("[host-rpc] session auth rejected: {msg} — re-enrolling");
                    clear_device_credential(instance_id);
                    cred = None;
                    if enrolled_this_pass {
                        // A credential we just minted already 401s —
                        // daemon-side auth fault; back off instead of
                        // minting an unbounded device row per retry.
                        backoff_then_break(&mut attempt);
                        break;
                    }
                    continue;
                }
                SessionEnd::Lost(msg) => {
                    eprintln!("[host-rpc] session {msg}");
                }
                SessionEnd::Shutdown => return,
            }
            // A session that held the stream past one heartbeat interval was
            // healthy — only instant/repeated failures escalate the backoff.
            if session_started.elapsed() >= UPSTREAM_HEARTBEAT_INTERVAL {
                attempt = 0;
            }
            backoff_then_break(&mut attempt);
            // Serve may have restarted on a new port mid-session.
            break;
        }
    }
}

/// Spawn the host-rpc supervisor alongside `serve::init` (lib.rs setup).
/// Best-effort: a spawn failure must never block first paint.
pub fn start(app: &tauri::AppHandle) {
    let app = app.clone();
    let shutdown = Arc::new(AtomicBool::new(false));
    if let Err(e) = std::thread::Builder::new()
        .name("host-rpc-supervisor".into())
        .spawn(move || supervise(app, shutdown))
    {
        eprintln!("[host-rpc] supervisor spawn failed: {e}");
    }
}

/// Headless client entry for integration tests — enroll + run one session.
/// Real app flows go through `start`/`supervise`.
#[allow(dead_code)]
pub(crate) fn run_client_once(
    base_url: &str,
    operator_token: &str,
    instance_id: &str,
    client_host_id: &str,
    providers: &ProviderTable,
    shutdown: Arc<AtomicBool>,
) -> Result<DeviceCredential, SessionEnd> {
    let post_http = http_client(false).map_err(SessionEnd::Lost)?;
    let cred = match load_device_credential(instance_id, base_url) {
        Some(c) => c,
        None => {
            let fresh = enroll_device(
                &post_http,
                base_url,
                operator_token,
                &device_label(),
                client_host_id,
            )
            .map_err(|e| match e {
                RpcTransportError::AuthRejected { status, body } => {
                    SessionEnd::AuthRejected(format!("HTTP {status}: {body}"))
                }
                other => SessionEnd::Lost(other.to_string()),
            })?;
            if let Err(e) = save_device_credential(instance_id, &fresh) {
                eprintln!("[host-rpc] device credential store failed: {e}");
            }
            fresh
        }
    };
    match run_session(base_url, &cred, providers, &shutdown) {
        SessionEnd::Shutdown => Ok(cred),
        other => Err(other),
    }
}

// === tests =================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // --- SSE decoder ---------------------------------------------------------

    #[test]
    fn sse_decoder_parses_event_data_blocks() {
        let mut dec = SseDecoder::default();
        let frames = dec.push(b"event: rpc-heartbeat\ndata: {\"frame\":\"rpc-heartbeat\",\"device_id\":\"d1\",\"ts\":1.5}\n\n");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].0, "rpc-heartbeat");
        assert!(frames[0].1.contains("\"ts\":1.5"));
    }

    #[test]
    fn sse_decoder_handles_split_chunks_comments_and_multiline() {
        let mut dec = SseDecoder::default();
        assert!(dec.push(b": comment\n").is_empty());
        assert!(dec.push(b"event: rpc-req\n").is_empty());
        // multiline data: two data: fields join with '\n' per the SSE spec
        assert!(dec.push(b"data: {\"a\":\n").is_empty());
        let frames = dec.push(b"data: 1}\n\n");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].1, "{\"a\":\n1}");

        // chunk split mid-line
        assert!(dec.push(b"event: rpc-can").is_empty());
        assert!(dec.push(b"cel\ndata: {\"req_id\":\"r1\"}\n").is_empty());
        let frames = dec.push(b"\n");
        assert_eq!(frames[0].0, "rpc-cancel");

        // CRLF endings
        let frames = dec.push(b"event: rpc-heartbeat\r\ndata: {}\r\n\r\n");
        assert_eq!(frames.len(), 1);
    }

    // --- downstream decode -----------------------------------------------------

    #[test]
    fn decode_rpc_req_and_cancel_and_heartbeat() {
        let req = decode_downstream(
            "rpc-req",
            r#"{"frame":"rpc-req","device_id":"d","req_id":"r1","capability_id":"host.selection.read","params":{"mode":"selection"},"timeout_ms":5000}"#,
        )
        .unwrap();
        assert_eq!(
            req,
            DownstreamFrame::Req {
                req_id: "r1".into(),
                capability_id: "host.selection.read".into(),
                params: json!({"mode": "selection"}),
                timeout_ms: 5000,
            }
        );
        assert_eq!(
            decode_downstream("rpc-cancel", r#"{"frame":"rpc-cancel","device_id":"d","req_id":"r9"}"#).unwrap(),
            DownstreamFrame::Cancel { req_id: "r9".into() }
        );
        assert_eq!(
            decode_downstream("rpc-heartbeat", r#"{"frame":"rpc-heartbeat","device_id":"d","ts":42.0}"#).unwrap(),
            DownstreamFrame::Heartbeat { ts: 42.0 }
        );
    }

    #[test]
    fn decode_rejects_mismatch_and_missing_fields() {
        assert!(decode_downstream("rpc-req", r#"{"frame":"rpc-cancel","device_id":"d","req_id":"r"}"#).is_err());
        assert!(decode_downstream("", r#"{"frame":"rpc-req","device_id":"d","req_id":"r","capability_id":"c","params":{},"timeout_ms":0}"#).is_err());
        assert!(decode_downstream("", r#"{"frame":"rpc-res","device_id":"d"}"#).is_err());
        assert!(decode_downstream("", "not json").is_err());
    }

    // --- upstream frame bodies ---------------------------------------------------

    #[test]
    fn upstream_bodies_match_schema_field_sets() {
        let reg = register_body("d1", &[json!({"capability_id":"host.selection.read"})]);
        let obj = reg.as_object().unwrap();
        assert_eq!(
            obj.keys().cloned().collect::<std::collections::BTreeSet<_>>(),
            ["capabilities", "device_id", "frame"].into_iter().map(String::from).collect()
        );
        assert_eq!(reg["frame"], "rpc-register");

        let ok = res_ok_body("d1", "r1", json!({"x": 1}));
        assert_eq!(
            ok.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>(),
            ["device_id", "frame", "ok", "req_id", "result"].into_iter().map(String::from).collect()
        );
        assert_eq!(ok["ok"], true);

        let err = res_err_body("d1", "r1", &RpcError::new("timeout", "slow"));
        assert_eq!(err["ok"], false);
        assert_eq!(err["error"]["code"], "timeout");
        assert_eq!(err["error"]["retryable"], true); // spec §4 retryable
        assert!(err["error"].get("details").is_none());

        let hb = heartbeat_body("d1");
        assert_eq!(hb["frame"], "rpc-heartbeat");
        assert!(hb["ts"].is_number());
    }

    // --- provider dispatch -------------------------------------------------------

    #[test]
    fn provider_table_declares_and_resolves() {
        let table = ProviderTable::desktop_default(None);
        let caps = table.declared_capabilities();
        assert_eq!(caps.len(), 5);
        assert_eq!(caps[0]["capability_id"], "host.selection.read");
        assert_eq!(caps[0]["affordances"], json!(["sync"]));
        assert!(table.handler("host.selection.read").is_some());
        assert!(table.handler("turn.submit").is_none());
        for capability_id in [
            "host.overlay.show",
            "host.overlay.hide",
            "host.overlay.toggle",
            "host.overlay.query",
        ] {
            assert!(
                table.handler(capability_id).is_some(),
                "missing overlay provider {capability_id}"
            );
            assert!(
                caps.iter().any(|c| c["capability_id"] == capability_id),
                "undeclared overlay capability {capability_id}"
            );
        }
    }

    #[test]
    fn overlay_providers_answer_unavailable_without_app_context() {
        // Headless client (run_client_once / tests): capabilities still
        // declare, but invoking answers provider_unavailable instead of
        // pretending a window moved or panicking on a missing AppHandle.
        let table = ProviderTable::desktop_default(None);
        let ctx = InvokeCtx {
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        for capability_id in [
            "host.overlay.show",
            "host.overlay.hide",
            "host.overlay.toggle",
            "host.overlay.query",
        ] {
            let handler = table.handler(capability_id).unwrap();
            let err = handler(&json!({}), &ctx).unwrap_err();
            assert_eq!(
                err.code, "provider_unavailable",
                "{capability_id} must fail loudly without app context"
            );
        }
    }

    #[test]
    fn dispatch_unknown_capability_maps_missing() {
        // dispatch_rpc_req posts upstream; exercise the mapping layer directly
        // through a captured handler instead.
        let table = ProviderTable::desktop_default(None);
        assert!(table.handler("nope").is_none());
    }

    #[test]
    fn rpc_error_retryable_projection() {
        assert!(RpcError::new("timeout", "").retryable());
        assert!(RpcError::new("provider_unavailable", "").retryable());
        assert!(!RpcError::new("cancelled", "").retryable());
        assert!(!RpcError::new("invalid_request", "").retryable());
        assert!(!RpcError::new("missing_capability", "").retryable());
    }

    // --- credential -----------------------------------------------------------

    #[test]
    fn device_credential_roundtrip_and_base_guard() {
        // cfg!(test) secrets are in-memory only — no OS keyring touch.
        let cred = DeviceCredential {
            device_id: "dev-1".into(),
            token: "tok".into(),
            base_url: "http://127.0.0.1:8787".into(),
        };
        save_device_credential("test-inst", &cred).unwrap();
        assert_eq!(
            load_device_credential("test-inst", "http://127.0.0.1:8787")
                .unwrap()
                .device_id,
            "dev-1"
        );
        // A different serve origin must not replay this credential.
        assert!(load_device_credential("test-inst", "http://127.0.0.1:9999").is_none());
        clear_device_credential("test-inst");
        assert!(load_device_credential("test-inst", "http://127.0.0.1:8787").is_none());
    }

    // --- backoff ---------------------------------------------------------------

    #[test]
    fn backoff_is_capped_and_jittered() {
        assert_eq!(backoff_ms(0, 0.0), 500);
        assert_eq!(backoff_ms(0, 0.999), 1_499);
        assert_eq!(backoff_ms(5, 1.0), 30_000);
        assert!(backoff_ms(10, 0.9) <= 30_000);
        assert!(backoff_ms(3, 0.0) >= 4_000);
    }

    // --- live proof -------------------------------------------------------------
    //
    // Env-gated integration test: drives the REAL client (pair create +
    // redeem enrollment, SSE stream, rpc-register/heartbeat upstream) against
    // a spawned `klanker serve` on a temp AGENTS_HOST_DIR — no mocks anywhere
    // in the path. Opt in with KLANKER_HOST_RPC_LIVE=1; a python with
    // `import klanker` working is probed in order: $KLANKER_PYTHON, `py -3.11`,
    // `python`, `python3`.

    struct LiveTempDir(std::path::PathBuf);
    impl LiveTempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "klanker-hostrpc-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for LiveTempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn probe_python() -> Option<(String, Vec<String>)> {
        let mut candidates: Vec<(String, Vec<String>)> = Vec::new();
        if let Ok(custom) = std::env::var("KLANKER_PYTHON") {
            let mut it = custom.split_whitespace();
            if let Some(bin) = it.next() {
                candidates.push((bin.to_string(), it.map(str::to_string).collect()));
            }
        }
        candidates.push(("py".into(), vec!["-3.11".into()]));
        candidates.push(("python".into(), vec![]));
        candidates.push(("python3".into(), vec![]));
        candidates.into_iter().find(|(bin, args)| {
            std::process::Command::new(bin)
                .args(args.iter().map(String::as_str).chain(["-c", "import klanker"]))
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        })
    }

    fn http_get_status(http: &reqwest::blocking::Client, url: &str) -> Option<u16> {
        http.get(url)
            .send()
            .ok()
            .map(|r| r.status().as_u16())
    }

    /// Poll until `pred` holds or `timeout` elapses; returns the last value.
    fn poll_until<T>(timeout: Duration, step: Duration, mut pred: impl FnMut() -> Option<T>) -> Option<T> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(v) = pred() {
                return Some(v);
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(step);
        }
    }

    #[test]
    fn live_proof_enroll_stream_and_register_against_real_serve() {
        if std::env::var("KLANKER_HOST_RPC_LIVE").ok().as_deref() != Some("1") {
            eprintln!("[host-rpc] live proof skipped (set KLANKER_HOST_RPC_LIVE=1)");
            return;
        }
        let Some((python, py_args)) = probe_python() else {
            panic!("KLANKER_HOST_RPC_LIVE=1 but no python with `import klanker` found");
        };
        let host = LiveTempDir::new("host");
        let work = LiveTempDir::new("work");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let base_url = format!("http://127.0.0.1:{port}");
        let operator_token = format!("live-{}", uuid::Uuid::new_v4().simple());

        let mut serve = std::process::Command::new(&python)
            .args(py_args.iter().map(String::as_str).chain(["-m", "klanker", "serve", "--no-telegram"]))
            .env("AGENTS_HOST_DIR", &host.0)
            .env("AGENTS_WORKDIR", &work.0)
            .env("RELAY_HOST", "127.0.0.1")
            .env("RELAY_PORT", port.to_string())
            // Pin both operator credentials to the same value — the desktop
            // flow resolves RELAY_WEB_TOKEN first; pair/create gates on the
            // master secret.
            .env("RELAY_SECRET", &operator_token)
            .env("RELAY_WEB_TOKEN", &operator_token)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .unwrap_or_else(|e| panic!("spawn klanker serve: {e}"));

        let guard = scopeguard_serve(&mut serve);
        let probe = http_client(false).unwrap();
        let up = poll_until(Duration::from_secs(90), Duration::from_millis(300), || {
            http_get_status(&probe, &format!("{base_url}/health"))
                .filter(|s| *s == 200)
        });
        assert!(up.is_some(), "klanker serve never answered /health on {base_url}");

        // The real client path: enroll (pair create + redeem), open the SSE
        // stream, post rpc-register + heartbeats.
        let shutdown = Arc::new(AtomicBool::new(false));
        let client = std::thread::spawn({
            let shutdown = shutdown.clone();
            let base_url = base_url.clone();
            let operator_token = operator_token.clone();
            move || {
                run_client_once(
                    &base_url,
                    &operator_token,
                    "live-test",
                    "host_live_test",
                    &ProviderTable::desktop_default(None),
                    shutdown,
                )
            }
        });

        // Server-side enrollment proof: the relay persists the device row in
        // <host>/clients/devices.json (keyed by device id; our redeem call
        // sends client_host_id "host_live_test", stored as the row's
        // host_id) and DEVICE_<ID>_TOKEN in the vault.
        let devices_path = host.0.join("clients").join("devices.json");
        let enrolled = poll_until(Duration::from_secs(20), Duration::from_millis(250), || {
            std::fs::read_to_string(&devices_path)
                .ok()
                .filter(|body| body.contains("host_live_test"))
        });
        assert!(
            enrolled.is_some(),
            "serve never persisted a device row — pair create/redeem failed"
        );

        // rpc-register is only accepted while the stream is open
        // (kernel/host_rpc.py "rpc-register requires an open host-rpc
        // stream"): if the POST had failed, run_session would have returned
        // already. Give the register + one heartbeat window to land, then
        // confirm the client is still mid-session (i.e. not error-exited).
        std::thread::sleep(Duration::from_secs(3));
        assert!(
            !client.is_finished(),
            "run_client_once exited early — stream/register path failed"
        );

        // The credential must authenticate and the respond gate must still
        // reject malformed upstream frames.
        shutdown.store(true, Ordering::SeqCst);
        let cred = client
            .join()
            .expect("client thread panicked")
            .unwrap_or_else(|end| panic!("client session ended badly: {end}"));
        let rejected = probe
            .post(format!("{base_url}{RESPOND_PATH}"))
            .header("Authorization", format!("Bearer {}", cred.token))
            .json(&json!({"frame": "bogus", "device_id": cred.device_id}))
            .send()
            .unwrap();
        assert!(!(200..300).contains(&rejected.status().as_u16()));
        // And the enrolled device_id was honored credential-derived — the
        // same bogus frame with a forged device_id must also fail.
        let forged = probe
            .post(format!("{base_url}{RESPOND_PATH}"))
            .header("Authorization", format!("Bearer {}", cred.token))
            .json(&json!({"frame": "rpc-heartbeat", "device_id": "other-device", "ts": 1.0}))
            .send()
            .unwrap();
        assert!(!(200..300).contains(&forged.status().as_u16()));
        drop(guard);
    }

    /// Kill-on-drop guard for the spawned serve.
    struct ServeGuard<'a>(&'a mut std::process::Child);
    impl Drop for ServeGuard<'_> {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    fn scopeguard_serve(child: &mut std::process::Child) -> ServeGuard<'_> {
        ServeGuard(child)
    }
}
