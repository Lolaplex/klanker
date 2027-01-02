import { randomUuid } from "../lib/uuid.ts";
import { noteServerFace, parseLook, parsePicture, type BlockLook, type PersonaPicture } from "../activity/appearance.ts";
import type { PersonaRow } from "../components/KlankerList";
import type { SetupAnswers, SetupRailGroup, StartAnswers, StartRecord } from "../onboarding.ts";
import type {
  ArchivedPersonaRow,
  ArchivedSessionRow,
  ArchivedSpecialistRow,
  ArtifactRef,
  ArchivedWorkspaceRow,
  DesktopBootstrap,
  DesktopSettings,
  DiscoveredPeer,
  HostInfo,
  HubConnectResult,
  HubDevice,
  HubLease,
  InboxTask,
  HubLink,
  HubLinksState,
  JobRow,
  KlankerInstance,
  MemberProfileCard,
  ModelPick,
  ResolvedModelPick,
  ExecutionOptions,
  NotificationChannel,
  NotificationChannelStatusEntry,
  NotificationHostMeta,
  NotificationItem,
  NotificationPrefs,
  NotificationSettingsBundle,
  OwnerDeviceFleet,
  OwnerDeviceRow,
  PairCreateResult,
  PendingApproval,
  ProcessStatus,
  AgentCommand,
  ProviderRow,
  RelayCapabilities,
  RelayEvent,
  PlannedRow,
  SessionEvent,
  SessionListRow,
  WsRepoPatch,
  SessionHostSwitch,
  StoreListResult,
  StorePaneResult,
  SyncStatus,
  TracePage,
  TeamManifest,
  UserMemoryFile,
  UserPlaneProfile,
  UserSyncPatch,
  WorkspaceAdoptResult,
  WorkspaceMemberProfile,
  WorkspaceHost,
  WorkspaceHosts,
  WorkspacePolicyPatch,
  WorkspaceRow,
  WsInbox,
  WsInboxPersona,
} from "../types/klanker";
import { parseStoreListResponse } from "../relayEvents.ts";
import { humanSize, normalizeArtifactList, normalizeArtifactRef, safeArtifactPath } from "../artifacts.ts";
import { t } from "../i18n.ts";
import { INLINE_BYTES, UploadError, type SentAttachment } from "../pickedFile.ts";
import { incompatibleRelayDetail } from "../relayCompat.ts";
import { remoteMountId } from "../hostPicker.ts";
import { normalizeWorkspaceHosts } from "../executionTargets.ts";
import { mergeHiddenProviders, readHiddenProviders, setLocalProviderEnvActive, writeHiddenProviders } from "./providerCatalog.ts";
import { normalizeNotificationItem, normalizeNotificationPrefs } from "../notifications.ts";
import type { MainClientProfile } from "../mainClient.ts";
import { cleanExecutionOptions } from "./turnMode.ts";

const DEFAULT_SETTINGS: DesktopSettings = { workspace: "", autostart: false, hub_mode: false };

const LS_INSTANCES = "klanker.instances";
const LS_INSTANCES_MIGRATED = "klanker.instances_migrated";
const LS_SETTINGS = "klanker.settings";
const LS_IMPORTED = "klanker.legacy_imported";
const LS_ACTIVE = "klanker.active";

/** "" means same origin — the dashboard is served by the relay itself.
 *  `via: "relay"` instances mount through the relay's authenticated proxy. */
/** Live port of the desktop-managed serve — updated from serve_status.
 *  A restart spawns on a fresh port when the default is held by a foreign
 *  process, so the hardcoded registry URL cannot be trusted. */
let localServePort = 8787;

/** Loopback base URL for the managed local relay on its live port. */
export function localRelayBaseUrl(port: number = localServePort): string {
  return `http://127.0.0.1:${port}`;
}

/** Update the managed-serve port (serve_status poll / klanker:serve-state). */
export function setLocalServePort(port: number): void {
  if (port > 0) localServePort = port;
}

const LS_HOST_ID = "klanker.host_id";
const LS_SERVE_PORTS = "klanker.serve_ports";

function storedPorts(): number[] {
  try {
    const raw = localStorage.getItem(LS_SERVE_PORTS);
    const list = raw ? (JSON.parse(raw) as unknown[]) : [];
    return list.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

function rememberServePort(port: number): void {
  if (port <= 0) return;
  const list = [port, ...storedPorts().filter((p) => p !== port)].slice(0, 5);
  try {
    localStorage.setItem(LS_SERVE_PORTS, JSON.stringify(list));
  } catch {}
}

export function pinnedHostId(): string {
  try {
    return (localStorage.getItem(LS_HOST_ID) || "").trim();
  } catch {
    return "";
  }
}

function pinHostId(hostId: string): void {
  try {
    localStorage.setItem(LS_HOST_ID, hostId.trim());
  } catch {}
}

async function fetchHealth(port: number, timeoutMs = 2500): Promise<{ host_id: string } | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(localRelayBaseUrl(port) + "/health", { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const data = (await res.json()) as { host_id?: string };
    return { host_id: String(data.host_id || "") };
  } catch {
    return null;
  }
}

/** Ensure localServePort points at a serve of OUR host, never a foreign one.
 *
 * A stale or foreign serve on the last-known port (e.g. a leaked test serve
 * with a different host) must not be adopted — we repoint to whichever
 * candidate port answers /health with the pinned host_id. The pin is only
 * set once the loopback bearer actually authenticates, so a foreign serve
 * can never seed the pin. No UI, no user step: silent self-heal. */
export async function ensureLocalServePort(): Promise<number | null> {
  // A browser never has a managed serve to discover: the web local instance
  // is the serving relay itself (same origin). Probing loopback ports from
  // a VPS-served page is pure connection-refused spam — refuse outright.
  if (!caps.spawn) return null;
  const pinned = pinnedHostId();
  const secret = secretCache.get("relay.local") || "";

  const authOk = async (port: number): Promise<boolean> => {
    if (!secret) return false;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(`${localRelayBaseUrl(port)}/v1/auth/status`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: ctrl.signal,
      });
      clearTimeout(t);
      return res.ok;
    } catch {
      return false;
    }
  };

  const matches = async (port: number): Promise<boolean> => {
    const h = await fetchHealth(port);
    if (!h) return false;
    if (pinned) return h.host_id === pinned;
    return authOk(port);
  };

  if (await matches(localServePort)) {
    if (!pinned) {
      const h = await fetchHealth(localServePort);
      if (h?.host_id) pinHostId(h.host_id);
    }
    rememberServePort(localServePort);
    return localServePort;
  }

  const candidates: number[] = [];
  if (caps.spawn) {
    try {
      const st = await api.serveStatus();
      if (st.port) candidates.push(st.port);
    } catch {}
  }
  candidates.push(localServePort, ...storedPorts(), 8787);

  for (const port of [...new Set(candidates)]) {
    if (port === localServePort) continue;
    if (await matches(port)) {
      localServePort = port;
      if (!pinned) {
        const h = await fetchHealth(port);
        if (h?.host_id) pinHostId(h.host_id);
      }
      rememberServePort(port);
      return port;
    }
  }
  return null;
}

/** via relay OR via hub channel — both ride the serving relay's
 *  /v1/remote/<id> mount; the remote secret lives server-side. */
export const isMounted = (inst: KlankerInstance): boolean =>
  inst.via === "relay" || inst.via === "channel";

const base = (inst: KlankerInstance): string =>
  isMounted(inst)
    ? `${caps.spawn ? localRelayBaseUrl() : ""}/v1/remote/${encodeURIComponent(inst.id)}`
    : inst.kind === "local" && caps.spawn
      ? `http://127.0.0.1:${localServePort}`
      : (inst.endpoint?.base_url || inst.base_url || "").replace(/\/+$/, "");

/** Where the files of a plugin window come from. A mount forwards `/v1/*` only,
 *  so a mounted device's plugin opens from the copy on the serving relay. */
export const pluginFilesBase = (inst: KlankerInstance): string =>
  isMounted(inst) ? (caps.spawn ? localRelayBaseUrl() : "") : base(inst);

function headers(inst: KlankerInstance, json = false): Record<string, string> {
  const h: Record<string, string> = {};
  const secret = (inst.secret || "").trim();
  // Mounted remotes: the relay injects the bearer — the client holds none.
  // Desktop still authenticates to its LOCAL relay for /v1/remote/* calls.
  if (isMounted(inst)) {
    if (caps.spawn) {
      const local = secretCache.get("relay.local");
      if (local) h["Authorization"] = `Bearer ${local}`;
    }
  } else if (secret) {
    h["Authorization"] = `Bearer ${secret}`;
  }
  if (json) h["Content-Type"] = "application/json";
  return h;
}

/** In-memory secret cache: a token minted at spawn is usable before it hits
 *  the keyring read path, and survives listKlankers() rebuilds. Keyed by
 *  keyring account, not instance id. */
const secretCache = new Map<string, string>();

export function rememberSecret(account: string, secret: string): void {
  if (secret) secretCache.set(account, secret);
}

/** Keyring account for an instance's relay secret. Remote instances key off
 *  the endpoint host — renames, slug changes and re-adding the same server
 *  under a new name can never orphan the stored token. Local/managed serves
 *  key off the instance id (`relay.local`), matching serve.rs. */
export function secretAccount(inst: KlankerInstance): string {
  const base = inst.endpoint?.base_url || inst.base_url || "";
  if (inst.kind === "local" || !base) return `relay.${inst.id}`;
  try {
    return `relay.${new URL(base).host}`;
  } catch {
    return `relay.${inst.id}`;
  }
}

/** Pull a keyring secret into inst.secret. Called lazily — the local
 *  serve's token is only minted at spawn, after instances were loaded. */
export async function hydrateSecret(inst: KlankerInstance, force = false): Promise<void> {
  if (!caps.keyring) return;
  // Relay-mounted remotes need the local relay's own token on Desktop.
  if (isMounted(inst)) {
    if (!caps.spawn) return;
    const local = secretCache.get("relay.local");
    if (local) {
      inst.secret = local;
      inst.has_secret = true;
    }
    return;
  }
  if (!force && inst.secret) return;
  const account = secretAccount(inst);
  const cached = secretCache.get(account);
  inst.secret = cached || undefined;
  try {
    // abi/v1 §3.4: the webview can never read keyring values — presence +
    // Rust-side legacy-account migration is all secret_status exposes.
    const present = await invoke<boolean>("secret_status", {
      account,
      legacyAccount: account !== `relay.${inst.id}` ? `relay.${inst.id}` : null,
    });
    inst.has_secret = present || !!inst.secret;
  } catch {
    inst.has_secret = !!inst.secret;
  }
}

/** Fired when a same-origin call answers 401 in a browser context: the
 *  session cookie is dead and the UI must drop back to the AuthGate.
 *  Registered by useInstances; desktop never uses it (bearer secrets, not
 *  cookies). */
let authExpiredHandler: (() => void) | null = null;
export function setAuthExpiredHandler(fn: (() => void) | null): void {
  authExpiredHandler = fn;
}

/** A 401 means the web session died only when it comes from the serving
 *  relay itself — never from a credential-minting endpoint (a wrong token
 *  is not an expired session) and never from the remote proxy (that is the
 *  remote relay's secret, not our cookie). */
function noteAuthResponse(url: string, status: number): void {
  if (status !== 401 || caps.spawn || !authExpiredHandler) return;
  if (/\/v1\/auth\/login\b/.test(url)) return;
  if (/\/v1\/pair\/redeem\b/.test(url)) return;
  if (url.includes("/v1/remote/")) return;
  authExpiredHandler();
}

/** Render an HTTP error body as a clean one-line message. stdlib send_error
 *  renders HTML — unwrap its detail, never the tags; a raw HTML 401 is the
 *  dead-session shape, so say so instead of echoing markup. */
export function httpErrorMessage(status: number, body: string): string {
  let msg = body;
  try {
    const parsed = JSON.parse(body) as { error?: string; detail?: string };
    msg = parsed.error || parsed.detail || body;
  } catch {}
  if (/^\s*</.test(msg)) {
    if (status === 401) return "401: session expired — sign in again";
    const m =
      /<p>Message:\s*([^<]+)<\/p>/i.exec(msg) ||
      /<p>([^<]+)<\/p>/i.exec(msg) ||
      /<title>([^<]+)<\/title>/i.exec(msg);
    msg = m ? m[1] : msg.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  return `${status}${msg ? `: ${String(msg).slice(0, 300)}` : ""}`;
}

/** Parse one `/v1/events` SSE frame. The relay carries the resume cursor in
 *  both the SSE `id:` line and the JSON `id`/`seq` fields; tolerate either so
 *  reconnects can resume even when a proxy or older relay only preserves one. */
function parseRelayEventFrame(frame: string): RelayEvent[] {
  let eventName = "";
  let sseId = "";
  const dataLines: string[] = [];
  for (const rawLine of frame.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("id:")) sseId = line.slice(3).trim();
    else if (line.startsWith("event:")) eventName = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return [];
  try {
    const parsed = JSON.parse(dataLines.join("\n")) as Partial<RelayEvent> & { type?: unknown; seq?: unknown };
    const kind = String(parsed.kind || parsed.type || eventName || "").trim();
    if (!kind) return [];
    const numeric = (value: unknown): number => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return [{
      id: numeric(parsed.id) || numeric(parsed.seq) || numeric(sseId),
      kind,
      workspace: String(parsed.workspace || ""),
      ts: Number(parsed.ts ?? 0),
      payload:
        parsed.payload && typeof parsed.payload === "object"
          ? (parsed.payload as Record<string, unknown>)
          : {},
    }];
  } catch {
    return [];
  }
}

/** Build the authenticated relay URL for an artifact ref (klanker#219).
 *  Mounted remotes ride the `/v1/remote/<id>` prefix, same-origin web calls
 *  authenticate by cookie, desktop by bearer — the path shape is identical.
 *  Returns "" when the ref url is not a relay artifact route (file:// or raw
 *  filesystem paths are NEVER renderable). `?download=1` forces attachment. */
export function artifactUrl(inst: KlankerInstance, ref: ArtifactRef, opts?: { download?: boolean }): string {
  const path = safeArtifactPath(ref);
  if (!path) return "";
  const sep = path.includes("?") ? "&" : "?";
  const suffix = opts?.download ? `${sep}download=1` : "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    // Absolute URL must match the instance origin so auth headers never leak to a foreign host.
    try {
      const targetOrigin = new URL(path).origin;
      const instBase = base(inst);
      const fallbackOrigin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
      const instOrigin = instBase ? new URL(instBase, fallbackOrigin || undefined).origin : fallbackOrigin;
      if (!instOrigin || targetOrigin !== instOrigin) return "";
    } catch {
      return "";
    }
    return path + suffix;
  }
  return base(inst) + path + suffix;
}

/** Authenticated artifact fetch — bearer secrets and hydration included.
 *  The strip uses it for both thumbnails and downloads because an <img>
 *  tag cannot carry an Authorization header on desktop. */
export async function fetchArtifact(
  inst: KlankerInstance,
  ref: ArtifactRef,
  opts?: { download?: boolean }
): Promise<Response> {
  const url = artifactUrl(inst, ref, opts);
  if (!url) throw new Error(`artifact unavailable: ${ref.name}`);
  const res = await authedFetch(inst, url, { headers: headers(inst) });
  if (!res.ok) {
    const msg = await res.text().catch(() => "");
    throw new Error(httpErrorMessage(res.status, msg));
  }
  return res;
}

/** fetch with Bearer hydration: resolve the keyring secret when missing,
 *  and retry once after a forced refresh on 401 (spawn token rotation). */
async function authedFetch(
  inst: KlankerInstance,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  await hydrateSecret(inst);
  // Pair/passkey login can mint an HttpOnly session on a cross-origin desktop
  // loopback relay. Include cookies on credentialed CORS surfaces; bearer
  // headers still determine the auth context whenever an instance secret exists.
  if (!init.credentials) init = { ...init, credentials: "include" };
  if (inst.secret && init.headers) (init.headers as Record<string, string>)["Authorization"] = `Bearer ${inst.secret}`;
  let res = await fetch(url, init);
  if (res.status === 401 && caps.keyring) {
    await hydrateSecret(inst, true);
    if (inst.secret) {
      const h = (init.headers as Record<string, string>) || {};
      init = { ...init, headers: { ...h, Authorization: `Bearer ${inst.secret}` } };
      res = await fetch(url, init);
    }
  }
  noteAuthResponse(url, res.status);
  return res;
}

export type ApiRequestOptions = { timeoutMs?: number };

export const MANAGEMENT_REQUEST_TIMEOUT_MS = 12_000;

function timeoutMessage(timeoutMs: number): string {
  return `request timed out after ${Math.ceil(timeoutMs / 1000)}s — check the relay connection and retry`;
}

async function req<T = unknown>(
  inst: KlankerInstance,
  path: string,
  init: RequestInit = {},
  options: ApiRequestOptions = {}
): Promise<T> {
  let requestInit = init;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detachUpstream: (() => void) | undefined;
  if (options.timeoutMs && options.timeoutMs > 0) {
    const controller = new AbortController();
    const upstream = init.signal;
    if (upstream) {
      const abortFromUpstream = () => controller.abort(upstream.reason);
      if (upstream.aborted) abortFromUpstream();
      else {
        upstream.addEventListener("abort", abortFromUpstream, { once: true });
        detachUpstream = () => upstream.removeEventListener("abort", abortFromUpstream);
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(timeoutMessage(options.timeoutMs || 0)));
    }, options.timeoutMs);
    requestInit = { ...init, signal: controller.signal };
  }
  try {
    const res = await authedFetch(inst, base(inst) + path, { ...requestInit });
    const body = await res.text().catch(() => "");
    if (!res.ok) {
      throw new Error(httpErrorMessage(res.status, body));
    }
    try {
      return JSON.parse(body) as T;
    } catch {
      return body as unknown as T;
    }
  } catch (e) {
    if (timedOut) throw new Error(timeoutMessage(options.timeoutMs || 0));
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    detachUpstream?.();
  }
}

const plannedPath = (row: PlannedRow) => `/v1/klanker/planned/${encodeURIComponent(row.name)}`;

const jsonReq = <T = unknown>(inst: KlankerInstance, path: string, body: object, options: ApiRequestOptions = {}) =>
  req<T>(inst, path, { method: "POST", headers: headers(inst, true), body: JSON.stringify(body) }, options);

function notificationsPath(workspace = "", suffix = ""): string {
  const basePath = workspace.trim()
    ? `/v1/workspaces/${encodeURIComponent(workspace.trim())}/notifications`
    : "/v1/notifications";
  return `${basePath}${suffix}`;
}

function parseNotificationSettingsBundle(raw: unknown): NotificationSettingsBundle {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const prefsSource = obj.prefs && typeof obj.prefs === "object" ? obj.prefs : obj;
  const prefs = normalizeNotificationPrefs(prefsSource);
  let channel_status: NotificationSettingsBundle["channel_status"];
  if (obj.channel_status && typeof obj.channel_status === "object") {
    const out: Partial<Record<NotificationChannel, NotificationChannelStatusEntry>> = {};
    for (const key of ["in_app", "web_push", "desktop", "telegram", "discord"] as NotificationChannel[]) {
      const entry = (obj.channel_status as Record<string, unknown>)[key];
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        out[key] = {
          configured: Boolean(rec.configured),
          token_configured: typeof rec.token_configured === "boolean" ? rec.token_configured : undefined,
          token_source: typeof rec.token_source === "string" ? rec.token_source : undefined,
          target: typeof rec.target === "string" ? rec.target : undefined,
          target_saved: typeof rec.target_saved === "string" ? rec.target_saved : undefined,
          default_targets: Array.isArray(rec.default_targets)
            ? rec.default_targets.map((v) => String(v))
            : undefined,
          polling_active: typeof rec.polling_active === "boolean" ? rec.polling_active : undefined,
          restart_required: typeof rec.restart_required === "boolean" ? rec.restart_required : undefined,
          subscriptions: typeof rec.subscriptions === "number" ? rec.subscriptions : undefined,
          reason: typeof rec.reason === "string" ? rec.reason : undefined,
        };
      }
    }
    channel_status = out;
  }
  let host: NotificationHostMeta | undefined;
  if (obj.host && typeof obj.host === "object") {
    const h = obj.host as Record<string, unknown>;
    const id = typeof h.id === "string" ? h.id : "";
    const label = typeof h.label === "string" ? h.label : id;
    if (id || label) host = { id, label: label || id };
  }
  return { prefs, channel_status, host };
}

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    // Plain-object fallback merges stored partial state over defaults;
    // arrays/scalars are returned verbatim — spreading an array would
    // produce an object without .filter/.map.
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      !Array.isArray(fallback)
    ) {
      return { ...(fallback as object), ...(parsed as object) } as T;
    }
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

const RELAY_501_NOTE = "Endpoint missing on this relay (requires agents-relay#12).";

const isTauri = (): boolean =>
  typeof window !== "undefined" &&
  ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

/** Invoke a Tauri command; throws on non-desktop. */
const invoke = <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const core = (
    window as {
      __TAURI__?: { core?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<unknown> } };
    }
  ).__TAURI__?.core;
  if (!core?.invoke) return Promise.reject(new Error("not a tauri host"));
  return core.invoke(cmd, args) as Promise<T>;
};

/** Loosely-shaped relay row — every field read is narrowed at the mapper
 *  edge instead of trusting `any`. */
type WireRow = Record<string, unknown>;

const wstr = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : undefined;
function agentCommands(raw: unknown): AgentCommand[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((row: WireRow | null) => ({ name: wstr(row?.name) || "", description: wstr(row?.description) || "", hint: wstr(row?.hint) || "" }))
    .filter((row) => row.name);
}

const wbool = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : undefined;
const wnum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
/** string→string record narrowed at the wire edge (discovery model names). */
const wstrmap = (v: unknown): Record<string, string> | undefined => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string" && val.trim()) out[k] = val.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/** Peer-allowlist wire contract: null/omitted = all peers, [] = none,
 *  non-empty string array = explicit allowlist. Legacy booleans map onto
 *  the same shape at the API boundary. */
const wallowPeers = (v: unknown): string[] | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim());
  if (v === false) return [];
  if (v === true) return null;
  return undefined;
};

/** Capability flags: desktop (Tauri) gets spawn/keyring/updates; web/PWA does not. */
export const caps = {
  localFs: isTauri(),
  spawn: isTauri(),
  keyring: isTauri(),
  updates: isTauri(),
} as const;

/** OS notification — desktop uses the native Tauri notification plugin
 *  (the webview's browser Notification API is a no-op on several platforms);
 *  plain browsers fall back to the Notification API with permission ask.
 *  Never throws — notifications are best-effort by nature (klanker#59 U06). */
export interface NotifyOptions {
  tag?: string;
}

export async function notify(title: string, body = "", opts: NotifyOptions = {}): Promise<void> {
  try {
    if (caps.spawn) {
      const tauri = (window as unknown as { __TAURI__?: { core?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<unknown> } } }).__TAURI__;
      if (tauri?.core?.invoke) {
        try {
          let granted = (await tauri.core.invoke("plugin:notification|is_permission_granted")) === true;
          if (!granted) {
            const perm = await tauri.core.invoke("plugin:notification|request_permission");
            granted = perm === "granted" || perm === "Granted";
          }
          if (granted) {
            await tauri.core.invoke("plugin:notification|notify", { options: { title, body } });
            return;
          }
        } catch {
          // fall through to the browser path — a plugin mismatch must
          // never eat the notification silently in a browser context.
        }
      }
    }
    if (typeof Notification === "undefined") return;
    if (Notification.permission === "granted") {
      new Notification(title, { body, tag: opts.tag });
    } else if (Notification.permission !== "denied") {
      if ((await Notification.requestPermission()) === "granted") {
        new Notification(title, { body, tag: opts.tag });
      }
    }
  } catch {}
}

/** Focus gate for OS notifications (klanker#59 U06): only while the
 *  window is unfocused/minimized — a foreground app must never spam its
 *  own operator. No document (node test, worker) counts as focused. */
export function unfocusedNow(): boolean {
  try {
    if (typeof document === "undefined") return false;
    return document.hidden || !document.hasFocus();
  } catch {
    return false;
  }
}

/** Notify only when unfocused — the single gate every trigger goes
 *  through. `deliver` is injectable so tests can observe without an OS.
 *  Never throws, including in a bare web/node context. */
export async function notifyWhenUnfocused(
  title: string,
  body = "",
  deliverOrOpts: ((t: string, b: string) => Promise<void>) | NotifyOptions = {},
  opts: NotifyOptions = {}
): Promise<void> {
  try {
    if (!unfocusedNow()) return;
    const deliver = typeof deliverOrOpts === "function" ? deliverOrOpts : undefined;
    const notifyOpts = typeof deliverOrOpts === "function" ? opts : deliverOrOpts;
    const deliverFn = deliver || ((t: string, b: string) => notify(t, b, notifyOpts));
    await deliverFn(title, body);
  } catch {}
}

export function filterPendingApprovals(
  rows: PendingApproval[],
  opts?: { session?: string; device?: string; sessions?: string[] }
): PendingApproval[] {
  const session = (opts?.session || "").trim();
  const device = (opts?.device || "").trim();
  // Extra owned sessions: jobs the open chat ordered run their turns in
  // their own a2a sessions; their asks belong in this chat's approval card.
  const owned = new Set([session, ...(opts?.sessions || [])].filter(Boolean));
  if (!owned.size && !device) return rows;
  return rows.filter((a) => {
    if (a.session && owned.size && !owned.has(a.session)) return false;
    if (a.session && !owned.size && !(device && a.device === device)) return false;
    if (a.device && device && a.device !== device) return false;
    return true;
  });
}

const PERSONA_AVATAR_STORAGE_BYTES = 8 * 1024;

export function serializePersonaRowsForStorage<T extends { avatar?: { data?: unknown } | null }>(rows: T[]): T[] {
  return rows.map((row) => {
    const data = row.avatar?.data;
    if (typeof data !== "string") return row;
    if (data.length <= PERSONA_AVATAR_STORAGE_BYTES && !data.startsWith("data:image/")) return row;
    const clean = { ...row } as Record<string, unknown>;
    delete clean.avatar;
    return clean as T;
  });
}

/** Trimmed string array narrowed at the wire edge; undefined means the key
 *  was absent (distinct from an intentionally empty list). */
const wstrlist = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim()) : undefined;

function mapUserProfile(row: WireRow): UserPlaneProfile {
  return {
    id: wstr(row.id) || "",
    did: wstr(row.did),
    display_name: wstr(row.display_name),
    sync_policy: wstr(row.sync_policy) || "local",
    sync_hosts: wstrlist(row.sync_hosts) || [],
    policy_error: wbool(row.policy_error),
  };
}

function mapHubLink(row: WireRow): HubLink {
  const ownerWire = row.owner_link;
  const ownerLink = typeof ownerWire === "boolean" ? ownerWire : ownerWire === null ? null : undefined;
  const stateWire = wstr(row.owner_link_state);
  const explicitState =
    stateWire === "owner" || stateWire === "ws_member" || stateWire === "legacy" ? stateWire : undefined;
  const derivedState =
    ownerLink === true ? "owner" as const : ownerLink === false ? "ws_member" as const : ownerLink === null ? "legacy" as const : undefined;
  return {
    ...row,
    hub_id: wstr(row.hub_id) || "",
    hub_url: wstr(row.hub_url) || "",
    device_id: wstr(row.device_id) || "",
    label: wstr(row.label) || "",
    connected_at: wnum(row.connected_at) || 0,
    connected: row.connected === true,
    owner_link: ownerLink,
    owner_link_state: explicitState || derivedState,
    needs_owner_link_assertion: wbool(row.needs_owner_link_assertion),
    revoked: wbool(row.revoked),
    last_error: wstr(row.last_error),
  };
}

/** Normalize old and new `/v1/hub/links` payloads into one shape. The
 *  fail-closed boundary matters here: absent owner markers are metadata about
 *  an old relay, not evidence that a link is safe to treat as owner. */
function normalizeHubLinksState(raw: unknown): HubLinksState {
  const obj: WireRow = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as WireRow : {};
  const links = Array.isArray(obj.links)
    ? obj.links.filter((x): x is WireRow => Boolean(x) && typeof x === "object" && !Array.isArray(x)).map(mapHubLink)
    : [];
  let legacyHubs = wstrlist(obj.legacy_owner_links);
  let nudge: HubLinksState["owner_link_nudge"];
  const nudgeWire = obj.owner_link_nudge;
  if (nudgeWire && typeof nudgeWire === "object" && !Array.isArray(nudgeWire)) {
    const n = nudgeWire as WireRow;
    const hubs = wstrlist(n.hubs) || [];
    nudge = {
      needed: typeof n.needed === "boolean" ? n.needed : hubs.length > 0,
      count: wnum(n.count) ?? hubs.length,
      hubs,
      command: wstr(n.command),
    };
    if (legacyHubs === undefined) legacyHubs = hubs;
  }
  return { links, legacy_owner_links: legacyHubs, owner_link_nudge: nudge };
}

async function readHubLinksState(inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<HubLinksState> {
  const raw = inst
    ? await req<WireRow>(inst, "/v1/hub/links", { headers: headers(inst) }, options)
    : await localRelayJson<WireRow>("/v1/hub/links");
  return normalizeHubLinksState(raw);
}

export const MAIN_CLIENT_ENDPOINT_UNAVAILABLE = "Main-client endpoint not available on this host — restart klanker serve to update.";

function endpointMissing(e: unknown): boolean {
  return e instanceof Error && /^404(?:\s|:)/.test(e.message);
}

type PersonaListRow = {
  id: string;
  name?: string;
  role?: string;
  system_append?: string;
  system_prompt?: string;
  role_prompt?: string;
  model?: string;
  default_model?: string;
  notes?: string;
  accepts_messages?: boolean;
  enabled?: boolean;
  allow_peers?: string[] | null | boolean;
  builtin?: boolean;
  appearance?: BlockLook;
  avatar?: PersonaPicture;
  team?: TeamManifest;
};

type SpecialistListRow = PersonaListRow & {
  workspace?: string;
  status?: string;
};

function mapTeamManifest(raw: unknown): TeamManifest | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as WireRow;
  const members = wstrlist(o.members) || [];
  if (!members.length) return undefined;
  const lead = wstr(o.lead);
  return {
    members,
    lead: lead && members.includes(lead) ? lead : members[0],
    limit: wnum(o.limit) || undefined,
  };
}

function mapPersonaRow(workspace: string, p: WireRow | string): PersonaListRow {
  const o: WireRow = typeof p === "object" && p !== null ? p : {};
  const fallback = typeof p === "string" ? p : "";
  const id = wstr(o.id) || fallback;
  const appearance = parseLook(o.appearance) ?? undefined;
  const avatar = parsePicture(o.avatar) ?? undefined;
  if (appearance) noteServerFace(workspace, id, appearance, avatar);
  return {
    id,
    name: wstr(o.name) || wstr(o.id) || fallback,
    role: wstr(o.role),
    system_append: wstr(o.system_append) || wstr(o.system_prompt) || wstr(o.role_prompt),
    system_prompt: wstr(o.system_prompt),
    role_prompt: wstr(o.role_prompt),
    model: wstr(o.model) || wstr(o.default_model),
    default_model: wstr(o.default_model),
    notes: wstr(o.notes),
    accepts_messages: o.accepts_messages === undefined
      ? (o.enabled === undefined ? undefined : wbool(o.enabled))
      : wbool(o.accepts_messages),
    enabled: o.enabled === undefined ? undefined : wbool(o.enabled),
    allow_peers: wallowPeers(o.allow_peers),
    builtin: wbool(o.builtin),
    appearance,
    avatar,
    team: mapTeamManifest(o.team),
  };
}

function mapSpecialistRow(workspace: string, p: WireRow | string): SpecialistListRow {
  const row = mapPersonaRow(workspace, p);
  const o: WireRow = typeof p === "object" && p !== null ? p : {};
  return {
    ...row,
    workspace: wstr(o.workspace) || workspace,
    status: wstr(o.status),
  };
}

/** Klanker's own chat is the overview, and helpers show inside their chat. */
function isListedChat(row: SessionListRow): boolean {
  return !/^(ses_home_|ses_dlg_|delegation:|a2a-)/.test(row.id);
}

function mapSessionListRow(s: WireRow): SessionListRow {
  return {
    id: wstr(s.id) || wstr(s.session) || "",
    goal: wstr(s.goal),
    title: wstr(s.title),
    host: wstr(s.host),
    branch: wstr(s.branch),
    repo: wstr(s.repo),
    wip_unpushed: s.wip_unpushed === true,
    created_at: wstr(s.created_at),
    last_active: wstr(s.last_active) || wstr(s.updated_at),
    last_message: wstr(s.last_message),
    last_role: s.last_role === "user" || s.last_role === "assistant" ? s.last_role : undefined,
    origin_channel: wstr(s.origin_channel) || undefined,
    channel: wstr(s.channel) || undefined,
    team: wstr(s.team) || undefined,
  };
}

function mapWorkspaceHostRow(row: WireRow): WorkspaceHost {
  return {
    ...(row as object),
    device_id: wstr(row.device_id) || wstr(row.id) || "",
    host_id: wstr(row.host_id),
    aliases: wstrlist(row.aliases),
    label: wstr(row.label) || wstr(row.device_id) || wstr(row.id) || "",
    role: wstr(row.role) || "",
    self: row.self === true,
    online: row.online === true,
    via: wstr(row.via) || "",
    last_seen: wnum(row.last_seen) || 0,
    status: wstr(row.status) || "",
    leases: Array.isArray(row.leases) ? row.leases as WorkspaceHost["leases"] : [],
  };
}

function mapWorkspaceHosts(workspace: string, raw: unknown, workspaceRow?: WorkspaceRow): WorkspaceHosts {
  const arr = Array.isArray(raw) ? raw : undefined;
  const o: WireRow = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as WireRow : {};
  const hostsWire = arr || (Array.isArray(o.hosts) ? o.hosts : []);
  const mapped: WorkspaceHosts = {
    ...(arr ? {} : (o as object)),
    workspace: wstr(o.workspace) || workspace,
    sync_policy: wstr(o.sync_policy) || workspaceRow?.sync_policy || "local",
    owner: wstr(o.owner) || wstr(workspaceRow?.execution?.owner) || "",
    default_host: wstr(o.default_host) || workspaceRow?.default_host || "",
    hub_offline: o.hub_offline === true,
    self_device_id: wstr(o.self_device_id),
    hosts: hostsWire
      .filter((h): h is WireRow => Boolean(h) && typeof h === "object" && !Array.isArray(h))
      .map(mapWorkspaceHostRow),
    peers_degraded: wbool(o.peers_degraded),
    peers_synthesized: wbool(o.peers_synthesized),
    pending_collisions: Array.isArray(o.pending_collisions) ? o.pending_collisions as WorkspaceHosts["pending_collisions"] : undefined,
    sync_rejected: wbool(o.sync_rejected),
    sync_error: wstr(o.sync_error),
    shared_externally: wbool(o.shared_externally),
    shared_member_count: wnum(o.shared_member_count),
    sync_state: wstr(o.sync_state),
  };
  return normalizeWorkspaceHosts(mapped);
}

function mapInboxCountMap(raw: unknown): Record<string, number | Record<string, WsInboxPersona>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number | Record<string, WsInboxPersona>> = {};
  for (const [ws, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      out[ws] = value;
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const personas: Record<string, WsInboxPersona> = {};
    for (const [persona, counts] of Object.entries(value as Record<string, unknown>)) {
      if (!counts || typeof counts !== "object" || Array.isArray(counts)) continue;
      const c = counts as WireRow;
      personas[persona] = {
        open: wnum(c.open),
        running: wnum(c.running),
        done: wnum(c.done),
        failed: wnum(c.failed),
        unread: wnum(c.unread),
        total: wnum(c.total),
      };
    }
    out[ws] = personas;
  }
  return out;
}

export type SidebarBootstrap = {
  active_workspace: string;
  workspaces: WorkspaceRow[];
  personas: PersonaListRow[];
  sessions_by_persona: Record<string, SessionListRow[]>;
  hosts_by_workspace: Record<string, WorkspaceHosts>;
  inbox_counts: Record<string, number | Record<string, WsInboxPersona>>;
};


export type SpecialistScope = "workspace" | "personal";

export type ScopedSpecialistRow = SpecialistListRow & {
  scope: SpecialistScope;
};

export type SpecialistRoster = {
  workspace: ScopedSpecialistRow[];
  personal: ScopedSpecialistRow[];
  all: ScopedSpecialistRow[];
};

export type SpecialistWriteFields = {
  id?: string;
  slug?: string;
  name?: string;
  system_append?: string;
  system_prompt?: string;
  notes?: string;
  accepts_messages?: boolean;
  enabled?: boolean;
  role_prompt?: string;
  model?: string;
  allow_peers?: string[] | null;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
};

function specialistWireFields(scope: SpecialistScope, fields: SpecialistWriteFields): SpecialistWriteFields {
  const wire: SpecialistWriteFields = { ...fields };
  if (scope !== "personal") return wire;
  if (wire.system_append !== undefined) {
    if (wire.system_prompt === undefined) wire.system_prompt = wire.system_append;
    delete wire.system_append;
  }
  if (wire.accepts_messages !== undefined) {
    if (wire.enabled === undefined) wire.enabled = wire.accepts_messages;
    delete wire.accepts_messages;
  }
  return wire;
}

export type { OwnerDeviceFleet, OwnerDeviceRow } from "../types/klanker";


export const api = {
  // --- settings (localStorage) -------------------------------------------

  async loadSettings(): Promise<DesktopSettings> {
    const s = load(LS_SETTINGS, { ...DEFAULT_SETTINGS }) as DesktopSettings & Record<string, unknown>;
    let dirty = false;
    for (const staleKey of ["openrouter_api_key", "openrouter_key_set", "lmstudio_base_url", "auto_start_local_serve"]) {
      if (staleKey in s) {
        delete s[staleKey];
        dirty = true;
      }
    }
    if (dirty) {
      try {
        localStorage.setItem(LS_SETTINGS, JSON.stringify(s));
      } catch {}
    }
    return s;
  },

  async saveSettings(settings: DesktopSettings): Promise<DesktopSettings> {
    const clean: DesktopSettings = {
      workspace: settings.workspace,
      autostart: settings.autostart,
      hub_mode: !!settings.hub_mode,
    };
    localStorage.setItem(LS_SETTINGS, JSON.stringify(clean));
    return clean;
  },

  // --- instances ------------------------------------------------------------
  // Desktop: durable file registry via `~/.klanker/instances/<id>/instance.json`
  // (survives reloads, userdata wipes, port/origin changes). Web/PWA:
  // localStorage until the relay hosts the registry (#60 web half).

  async listKlankers(): Promise<KlankerInstance[]> {
    let list = await registryList();
    if (caps.spawn) {
      // Managed local entry is synthetic — never persisted. Legacy
      // `kind: "local"` rows were per-instance serves (monolith) — dead.
      const local = desktopLocalInstance();
      const fileRows = list.filter((i) => i.id !== "local" && i.kind !== "local");
      // The local relay /v1/remotes registry is canonical on Desktop.
      // Listing is read-only: file rows are NOT migrated onto the relay
      // here — that is the explicit one-time migrateLegacyInstances()
      // step (klanker#149). A null (unreachable) relay just means fewer
      // rendered rows plus the file fallback below.
      const relay = await localRelayRemotes();
      const fileByHost = new Map(fileRows.map((i) => [hostKey(i), i] as const));
      list = [local];
      const now = new Date().toISOString();
      const rendered = new Set<string>();
      for (const m of relay?.remotes || []) {
        const host = hostKey(m);
        if (host) rendered.add(host);
        const f = host ? fileByHost.get(host) : undefined;
        list.push({
          id: m.id,
          name: m.label || m.id,
          slug: m.id,
          role: "",
          provider: f?.provider || "",
          model: f?.model || "",
          workspace: f?.workspace || "",
          lock_workspace: f?.lock_workspace || false,
          port: 0,
          system_prompt: "",
          kind: "remote",
          via: m.via === "channel" ? "channel" : "relay",
          device_id: m.device_id || undefined,
          user_id: m.user_id || undefined,
          endpoint: { base_url: m.base_url },
          has_secret: m.has_secret,
          created_at: f?.created_at || now,
          updated_at: now,
        });
      }
      // File rows the relay never mounted stay visible as direct remote
      // entries — an unreachable relay must not hide instances that can
      // still be called directly.
      for (const i of fileRows) {
        const host = hostKey(i);
        if (host && rendered.has(host)) continue;
        list.push({ ...i, kind: "remote", updated_at: now });
      }
    } else {
      // Web/PWA: the serving relay IS the local instance — it is always in
      // the herd, no matter how many remotes are mounted on it. Without it
      // herd["local"] stays undefined, the header reads "offline" and the
      // sidebar tree never loads. The synthetic entry is never persisted
      // (registrySave refuses id "local"); a stray persisted row is dropped.
      list = [localInstance(), ...list.filter((i) => i.id !== "local" && i.kind !== "local")];
    }
    if (caps.keyring) {
      for (const inst of list) await hydrateSecret(inst);
    }
    return list;
  },

  /** One-time explicit import: push stale stores onto the local relay's
   *  /v1/remotes mount table —
   *   1. localStorage bookmarks (plaintext-secret era), which the browser
   *      then drops,
   *   2. file-registry remote rows (`~/.klanker/instances/<id>`).
   *  Runs ONLY when invoked — the old per-poll auto-migration is retired
   *  (klanker#149). Idempotent: rows whose endpoint host is already
   *  mounted are skipped, so re-running is a cheap no-op. Throws when
   *  the relay is unreachable — a half migration is worse than none
   *  (klanker#144). */
  async migrateLegacyInstances(): Promise<{ migrated: number; skipped: number }> {
    if (!caps.spawn) return { migrated: 0, skipped: 0 };
    const relay = await localRelayRemotes();
    if (relay === null) throw new Error("local relay unreachable — migration aborted");
    const relayHosts = new Set((relay.remotes || []).map((m) => hostKey(m)).filter(Boolean));

    const candidates: KlankerInstance[] = [];
    const lsPending = !localStorage.getItem(LS_INSTANCES_MIGRATED);
    if (lsPending) {
      const ls = load(LS_INSTANCES, [] as KlankerInstance[]);
      for (const inst of Array.isArray(ls) ? ls : []) {
        if (inst.id === "local" || inst.kind === "local") continue;
        candidates.push(inst);
      }
    }
    const fileRows = (await registryList()).filter((i) => i.id !== "local" && i.kind !== "local");
    candidates.push(...fileRows);

    let migrated = 0;
    let skipped = 0;
    for (const i of candidates) {
      const baseUrl = i.endpoint?.base_url || i.base_url || "";
      if (!baseUrl) {
        // Channel/device rows and synthetic locals have no mountable URL.
        skipped++;
        continue;
      }
      const host = hostKey(i);
      if (host && relayHosts.has(host)) {
        skipped++;
        continue;
      }
      await hydrateSecret(i);
      const wrote = await localRelayRemotes("POST", {
        id: i.id,
        base_url: baseUrl,
        label: i.name,
        // Keyring/LS secret travels over loopback once so the relay can
        // inject it on proxy turns — it is never written to disk here.
        secret: i.secret || i.endpoint?.secret || "",
      });
      if (wrote === null) {
        skipped++;
        continue;
      }
      if (host) relayHosts.add(host);
      migrated++;
    }
    if (lsPending) {
      localStorage.setItem(LS_INSTANCES_MIGRATED, "1");
      localStorage.removeItem(LS_INSTANCES);
    }
    return { migrated, skipped };
  },

  async saveKlanker(inst: KlankerInstance): Promise<KlankerInstance> {
    if (inst.kind === "local" || inst.id === "local") {
      // Synthetic local entry — edits route through settings/workspace
      // endpoints, never into a persisted registry.
      return { ...inst, updated_at: new Date().toISOString() };
    }
    if (caps.spawn && inst.kind === "remote") {
      if (inst.via === "channel") {
        // Channel rows are hub-paired devices owned by the relay — never
        // POST /v1/remotes for them and never write them into the file
        // registry (`instances.json`): a persisted channel row would
        // resurrect after the device is unpaired at the hub.
        return { ...inst, updated_at: new Date().toISOString() };
      }
      // Canonical remote registry is the local relay /v1/remotes — no
      // parallel file write; the secret goes over loopback once and then
      // only lives in the relay-side vault.
      const list = await this.listKlankers();
      const next = { ...inst, updated_at: new Date().toISOString() };
      if (!list.some((i) => i.id === inst.id)) {
        next.id = uniqueSlug(inst.slug || inst.name, list.map((i) => i.id));
        next.slug = next.slug || next.id;
      }
      const saved = await localRelayRemotes("POST", {
        id: next.id,
        base_url: next.endpoint?.base_url || next.base_url || "",
        label: next.name,
        secret: (next.secret || next.endpoint?.secret || "").trim(),
      });
      // Fail loud (klanker#144): an unreachable or refusing relay must not
      // leave the instance "saved" outside the canonical registry.
      if (saved === null) {
        throw new Error("local relay unreachable — remote not saved");
      }
      const merged = mergeCanonicalRemote(next, saved.remote);
      return {
        ...stripSecrets(merged),
        secret: inst.secret || inst.endpoint?.secret,
      };
    }
    const list = await this.listKlankers();
    const next = { ...inst, updated_at: new Date().toISOString() };
    const idx = list.findIndex((i) => i.id === inst.id);
    if (idx < 0 && inst.kind === "remote") {
      // New remote: slug-stable id for the registry dir `instances/<id>`.
      next.id = uniqueSlug(inst.slug || inst.name, list.map((i) => i.id));
      next.slug = next.slug || next.id;
    }
    if (caps.keyring) {
      const secret = (next.secret || next.endpoint?.secret || "").trim();
      try {
        if (secret) {
          const account = secretAccount(next);
          await this.secretSet(account, secret);
          secretCache.set(account, secret);
        }
        next.has_secret = !!secret || !!next.has_secret;
      } catch {}
    }
    const stored = await registrySave(next);
    return { ...stored, secret: inst.secret || inst.endpoint?.secret };
  },

  async deleteKlanker(id: string): Promise<void> {
    let inst: KlankerInstance | undefined;
    try {
      inst = (await registryList()).find((i) => i.id === id);
    } catch {}
    // Channel rows (dev-<device_id>) are revoked at the hub — the relay
    // drops its dev-<id> remote row itself. Relay mounts DELETE /v1/remotes.
    const deviceId = inst?.device_id || (id.startsWith("dev-") ? id.slice(4) : "");
    if (isTauri()) {
      // Await the relay-side delete before the file delete — firing it
      // un-awaited lets `instance_delete` win the race and orphan the
      // hub device / remote mount row.
      try {
        if (deviceId) {
          await localRelayFetch(`/v1/hub/devices/${encodeURIComponent(deviceId)}`, "DELETE");
        } else {
          // Canonical store is the relay; the file delete only cleans any
          // legacy `instances/<id>/instance.json` left from pre-#120 installs.
          await localRelayRemotes("DELETE", undefined, id);
        }
      } catch {}
      try {
        await invoke("instance_delete", { id });
      } catch {}
    } else {
      try {
        if (deviceId) {
          await fetch(`/v1/hub/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
        } else {
          await fetch(`/v1/remotes/${encodeURIComponent(id)}`, { method: "DELETE" });
        }
      } catch {}
      const list = load(LS_INSTANCES, [] as KlankerInstance[]).filter((i) => i.id !== id);
      localStorage.setItem(LS_INSTANCES, JSON.stringify(list));
    }
    if (localStorage.getItem(LS_ACTIVE) === id) localStorage.removeItem(LS_ACTIVE);
    if (caps.keyring) {
      try {
        const accounts = new Set([`relay.${id}`, ...(inst ? [secretAccount(inst)] : [])]);
        for (const account of accounts) await this.secretDelete(account);
      } catch {}
      // Remove relay-side mirror rows for the same endpoint — otherwise a
      // deleted instance resurfaces as a relay-only ghost on next list.
      // Channel rows are excluded: the relay drops its dev-<id> remote row
      // itself when the hub device is revoked.
      if (inst && inst.kind !== "local" && inst.via !== "channel") {
        const host = hostKey(inst);
        if (host) {
          const relay = await localRelayRemotes().catch(() => null);
          const ids = new Set([id]);
          for (const m of relay?.remotes || []) if (hostKey(m) === host) ids.add(m.id);
          for (const rid of ids) localRelayRemotes("DELETE", undefined, rid).catch(() => undefined);
        }
      }
    }
  },

  loadActiveId(): string | null {
    return localStorage.getItem(LS_ACTIVE);
  },
  saveActiveId(id: string | null): void {
    if (id) localStorage.setItem(LS_ACTIVE, id);
    else localStorage.removeItem(LS_ACTIVE);
  },

  // --- health / auth ------------------------------------------------------

  async getGatewayStatus(inst: KlankerInstance): Promise<ProcessStatus> {
    try {
      const res = await fetch(base(inst) + "/health", { headers: headers(inst) });
      if (!res.ok) {
        const starting = await res.json().catch(() => null) as { starting?: unknown } | null;
        if (res.status === 503 && starting?.starting === true) {
          return { is_running: false, port: 0, state: "starting", detail: "backend_starting" };
        }
        throw new Error(String(res.status));
      }
      const health = await res.json().catch(() => null);
      const version = health && typeof health === "object" && typeof (health as { version?: unknown }).version === "string"
        ? (health as { version: string }).version
        : undefined;
      const healthObj = health && typeof health === "object" ? health as { ready?: unknown; status?: unknown; port?: unknown } : null;
      const warming = healthObj?.ready === false
        || (typeof healthObj?.status === "string" && healthObj.status.toLowerCase() === "warming");
      if (warming) {
        const port = typeof healthObj?.port === "number" && healthObj.port > 0 ? healthObj.port : 0;
        return { is_running: false, port, state: "warming", detail: "serve warming" };
      }
      // Auth probe: a stale/missing secret must surface as "unauthorized",
      // not look like an empty instance. Probe a protected route —
      // /v1/auth/status is public and answers 200 for everyone.
      // A 404/501 here is an old relay (PyPI klanker + agents-relay 0.1.0):
      // /health is 200, so this must not report "running".
      // Channel mounts pair by device credential, not a user-supplied remote
      // secret — and bare /v1/workspaces enumeration is deliberately denied
      // device-side as a privacy boundary (klanker#254). The compat probe for
      // them is /v1/capabilities, and a 401/403 there can never be a stale
      // user secret, so it is never classified "unauthorized".
      const isChannel = inst.via === "channel";
      let probeStatus: number | undefined;
      try {
        const a = await authedFetch(inst, base(inst) + (isChannel ? "/v1/capabilities" : "/v1/workspaces"), { headers: headers(inst) });
        probeStatus = a.status;
        if (!isChannel && (a.status === 401 || a.status === 403)) {
          const stale = incompatibleRelayDetail(version, a.status);
          if (stale) return { is_running: false, port: 0, state: "incompatible", detail: stale };
          return { is_running: true, port: 0, state: "running", detail: "unauthorized" };
        }
      } catch {}
      const stale = incompatibleRelayDetail(version, probeStatus);
      if (stale) return { is_running: false, port: 0, state: "incompatible", detail: stale };
      return { is_running: true, port: 0, state: "running" };
    } catch {
      return { is_running: false, port: 0, state: "stopped", detail: "unreachable" };
    }
  },

  /** Public /health probe: `{version, klanker_version?}` on relays that
   *  report it (agents-relay#27), null otherwise/unreachable. */
  async relayVersion(inst: KlankerInstance): Promise<{ version?: string; klanker_version?: string } | null> {
    try {
      const res = await fetch(base(inst) + "/health", { headers: headers(inst) });
      if (!res.ok) return null;
      const body = await res.json().catch(() => null);
      if (!body || typeof body !== "object") return null;
      return {
        version: typeof body.version === "string" ? body.version : undefined,
        klanker_version: typeof body.klanker_version === "string" ? body.klanker_version : undefined,
      };
    } catch {
      return null;
    }
  },

  async authStatus(inst: KlankerInstance): Promise<{
    authenticated: boolean;
    enabled: boolean;
    user: string;
    cookie_warning?: string;
    webauthn_available?: boolean;
    webauthn_error?: string;
  }> {
    const r = await req<{
      authenticated?: boolean;
      enabled?: boolean;
      user?: string;
      cookie_warning?: string;
      webauthn_available?: boolean;
      webauthn_error?: string;
    }>(
      inst,
      "/v1/auth/status",
      { headers: headers(inst) }
    );
    return {
      authenticated: !!r.authenticated,
      enabled: !!r.enabled,
      user: r.user || "",
      cookie_warning: r.cookie_warning,
      webauthn_available: typeof r.webauthn_available === "boolean" ? r.webauthn_available : undefined,
      webauthn_error: typeof r.webauthn_error === "string" ? r.webauthn_error : undefined,
    };
  },

  /** Exchange RELAY_WEB_TOKEN for the HttpOnly cookie (same-origin). */
  async login(inst: KlankerInstance, token: string): Promise<void> {
    await jsonReq(inst, "/v1/auth/login", { token });
  },

  async logout(inst: KlankerInstance): Promise<void> {
    await jsonReq(inst, "/v1/auth/logout", {});
  },

  // --- workspaces / personas ----------------------------------------------

  async listWorkspaces(inst: KlankerInstance, options: ApiRequestOptions = {}): Promise<WorkspaceRow[]> {
    const r = await req<{ workspaces?: (WireRow | string)[] }>(inst, "/v1/workspaces", { headers: headers(inst) }, options);
    return (r.workspaces || []).map((w) => mapWorkspaceRow(w));
  },

  async sidebarBootstrap(inst: KlankerInstance, workspace?: string): Promise<SidebarBootstrap | null> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    const path = `/v1/sidebar${q}`;
    const res = await authedFetch(inst, base(inst) + path, { headers: headers(inst) });
    if (res.status === 404) return null;
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(httpErrorMessage(res.status, text));
    let raw: unknown = {};
    try {
      raw = text ? JSON.parse(text) : {};
    } catch {
      return null;
    }
    const o: WireRow = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as WireRow : {};
    if (
      o.ok !== true ||
      !Array.isArray(o.workspaces) ||
      !Array.isArray(o.personas) ||
      !o.sessions_by_persona || typeof o.sessions_by_persona !== "object" || Array.isArray(o.sessions_by_persona) ||
      !o.hosts_by_workspace || typeof o.hosts_by_workspace !== "object" || Array.isArray(o.hosts_by_workspace) ||
      !o.inbox_counts || typeof o.inbox_counts !== "object" || Array.isArray(o.inbox_counts)
    ) {
      return null;
    }
    const workspaces = (o.workspaces as (WireRow | string)[]).map((w) => mapWorkspaceRow(w));
    const workspaceRows = new Map(workspaces.map((w) => [w.id, w]));
    const activeWorkspace = wstr(o.active_workspace) || workspace || workspaces[0]?.id || "";
    const personas = (o.personas as (WireRow | string)[]).map((persona) => mapPersonaRow(activeWorkspace, persona));
    const sessionsByPersona: Record<string, SessionListRow[]> = {};
    for (const [persona, rows] of Object.entries(o.sessions_by_persona as Record<string, unknown>)) {
      sessionsByPersona[persona] = Array.isArray(rows)
        ? rows
            .filter((row): row is WireRow => Boolean(row) && typeof row === "object" && !Array.isArray(row))
            .map(mapSessionListRow)
            .filter(isListedChat)
            .filter((row) => row.id)
        : [];
    }
    const hostsByWorkspace: Record<string, WorkspaceHosts> = {};
    for (const [ws, hosts] of Object.entries(o.hosts_by_workspace as Record<string, unknown>)) {
      hostsByWorkspace[ws] = mapWorkspaceHosts(ws, hosts, workspaceRows.get(ws));
    }
    return {
      active_workspace: activeWorkspace,
      workspaces,
      personas,
      sessions_by_persona: sessionsByPersona,
      hosts_by_workspace: hostsByWorkspace,
      inbox_counts: mapInboxCountMap(o.inbox_counts),
    };
  },

  /** PATCH /v1/workspaces/<id> — workspace config lives on the relay; no
   *  secrets may ever appear in `patch`. General keys and policy keys
   *  (WorkspacePolicyPatch) compose into one write — the server treats
   *  them as one atomic update. */
  async updateWorkspace(
    inst: KlankerInstance,
    id: string,
    patch: {
      label?: string;
      workdir?: string | null;
      workdir_lock?: boolean;
      browser_profile?: string | null;
      approval_mode?: "off" | "ask" | "strict" | null;
    } & Partial<WorkspacePolicyPatch>
  ): Promise<WorkspaceRow | null> {
    const r = await req<{ workspace?: WireRow }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: headers(inst, true),
        body: JSON.stringify(patch),
      }
    );
    const w = r.workspace;
    if (!w || typeof w !== "object") return null;
    return mapWorkspaceRow(w, id);
  },

  async setWorkspaceHome(inst: KlankerInstance, id: string): Promise<WorkspaceRow | null> {
    const r = await jsonReq<{ workspace?: WireRow }>(inst, `/v1/klanker/workspaces/${encodeURIComponent(id)}/home`, {});
    return r.workspace ? mapWorkspaceRow(r.workspace, id) : null;
  },

  /** Effective server pick for a chat. `scope` is provenance
   *  (`session_user`/`session`/`user`/`workspace`/`env`); older relays omit
   *  options/user and are treated as legacy workspace picks. When
   *  `remoteDeviceId` is set the call deliberately rides the local relay's
   *  `/v1/remote/dev-…` mount so state lands on the execution host. */
  async getModelPick(
    inst: KlankerInstance,
    workspace: string,
    session = "",
    opts: { user?: string; remoteDeviceId?: string; scope?: "helpers" } = {},
  ): Promise<ResolvedModelPick> {
    const params = new URLSearchParams();
    if (opts.scope) params.set("scope", opts.scope);
    if (workspace) params.set("workspace", workspace);
    if (session) params.set("session", session);
    if (opts.user) params.set("user", opts.user);
    const q = params.toString() ? `?${params}` : "";
    const path = `/v1/model${q}`;
    try {
      const r = opts.remoteDeviceId
        ? await localRelayJson<Record<string, unknown>>(`/v1/remote/${remoteMountId(opts.remoteDeviceId)}${path}`)
        : await req<Record<string, unknown>>(inst, path, { headers: headers(inst) });
      const hasOptions = r.options && typeof r.options === "object" && !Array.isArray(r.options);
      return {
        provider: String(r.provider || ""),
        model: String(r.model || ""),
        options: hasOptions ? cleanExecutionOptions(r.options) : undefined,
        scope: String(r.scope || "workspace"),
        user: String(r.user || ""),
        ts: typeof r.ts === "number" ? r.ts : 0,
      };
    } catch {
      return { provider: "", model: "", scope: "workspace", options: undefined };
    }
  },

  async setModelPick(
    inst: KlankerInstance,
    workspace: string,
    provider: string,
    model: string,
    session = "",
    opts: { user?: string; remoteDeviceId?: string; options?: ExecutionOptions; scope?: "session" | "persona" | "workspace" | "user" | "helpers" | string } = {},
  ): Promise<ResolvedModelPick> {
    const body: Record<string, unknown> = {
      workspace: workspace || undefined,
      provider: provider || undefined,
      model: model || undefined,
      session: session || undefined,
      clear: provider ? undefined : true,
    };
    // Explicit scope (POST /v1/model accepts scope: "session" with a session
    // id) — omitted unless requested so legacy wire shape is byte-identical.
    if (opts.scope) body.scope = opts.scope;
    if (opts.user) body.user = opts.user;
    if (opts.options !== undefined) body.options = cleanExecutionOptions(opts.options);
    const r = opts.remoteDeviceId
      ? await localRelayJson<Record<string, unknown>>(
          `/v1/remote/${remoteMountId(opts.remoteDeviceId)}/v1/model`,
          "POST",
          body,
        )
      : await jsonReq<Record<string, unknown>>(inst, `/v1/model`, body);
    const hasOptions = r.options && typeof r.options === "object" && !Array.isArray(r.options);
    return {
      provider: String(r.provider || provider || ""),
      model: String(r.model || model || ""),
      options: hasOptions ? cleanExecutionOptions(r.options) : undefined,
      scope: String(r.scope || (session ? "session" : "workspace")),
      user: typeof r.user === "string" ? r.user : undefined,
      ts: typeof r.ts === "number" ? r.ts : 0,
    };
  },

  async createWorkspace(inst: KlankerInstance, label: string): Promise<string> {
    const r = await jsonReq<{ workspace?: { id?: string } }>(inst, "/v1/workspaces", { label });
    return r.workspace?.id || label;
  },

  async deleteWorkspace(inst: KlankerInstance, id: string, hard = false): Promise<void> {
    await req(
      inst,
      `/v1/workspaces/${encodeURIComponent(id)}${hard ? "?hard=1" : ""}`,
      { method: "DELETE", headers: headers(inst) }
    );
  },

  async createPersona(inst: KlankerInstance, workspace: string, id: string): Promise<void> {
    await jsonReq(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/personas`, { id });
  },

  async deletePersona(inst: KlankerInstance, workspace: string, persona: string, hard = false): Promise<void> {
    await req(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}${hard ? "?hard=1" : ""}`,
      { method: "DELETE", headers: headers(inst) }
    );
  },

  async listArchivedWorkspaces(inst: KlankerInstance): Promise<ArchivedWorkspaceRow[]> {
    const r = await req<{ workspaces?: WireRow[] }>(inst, "/v1/workspaces/archived", { headers: headers(inst) });
    return (r.workspaces || []).map((row) => ({
      archive_id: wstr(row.archive_id) || "",
      id: wstr(row.id) || "",
      label: wstr(row.label) || wstr(row.id) || "",
      origin_host_id: wstr(row.origin_host_id),
      archived_at: wstr(row.archived_at) || "",
    }));
  },

  async restoreArchivedWorkspace(inst: KlankerInstance, archiveId: string): Promise<WorkspaceRow | null> {
    const r = await jsonReq<{ workspace?: WireRow }>(
      inst,
      `/v1/workspaces/archived/${encodeURIComponent(archiveId)}/restore`,
      {}
    );
    return r.workspace ? mapWorkspaceRow(r.workspace) : null;
  },

  async purgeArchivedWorkspace(inst: KlankerInstance, archiveId: string): Promise<void> {
    await req(
      inst,
      `/v1/workspaces/archived/${encodeURIComponent(archiveId)}`,
      { method: "DELETE", headers: headers(inst) }
    );
  },

  async listArchivedPersonas(inst: KlankerInstance, workspace: string): Promise<ArchivedPersonaRow[]> {
    const r = await req<{ personas?: WireRow[] }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/archived`,
      { headers: headers(inst) }
    );
    return (r.personas || []).map((row) => ({
      archive_id: wstr(row.archive_id) || "",
      id: wstr(row.id) || "",
      name: wstr(row.name) || wstr(row.id) || "",
      role: wstr(row.role),
      archived_at: wstr(row.archived_at) || "",
    }));
  },

  async restoreArchivedPersona(inst: KlankerInstance, workspace: string, archiveId: string): Promise<PersonaRow | null> {
    const r = await jsonReq<{ persona?: WireRow }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/archived/${encodeURIComponent(archiveId)}/restore`,
      {}
    );
    const row = r.persona;
    if (!row) return null;
    return {
      id: wstr(row.id) || "",
      name: wstr(row.name) || wstr(row.id),
      role: wstr(row.role),
      appearance: parseLook(row.appearance) ?? undefined,
      avatar: parsePicture(row.avatar) ?? undefined,
    };
  },

  async purgeArchivedPersona(inst: KlankerInstance, workspace: string, archiveId: string): Promise<void> {
    await req(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/archived/${encodeURIComponent(archiveId)}`,
      { method: "DELETE", headers: headers(inst) }
    );
  },

  async archiveSession(inst: KlankerInstance, workspace: string, persona: string, session: string): Promise<void> {
    await jsonReq(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/sessions/${encodeURIComponent(session)}/archive`, {});
  },

  async listArchivedSessions(inst: KlankerInstance, workspace: string): Promise<ArchivedSessionRow[]> {
    const r = await req<{ sessions?: WireRow[] }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/sessions/archived`,
      { headers: headers(inst) }
    );
    return (r.sessions || []).map((row) => ({
      id: wstr(row.id) || "",
      persona: wstr(row.persona) || "",
      title: wstr(row.title) || wstr(row.id) || "",
      archived_at: wstr(row.archived_at) || "",
      last_active: wstr(row.last_active) || undefined,
    }));
  },

  async restoreArchivedSession(inst: KlankerInstance, workspace: string, sessionId: string): Promise<void> {
    await jsonReq(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/sessions/archived/${encodeURIComponent(sessionId)}/restore`, {});
  },

  async purgeArchivedSession(inst: KlankerInstance, workspace: string, sessionId: string): Promise<void> {
    await req(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/sessions/archived/${encodeURIComponent(sessionId)}`,
      { method: "DELETE", headers: headers(inst) }
    );
  },

  async listArchivedPersonalSpecialists(inst: KlankerInstance): Promise<ArchivedSpecialistRow[]> {
    const r = await req<{ specialists?: WireRow[] }>(inst, "/v1/specialists/archived", { headers: headers(inst) });
    return (r.specialists || []).map((row) => ({
      archive_id: wstr(row.archive_id) || "",
      id: wstr(row.id) || "",
      name: wstr(row.name) || wstr(row.id) || "",
      role: wstr(row.role),
      scope: "personal" as const,
      archived_at: wstr(row.archived_at) || "",
    }));
  },

  async restoreArchivedPersonalSpecialist(inst: KlankerInstance, archiveId: string): Promise<void> {
    await jsonReq(inst, `/v1/specialists/archived/${encodeURIComponent(archiveId)}/restore`, {});
  },

  async purgeArchivedPersonalSpecialist(inst: KlankerInstance, archiveId: string): Promise<void> {
    await req(
      inst,
      `/v1/specialists/archived/${encodeURIComponent(archiveId)}`,
      { method: "DELETE", headers: headers(inst) }
    );
  },

  async listPersonas(
    inst: KlankerInstance,
    workspace: string
  ): Promise<PersonaListRow[]> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    const r = await req<{ personas?: (WireRow | string)[] }>(inst, `/v1/personas${q}`, { headers: headers(inst) });
    return (r.personas || []).map((p) => mapPersonaRow(workspace, p));
  },

  /** GET /v1/specialists?workspace=<ws> — canonical specialist roster.
   *  Pre-main-client relays answered 404; only that exact generation falls
   *  back to the legacy persona list with client/default rows filtered out. */
  async listSpecialists(inst: KlankerInstance, workspace: string): Promise<SpecialistListRow[]> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    try {
      const r = await req<{ specialists?: (WireRow | string)[] }>(inst, `/v1/specialists${q}`, { headers: headers(inst) });
      return (r.specialists || []).map((p) => mapSpecialistRow(workspace, p));
    } catch (e) {
      if (!endpointMissing(e)) throw e;
      const rows = await this.listPersonas(inst, workspace);
      return rows
        .filter((row) => !["default", "main_client"].includes(row.id.trim().toLowerCase()))
        .map((row) => ({ ...row, workspace }));
    }
  },

  /** GET /v1/specialists?workspace=<ws> split by ownership scope. The flat
   *  `specialists` array remains the backward-compatible union; older relays
   *  only expose workspace personas and therefore produce no personal rows. */
  async listSpecialistsScoped(inst: KlankerInstance, workspace: string): Promise<SpecialistRoster> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    const scopedRows = (rows: (WireRow | string)[] | undefined, scope: SpecialistScope): ScopedSpecialistRow[] =>
      (rows || []).map((row) => ({ ...mapSpecialistRow(workspace, row), scope }));
    try {
      const r = await req<{
        specialists?: (WireRow | string)[];
        workspace?: (WireRow | string)[];
        personal?: (WireRow | string)[];
      }>(inst, `/v1/specialists${q}`, { headers: headers(inst) });
      if (Array.isArray(r.workspace) || Array.isArray(r.personal)) {
        const wsRows = scopedRows(r.workspace, "workspace");
        const personalRows = scopedRows(r.personal, "personal");
        return { workspace: wsRows, personal: personalRows, all: [...wsRows, ...personalRows] };
      }
      const rows = scopedRows(r.specialists, "workspace");
      return { workspace: rows, personal: [], all: rows };
    } catch (e) {
      if (!endpointMissing(e)) throw e;
      const rows = await this.listSpecialists(inst, workspace);
      const wsRows = rows.map((row) => ({ ...row, scope: "workspace" as const }));
      return { workspace: wsRows, personal: [], all: wsRows };
    }
  },

  /** POST /v1/specialists — create one specialist in the explicitly chosen
   *  ownership scope. Workspace scope uses the workspace persona manifest;
   *  personal scope writes the user-plane roster. */
  async createSpecialist(
    inst: KlankerInstance,
    workspace: string,
    scope: SpecialistScope,
    fields: SpecialistWriteFields
  ): Promise<ScopedSpecialistRow> {
    const q = `?workspace=${encodeURIComponent(workspace)}&scope=${encodeURIComponent(scope)}`;
    const id = (fields.id || fields.slug || "").trim();
    const r = await jsonReq<{ specialist?: WireRow }>(inst, `/v1/specialists${q}`, {
      ...specialistWireFields(scope, fields),
      ...(id ? { id } : {}),
      workspace,
      scope,
      role: "specialist",
    });
    if (!r.specialist) throw new Error("relay returned no specialist");
    return { ...mapSpecialistRow(workspace, r.specialist), scope };
  },

  /** PATCH /v1/specialists/<id> — mutate a scoped specialist without
   *  crossing the user/workspace boundary. */
  async patchSpecialist(
    inst: KlankerInstance,
    workspace: string,
    scope: SpecialistScope,
    id: string,
    patch: SpecialistWriteFields
  ): Promise<ScopedSpecialistRow> {
    const q = `?workspace=${encodeURIComponent(workspace)}&scope=${encodeURIComponent(scope)}`;
    const r = await req<{ specialist?: WireRow }>(inst, `/v1/specialists/${encodeURIComponent(id)}${q}`, {
      method: "PATCH",
      headers: headers(inst, true),
      body: JSON.stringify({ ...specialistWireFields(scope, patch), workspace, scope }),
    });
    if (!r.specialist) throw new Error("relay returned no specialist");
    return { ...mapSpecialistRow(workspace, r.specialist), scope };
  },

  /** DELETE /v1/specialists/<id> — remove a scoped specialist. */
  async deleteSpecialist(inst: KlankerInstance, workspace: string, scope: SpecialistScope, id: string, hard = false): Promise<void> {
    const q = `?workspace=${encodeURIComponent(workspace)}&scope=${encodeURIComponent(scope)}${hard ? "&hard=1" : ""}`;
    await req(inst, `/v1/specialists/${encodeURIComponent(id)}${q}`, { method: "DELETE", headers: headers(inst) });
  },

  /** GET /v1/devices — authenticated owner's replicas grouped under the
   *  canonical user-plane uid. */
  async listOwnerDeviceFleet(inst: KlankerInstance, options: ApiRequestOptions = {}): Promise<OwnerDeviceFleet> {
    const r = await req<{ uid?: string; devices?: OwnerDeviceRow[]; workspaces?: OwnerDeviceFleet["workspaces"] }>(inst, "/v1/devices", { headers: headers(inst) }, options);
    return { uid: (r.uid || "").trim(), devices: r.devices || [], workspaces: r.workspaces || [] };
  },

  /** GET /v1/devices — authenticated owner's devices/replicas. */
  async listOwnerDevices(inst: KlankerInstance): Promise<OwnerDeviceRow[]> {
    return (await this.listOwnerDeviceFleet(inst)).devices;
  },

  /** POST /v1/devices/<device_id>/revoke — revoke one authenticated-user device. */
  async revokeOwnerDevice(inst: KlankerInstance, deviceId: string, options: ApiRequestOptions = {}): Promise<void> {
    await req(inst, `/v1/devices/${encodeURIComponent(deviceId)}/revoke`, { method: "POST", headers: headers(inst) }, options);
  },

  /** DELETE /v1/devices/<device_id> — permanently remove one revoked owner device row. */
  async deleteOwnerDevice(inst: KlankerInstance, deviceId: string, options: ApiRequestOptions = {}): Promise<void> {
    await req(inst, `/v1/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE", headers: headers(inst) }, options);
  },

  /** POST /v1/devices/<target_id>/disconnect — cleanly disconnect a hub link, remote device, or self. */
  async disconnectOwnerDevice(inst: KlankerInstance, targetId: string, options: ApiRequestOptions = {}): Promise<{ ok: boolean; disconnected?: string }> {
    return req<{ ok: boolean; disconnected?: string }>(
      inst,
      `/v1/devices/${encodeURIComponent(targetId)}/disconnect`,
      { method: "POST", headers: headers(inst) },
      options,
    );
  },

  /** POST /v1/devices/<target_id>/make-hub — switch the active sync hub to this or another device. */
  async makeDeviceHub(
    inst: KlankerInstance,
    targetId: string,
    hubUrl?: string,
    options: ApiRequestOptions = {},
  ): Promise<{ ok: boolean; hub_host_id?: string; switched?: boolean; pending?: boolean; unchanged?: boolean; error?: string }> {
    return req<{ ok: boolean; hub_host_id?: string; switched?: boolean; pending?: boolean; unchanged?: boolean; error?: string }>(
      inst,
      `/v1/devices/${encodeURIComponent(targetId)}/make-hub`,
      {
        method: "POST",
        headers: headers(inst, Boolean(hubUrl)),
        ...(hubUrl ? { body: JSON.stringify({ hub_url: hubUrl }) } : {}),
      },
      options,
    );
  },

  /** PATCH /v1/devices/<id> — canonical owner-machine mutation. New relays
   *  route either host_id or device_id; callers pass the most canonical id
   *  they have. */
  async patchOwnerDevice(
    inst: KlankerInstance,
    deviceId: string,
    patch: { label?: string; display_name?: string; sync_mode?: string; excluded_workspaces?: string[] },
    options: ApiRequestOptions = {}
  ): Promise<OwnerDeviceRow | null> {
    const r = await req<OwnerDeviceRow & { ok?: boolean }>(inst, `/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      headers: headers(inst, true),
      body: JSON.stringify(patch),
    }, options);
    return r && typeof r === "object" ? r : null;
  },

  /** Rename one canonical owner machine fleet-wide. */
  async renameOwnerDevice(
    inst: KlankerInstance,
    deviceId: string,
    name: string,
    options: ApiRequestOptions = {}
  ): Promise<OwnerDeviceRow | null> {
    const label = name.trim();
    return this.patchOwnerDevice(inst, deviceId, { label, display_name: label }, options);
  },

  /** GET /v1/sync/status — calm fleet sync phase plus per-workspace planes. */
  async fetchSyncStatus(inst: KlankerInstance, options: ApiRequestOptions = {}): Promise<SyncStatus> {
    return req<SyncStatus>(inst, "/v1/sync/status", { headers: headers(inst) }, options);
  },

  /** GET /v1/main-client — singular user-plane Main-Klanker profile. */
  async getMainClient(inst: KlankerInstance): Promise<MainClientProfile> {
    try {
      const r = await req<{ main_client?: MainClientProfile }>(inst, "/v1/main-client", { headers: headers(inst) });
      if (!r.main_client) throw new Error("relay returned no main_client profile");
      return r.main_client;
    } catch (e) {
      if (endpointMissing(e)) throw new Error(MAIN_CLIENT_ENDPOINT_UNAVAILABLE);
      throw e;
    }
  },

  /** PATCH /v1/main-client — mutate only the user-plane profile fields. */
  async patchMainClient(inst: KlankerInstance, patch: Partial<Pick<MainClientProfile, "name" | "avatar" | "default_model" | "system_prompt" | "voice_profile">>): Promise<MainClientProfile> {
    try {
      const r = await req<{ main_client?: MainClientProfile }>(inst, "/v1/main-client", {
        method: "PATCH",
        headers: headers(inst, true),
        body: JSON.stringify(patch),
      });
      if (!r.main_client) throw new Error("relay returned no main_client profile");
      return r.main_client;
    } catch (e) {
      if (endpointMissing(e)) throw new Error(MAIN_CLIENT_ENDPOINT_UNAVAILABLE);
      throw e;
    }
  },

  /** POST /v1/workspaces/<ws>/personas — upsert the persona manifest
   *  (name/role/system_append; wire field for the system prompt fragment
   *  is `system_append`). Verify-after-write: relays that predate manifest
   *  updates silently no-op on existing personas — the re-read must show
   *  the saved fields or this throws loudly (klanker#161 U06). */
  async savePersona(
    inst: KlankerInstance,
    workspace: string,
    id: string,
    fields: {
      name?: string;
      role?: string;
      system_append?: string;
      notes?: string;
      accepts_messages?: boolean;
      allow_peers?: string[] | null;
      appearance?: BlockLook;
      /** `null` clears a picture. Omit the field to leave it. */
      avatar?: PersonaPicture | null;
    }
  ): Promise<{ id: string; name?: string; role?: string; system_append?: string }> {
    await jsonReq(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/personas`, {
      id,
      // Creation omits `name` when the user left it empty so the relay is
      // the authority that materializes the next real `Klanker #N`. An
      // explicit empty string still means "clear this existing name" in the
      // editor and is verified exactly.
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      role: fields.role || "",
      system_append: fields.system_append || "",
      notes: fields.notes || "",
      accepts_messages: fields.accepts_messages !== false,
      ...(fields.allow_peers !== undefined ? { allow_peers: fields.allow_peers } : {}),
      ...(fields.appearance ? { appearance: fields.appearance } : {}),
      ...(fields.avatar !== undefined ? { avatar: fields.avatar } : {}),
    });
    const rows = await this.listPersonas(inst, workspace);
    const row = rows.find((r) => r.id === id);
    // row.name falls back to the id client-side when a legacy manifest is
    // unnamed. Therefore an omitted create-time name is only verified when
    // the read-back carries a real non-id name — no client-side stand-in.
    const nameOk = !!row && (fields.name !== undefined
      ? (row.name || row.id) === (fields.name || row.id)
      : !!row.name && row.name !== row.id);
    const roleOk = !!row && (row.role || "") === (fields.role || "");
    const appendOk = !!row && (row.system_append || "") === (fields.system_append || "");
    if (!row || !nameOk || !roleOk || !appendOk) {
      throw new Error("relay did not persist the Klanker update — it needs a newer agents-relay (update endpoint)");
    }
    return { id: row.id, name: row.name, role: row.role, system_append: row.system_append };
  },

  /** Upsert one workspace team manifest in the ordinary persona lane. */
  async saveTeam(
    inst: KlankerInstance,
    workspace: string,
    id: string,
    fields: {
      name?: string;
      members: string[];
      lead: string;
      limit?: number;
      system_append?: string;
    }
  ): Promise<{ id: string; name?: string; team?: TeamManifest }> {
    const team: TeamManifest = {
      members: fields.members.map((row) => row.trim()).filter(Boolean),
      lead: fields.lead.trim(),
      limit: fields.limit ?? 12,
    };
    await jsonReq(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/personas`, {
      id,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      system_append: fields.system_append || "",
      accepts_messages: true,
      team,
    });
    const rows = await this.listPersonas(inst, workspace);
    const row = rows.find((r) => r.id === id);
    const sameMembers = !!row?.team && row.team.members.join("\u0000") === team.members.join("\u0000");
    const appendOk = !!row && (row.system_append || "") === (fields.system_append || "");
    if (!row || !sameMembers || row.team?.lead !== team.lead || row.team?.limit !== team.limit || !appendOk) {
      throw new Error("relay did not persist the team update — it needs a newer agents-relay");
    }
    return { id: row.id, name: row.name, team: row.team };
  },

  /** POST /v1/teams/<team>/start — a new ordinary chat led by the team lead. */
  async startTeam(
    inst: KlankerInstance,
    team: string,
    fields: { workspace: string; text: string; provider?: string; model?: string }
  ): Promise<{ ok: boolean; session: string }> {
    const r = await jsonReq<{ ok?: boolean; session?: string }>(inst, `/v1/teams/${encodeURIComponent(team)}/start`, {
      workspace: fields.workspace,
      text: fields.text,
      ...(fields.provider ? { provider: fields.provider } : {}),
      ...(fields.model ? { model: fields.model } : {}),
    });
    const session = wstr(r.session) || "";
    if (!session) throw new Error("relay returned no team session");
    return { ok: r.ok !== false, session };
  },

  /** A team for one chat; nothing is saved but the chat. */
  async startTeamChat(
    inst: KlankerInstance,
    workspace: string,
    order: { text: string; members: string[]; how?: string; limit?: number; provider?: string; model?: string },
  ): Promise<{ session: string; lead: string }> {
    const r = await jsonReq<{ session?: string }>(inst, "/v1/teams/start", {
      workspace,
      text: order.text,
      members: order.members,
      ...(order.how ? { how: order.how } : {}),
      ...(order.limit ? { limit: order.limit } : {}),
      ...(order.provider ? { provider: order.provider } : {}),
      ...(order.model ? { model: order.model } : {}),
    });
    const session = wstr(r.session) || "";
    if (!session) throw new Error("relay returned no team session");
    return { session, lead: order.members[0] };
  },

  /** Store the look and the picture on the instance. The relay manifest
   *  is not given these fields. A read-back must show the look. */
  async saveFace(
    inst: KlankerInstance,
    workspace: string,
    id: string,
    face: { appearance: BlockLook; avatar?: PersonaPicture | null },
  ): Promise<void> {
    await jsonReq(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/personas`, {
      id,
      appearance: face.appearance,
      ...(face.avatar !== undefined ? { avatar: face.avatar } : {}),
    });
    const rows = await this.listPersonas(inst, workspace);
    const row = rows.find((r) => r.id === id);
    if (!row?.appearance || row.appearance.seed !== face.appearance.seed || row.appearance.hue !== face.appearance.hue) {
      throw new Error("The look was not saved.");
    }
    if (face.avatar !== undefined) {
      const wanted = face.avatar?.data || "";
      const got = row.avatar?.data || "";
      if (wanted !== got) throw new Error("The picture was not saved.");
    }
  },

  /** GET /v1/workspaces/<ws>/inbox — per-persona handoff/unread counts +
   *  recent handoff events for the sidebar contacts badges. null when the
   *  relay predates the feed or denies it (ws_member tokens). */
  async wsInbox(inst: KlankerInstance, workspace: string): Promise<WsInbox | null> {
    try {
      const r = await req<{ personas?: WsInbox["personas"]; recent?: WsInbox["recent"] }>(
        inst,
        `/v1/workspaces/${encodeURIComponent(workspace)}/inbox`,
        { headers: headers(inst) }
      );
      return { personas: r.personas || {}, recent: r.recent || [] };
    } catch {
      return null;
    }
  },

  /** GET /v1/workspaces/<ws>/personas/<p>/inbox — full task rows incl.
   *  reply_summary (the ws-wide inbox `recent` feed flattens events and
   *  drops them; the tab enriches rows from here). */
  async personaInboxTasks(inst: KlankerInstance, workspace: string, persona: string): Promise<InboxTask[]> {
    try {
      const r = await req<{ tasks?: WireRow[]; inbox?: WireRow[] }>(
        inst,
        `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/inbox`,
        { headers: headers(inst) }
      );
      const rows = r.tasks || r.inbox || [];
      return rows.map((t) => ({
        id: wstr(t.id) || "",
        title: wstr(t.title),
        note: wstr(t.note),
        status: wstr(t.status),
        owner: wstr(t.owner),
        reply_summary: wstr(t.reply_summary),
        created_at: wstr(t.created_at),
        updated_at: wstr(t.updated_at),
        wake: t.wake === true,
      })).filter((t) => t.id);
    } catch {
      return [];
    }
  },

  /** POST /v1/workspaces/<ws>/personas/<p>/inbox — create a task/handoff. */
  async createInboxTask(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    fields: { title: string; note?: string }
  ): Promise<InboxTask> {
    const r = await jsonReq<{ task?: WireRow }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/inbox`,
      { title: fields.title, note: fields.note || "" }
    );
    const t = r.task || {};
    return { id: wstr(t.id) || "", title: fields.title, note: fields.note, status: wstr(t.status) || "open" };
  },

  /** POST /v1/workspaces/<ws>/personas/<p>/inbox/<task>/handoff — pass the
   *  task to a peer persona; wake=1 spawns its turn immediately
   *  (klanker#169 U15). */
  async handoffInboxTask(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    task: string,
    fields: { to: string; note?: string; wake?: boolean }
  ): Promise<void> {
    const wake = fields.wake ? "?wake=1" : "";
    await jsonReq(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/inbox/${encodeURIComponent(task)}/handoff${wake}`,
      { to: fields.to, note: fields.note || "" }
    );
  },

  /** Server-side sessions for (workspace, persona). */
  async listSessions(
    inst: KlankerInstance,
    workspace: string,
    persona: string
  ): Promise<SessionListRow[]> {
    try {
      const r = await req<{ sessions?: WireRow[] }>(
        inst,
        `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/sessions`,
        { headers: headers(inst) }
      );
      return (r.sessions || []).map(mapSessionListRow).filter(isListedChat);
    } catch (e) {
      // Only "not there" means no chats. A server that is starting or away
      // must not leave an empty list behind.
      if (e instanceof Error && /^404\b/.test(e.message)) return [];
      throw e;
    }
  },

  async deleteSession(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    session: string,
    keepalive = false
  ): Promise<void> {
    await req(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/sessions/${encodeURIComponent(session)}`,
      { method: "DELETE", headers: headers(inst), keepalive }
    );
  },

  /** Rename a session when the relay supports custom titles. Current relay
   *  versions derive titles from the first user message and have no rename
   *  route; route-absence statuses therefore report `server: false` so the
   *  caller can keep its local title overlay, while real backend failures
   *  still reject and roll back. */
  async renameSession(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    session: string,
    title: string
  ): Promise<{ server: boolean }> {
    try {
      await req(
        inst,
        `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/sessions/${encodeURIComponent(session)}`,
        { method: "PATCH", headers: headers(inst, true), body: JSON.stringify({ title }) }
      );
      return { server: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/^(404|405|501):/.test(msg)) return { server: false };
      throw e;
    }
  },

  /** Provider manifests known to the host loop. Successful fetches are
   *  cached per instance so an offline host still shows its last rows
   *  (marked via `stale`). */
  async listProviders(inst: KlankerInstance): Promise<{ rows: ProviderRow[]; stale: boolean; hidden: string[] }> {
    const cacheKey = `klanker.providers.${inst.id}`;
    try {
      const r = await req<{ providers?: WireRow[]; hidden?: unknown[] }>(inst, "/v1/providers", { headers: headers(inst) });
      const rows = (r.providers || [])
        .map((p) => ({
          name: wstr(p.name) || "",
          label: wstr(p.label),
          kind: wstr(p.kind),
          model: wstr(p.model),
          when: wstr(p.when),
          models: Array.isArray(p.models)
            ? p.models.filter((m): m is string => typeof m === "string" && m !== "")
            : undefined,
          mode: wstr(p.mode),
          modes: Array.isArray(p.modes)
            ? p.modes.filter((m): m is string => typeof m === "string")
            : undefined,
          thought_level: wstr(p.thought_level),
          thought_levels: Array.isArray(p.thought_levels)
            ? p.thought_levels.filter((m): m is string => typeof m === "string" && m !== "")
            : undefined,
          speed: wstr(p.speed),
          speeds: Array.isArray(p.speeds)
            ? p.speeds.filter((m): m is string => typeof m === "string" && m !== "")
            : undefined,
          commands: agentCommands(p.commands),
          source: wstr(p.source),
          configurable: wbool(p.configurable),
          command: wstr(p.command),
          error: wstr(p.error),
          // Auth/endpoint metadata (klanker#169 U15): ProvidersPanel needs
          // these for key badges, ACP login hints and the Edit prefill —
          // stripping them here made every provider look keyless.
          url: wstr(p.url),
          url_env: wstr(p.url_env),
          key_env: wstr(p.key_env),
          key_configured: wbool(p.key_configured),
          auto_discover: wbool(p.auto_discover),
          key_required: wbool(p.key_required),
          key_present: wbool(p.key_present),
          models_ts: wnum(p.models_ts),
          models_error: wstr(p.models_error),
          model_names: wstrmap(p.model_names),
          shadows_builtin: wbool(p.shadows_builtin),
          auth_methods: Array.isArray(p.auth_methods)
            ? p.auth_methods.filter((m): m is string => typeof m === "string")
            : undefined,
          auth_required: wbool(p.auth_required),
        }))
        .filter((p) => p.name);
      try {
        localStorage.setItem(cacheKey, JSON.stringify(rows));
      } catch {}
      const serverHidden = Array.isArray(r.hidden)
        ? r.hidden.filter((n): n is string => typeof n === "string" && n.trim() !== "")
        : undefined;
      const hidden = mergeHiddenProviders(serverHidden);
      return { rows, stale: false, hidden };
    } catch {
      const cached = this.cachedProviders(inst);
      return { rows: cached, stale: cached.length > 0, hidden: readHiddenProviders() };
    }
  },

  /** Last fetched provider rows for this instance; [] when never seen. */
  cachedProviders(inst: KlankerInstance): ProviderRow[] {
    try {
      const raw = localStorage.getItem(`klanker.providers.${inst.id}`);
      const list = raw ? (JSON.parse(raw) as ProviderRow[]) : [];
      return Array.isArray(list) ? list.filter((p) => p && p.name) : [];
    } catch {
      return [];
    }
  },

  /** GET /v1/remote/dev-<id>/v1/providers through the local relay's mount
   *  (klanker#152): the provider manifest of a ws member host for the
   *  host-scoped chat picker — never proxied into a different host's chat.
   *  Successful fetches cache per mount id so an offline member still
   *  shows its last rows (marked stale); a member that never answered
   *  yields empty rows. */
  async listRemoteProviders(deviceId: string, opts?: { refresh?: boolean }): Promise<{ rows: ProviderRow[]; stale: boolean }> {
    const mount = remoteMountId(deviceId);
    const cacheKey = `klanker.providers.${mount}`;
    try {
      const r = await localRelayJson<{ providers?: WireRow[] }>(
        `/v1/remote/${encodeURIComponent(mount)}/v1/providers${opts?.refresh ? "?refresh=1" : ""}`
      );
      const rows = (r.providers || [])
        .map((p) => ({
          name: wstr(p.name) || "",
          label: wstr(p.label),
          kind: wstr(p.kind),
          model: wstr(p.model),
          when: wstr(p.when),
          models: Array.isArray(p.models)
            ? p.models.filter((m): m is string => typeof m === "string" && m !== "")
            : undefined,
          mode: wstr(p.mode),
          modes: Array.isArray(p.modes)
            ? p.modes.filter((m): m is string => typeof m === "string")
            : undefined,
          thought_level: wstr(p.thought_level),
          thought_levels: Array.isArray(p.thought_levels)
            ? p.thought_levels.filter((m): m is string => typeof m === "string" && m !== "")
            : undefined,
          speed: wstr(p.speed),
          speeds: Array.isArray(p.speeds)
            ? p.speeds.filter((m): m is string => typeof m === "string" && m !== "")
            : undefined,
          commands: agentCommands(p.commands),
          source: wstr(p.source),
          configurable: wbool(p.configurable),
          command: wstr(p.command),
          error: wstr(p.error),
          // Auth/endpoint metadata (klanker#169 U15): ProvidersPanel needs
          // these for key badges, ACP login hints and the Edit prefill —
          // stripping them here made every provider look keyless.
          url: wstr(p.url),
          url_env: wstr(p.url_env),
          key_env: wstr(p.key_env),
          key_configured: wbool(p.key_configured),
          auto_discover: wbool(p.auto_discover),
          key_required: wbool(p.key_required),
          key_present: wbool(p.key_present),
          models_ts: wnum(p.models_ts),
          models_error: wstr(p.models_error),
          model_names: wstrmap(p.model_names),
          shadows_builtin: wbool(p.shadows_builtin),
          auth_methods: Array.isArray(p.auth_methods)
            ? p.auth_methods.filter((m): m is string => typeof m === "string")
            : undefined,
          auth_required: wbool(p.auth_required),
        }))
        .filter((p) => p.name);
      try {
        localStorage.setItem(cacheKey, JSON.stringify(rows));
      } catch {}
      return { rows, stale: false };
    } catch {
      const cached = this.cachedHostProviders(deviceId);
      return { rows: cached, stale: cached.length > 0 };
    }
  },

  /** Last fetched provider rows for a remote member host (dev-<id> mount
   *  cache); [] when never seen. */
  cachedHostProviders(deviceId: string): ProviderRow[] {
    try {
      const raw = localStorage.getItem(`klanker.providers.${remoteMountId(deviceId)}`);
      const list = raw ? (JSON.parse(raw) as ProviderRow[]) : [];
      return Array.isArray(list) ? list.filter((p) => p && p.name) : [];
    } catch {
      return [];
    }
  },

  /** POST /v1/providers — writes a manifest under <host>/providers
   *  (agents-relay#36). Throws on env-managed name collisions. */
  async addProvider(
    inst: KlankerInstance,
    body: {
      name: string;
      kind?: string;
      label?: string;
      url?: string;
      url_env?: string;
      key_env?: string;
      key_required?: boolean;
      auto_discover?: boolean;
      model?: string;
      models?: string[];
      command?: string;
    }
  ): Promise<ProviderRow> {
    const r = await jsonReq<{ provider?: ProviderRow }>(inst, "/v1/providers", body);
    return r.provider || ({ name: body.name } as ProviderRow);
  },

  async deleteProvider(inst: KlankerInstance, name: string): Promise<void> {
    await req(inst, `/v1/providers/${encodeURIComponent(name)}`, {
      method: "DELETE",
      headers: headers(inst),
    });
  },

  /** Hide or unhide an env/built-in provider. Newer relays persist this
   *  host-side; older relays 404/501 and the localStorage mirror is the
   *  supported fallback, never a hard failure. */
  async setProviderHidden(inst: KlankerInstance, name: string, hidden: boolean): Promise<void> {
    const writeLocal = () => {
      const cur = readHiddenProviders();
      writeHiddenProviders(hidden ? [...cur, name] : cur.filter((n) => n !== name));
    };
    try {
      await jsonReq(inst, "/v1/providers/hidden", { name, hidden });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/^(404|405|501):/.test(msg)) throw e;
    }
    writeLocal();
  },

  /** Restore every hidden built-in provider. Server and local fallback are
   *  both cleared so a relay upgrade never resurrects stale client state. */
  async restoreHiddenProviders(inst: KlankerInstance): Promise<void> {
    try {
      await jsonReq(inst, "/v1/providers/hidden", { restore: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/^(404|405|501):/.test(msg)) throw e;
    }
    writeHiddenProviders([]);
  },

  /** GET /v1/providers/<name>/probe — health/auth status for the settings
   *  test button. Missing on older relays → null. */
  async probeProvider(
    inst: KlankerInstance,
    name: string
  ): Promise<{ status?: string; detail?: string; models?: string[]; modes?: string[] } | null> {
    try {
      return await req(inst, `/v1/providers/${encodeURIComponent(name)}/probe`, {
        headers: headers(inst),
      });
    } catch {
      return null;
    }
  },

  /** Optional GET /v1/providers/agents — auto-detected ACP agents. Older
   *  relays omit the endpoint; null is the explicit graceful-fallback state. */
  async listProviderAgents(inst: KlankerInstance): Promise<unknown[] | null> {
    try {
      const r = await req<{ agents?: unknown[]; rows?: unknown[] }>(inst, "/v1/providers/agents", {
        headers: headers(inst),
      });
      return r.agents || r.rows || [];
    } catch {
      return null;
    }
  },

  /** POST /v1/providers/agents/<id>/install — starts the allowlisted installer
   *  job for a curated ACP agent (operator-only on the relay). */
  async installProviderAgent(inst: KlankerInstance, agentId: string): Promise<{ job: AgentInstallJob }> {
    return req<{ job: AgentInstallJob }>(inst, `/v1/providers/agents/${encodeURIComponent(agentId)}/install`, {
      method: "POST",
      headers: headers(inst, true),
      body: "{}",
    });
  },

  async getProviderAgentInstall(inst: KlankerInstance, agentId: string, jobId?: string): Promise<{ job: AgentInstallJob }> {
    const qs = jobId ? `?job_id=${encodeURIComponent(jobId)}` : "";
    return req<{ job: AgentInstallJob }>(inst, `/v1/providers/agents/${encodeURIComponent(agentId)}/install${qs}`, {
      headers: headers(inst),
    });
  },

  async startProviderAgentAuth(inst: KlankerInstance, agentId: string): Promise<{ session: AgentAuthSession }> {
    return req<{ session: AgentAuthSession }>(inst, `/v1/providers/agents/${encodeURIComponent(agentId)}/auth/start`, {
      method: "POST",
      headers: headers(inst, true),
      body: "{}",
    });
  },

  async getProviderAgentAuthStatus(inst: KlankerInstance, agentId: string, sessionId: string): Promise<{ session: AgentAuthSession }> {
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
    return req<{ session: AgentAuthSession }>(inst, `/v1/providers/agents/${encodeURIComponent(agentId)}/auth/status${qs}`, {
      headers: headers(inst),
    });
  },

  async submitProviderAgentAuthCode(inst: KlankerInstance, agentId: string, sessionId: string, code: string): Promise<{ session: AgentAuthSession }> {
    return req<{ session: AgentAuthSession }>(inst, `/v1/providers/agents/${encodeURIComponent(agentId)}/auth/submit`, {
      method: "POST",
      headers: headers(inst, true),
      body: JSON.stringify({ session_id: sessionId, code }),
    });
  },

  async cancelProviderAgentAuth(inst: KlankerInstance, agentId: string, sessionId: string): Promise<{ ok: boolean }> {
    return req<{ ok: boolean }>(inst, `/v1/providers/agents/${encodeURIComponent(agentId)}/auth/cancel`, {
      method: "POST",
      headers: headers(inst, true),
      body: JSON.stringify({ session_id: sessionId }),
    });
  },

  /** Host-side {provider,model} stars (agents-relay#39). Older relays 404 —
   *  localStorage keeps the stars per instance in that case. */
  async listFavorites(inst: KlankerInstance): Promise<ModelPick[]> {
    const cacheKey = `klanker.favorites.${inst.id}`;
    try {
      const r = await req<{ favorites?: ModelPick[] }>(inst, "/v1/favorites", {
        headers: headers(inst),
      });
      const rows = (r.favorites || []).filter((f) => f && f.provider);
      try {
        localStorage.setItem(cacheKey, JSON.stringify(rows));
      } catch {}
      return rows;
    } catch {
      try {
        const raw = localStorage.getItem(cacheKey);
        const list = raw ? (JSON.parse(raw) as ModelPick[]) : [];
        return Array.isArray(list) ? list.filter((f) => f && f.provider) : [];
      } catch {
        return [];
      }
    }
  },

  async starFavorite(inst: KlankerInstance, provider: string, model: string, star: boolean): Promise<ModelPick[]> {
    const cacheKey = `klanker.favorites.${inst.id}`;
    try {
      const r = await jsonReq<{ favorites?: ModelPick[] }>(inst, "/v1/favorites", {
        provider,
        model,
        star,
      });
      const rows = (r.favorites || []).filter((f) => f && f.provider);
      try {
        localStorage.setItem(cacheKey, JSON.stringify(rows));
      } catch {}
      return rows;
    } catch {
      const rows = await this.listFavorites(inst);
      const next = star
        ? [{ provider, model }, ...rows.filter((f) => !(f.provider === provider && f.model === model))]
        : rows.filter((f) => !(f.provider === provider && f.model === model));
      try {
        localStorage.setItem(cacheKey, JSON.stringify(next));
      } catch {}
      return next;
    }
  },

  /** Replace the whole favorites list (POST /v1/favorites {favorites: [...]},
   *  agents-relay#39). Mirrors the result into the same localStorage cache
   *  starFavorite uses so the offline fallback stays coherent. */
  async setFavorites(inst: KlankerInstance, favorites: ModelPick[]): Promise<ModelPick[]> {
    const cacheKey = `klanker.favorites.${inst.id}`;
    const clean = favorites.filter((f) => f && f.provider);
    const r = await jsonReq<{ favorites?: ModelPick[] }>(inst, "/v1/favorites", {
      favorites: clean,
    });
    const rows = (r.favorites || []).filter((f) => f && f.provider);
    try {
      localStorage.setItem(cacheKey, JSON.stringify(rows));
    } catch {}
    return rows;
  },

  /** Unstar one pick via DELETE /v1/favorites (body or query carries
   *  provider/model; agents-relay#39). Throws on transport failure — the
   *  caller decides whether to fall back to the star POST shape. */
  async deleteFavorite(inst: KlankerInstance, provider: string, model: string): Promise<ModelPick[]> {
    const cacheKey = `klanker.favorites.${inst.id}`;
    const r = await req<{ favorites?: ModelPick[] }>(inst, "/v1/favorites", {
      method: "DELETE",
      headers: headers(inst, true),
      body: JSON.stringify({ provider, model }),
    });
    const rows = (r.favorites || []).filter((f) => f && f.provider);
    try {
      localStorage.setItem(cacheKey, JSON.stringify(rows));
    } catch {}
    return rows;
  },

  /** VAPID public key for web push; null when the relay predates push. */
  async pushVapidKey(inst: KlankerInstance): Promise<string | null> {
    try {
      const r = await req<{ key?: string; publicKey?: string }>(inst, "/v1/push/vapid-key", {
        headers: headers(inst),
      });
      return r.key || r.publicKey || null;
    } catch {
      return null;
    }
  },

  /** Register a Web Push subscription for this ws/persona (relay#push). */
  async pushSubscribe(
    inst: KlankerInstance,
    body: { workspace?: string; persona?: string; subscription: unknown }
  ): Promise<void> {
    await jsonReq(inst, "/v1/push/subscribe", body);
  },

  /** Remove this browser endpoint from the relay push registry. */
  async pushUnsubscribe(inst: KlankerInstance, endpoint: string, workspace?: string): Promise<void> {
    await jsonReq(inst, "/v1/push/unsubscribe", {
      endpoint,
      ...(workspace ? { workspace } : {}),
    });
  },

  /** Unified notification feed (agents-relay#52). Older relays without the
   *  route degrade to an empty feed instead of breaking the shell. */
  async listNotifications(
    inst: KlankerInstance,
    opts: { workspace?: string; unread?: boolean; type?: string; limit?: number } = {}
  ): Promise<{ items: NotificationItem[]; unread_count: number; total: number }> {
    const qs = new URLSearchParams();
    if (opts.unread !== undefined) qs.set("unread", opts.unread ? "1" : "0");
    if (opts.type) qs.set("type", opts.type);
    if (opts.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    try {
      const r = await req<{
        items?: unknown;
        notifications?: unknown;
        unread_count?: unknown;
        total?: unknown;
      }>(inst, notificationsPath(opts.workspace || "", suffix), { headers: headers(inst) });
      const rawItems = Array.isArray(r.items) ? r.items : Array.isArray(r.notifications) ? r.notifications : [];
      const items = rawItems
        .map(normalizeNotificationItem)
        .filter((item): item is NotificationItem => !!item);
      return {
        items,
        unread_count: typeof r.unread_count === "number" ? r.unread_count : items.filter((item) => !item.read && !item.dismissed).length,
        total: typeof r.total === "number" ? r.total : items.length,
      };
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("404")) return { items: [], unread_count: 0, total: 0 };
      throw e;
    }
  },

  async markNotificationRead(
    inst: KlankerInstance,
    id: string,
    read = true,
    workspace?: string
  ): Promise<NotificationItem | null> {
    const r = await jsonReq<{ item?: unknown; notification?: unknown }>(
      inst,
      notificationsPath(workspace || "", `/${encodeURIComponent(id)}/read`),
      { read }
    );
    return normalizeNotificationItem(r.item ?? r.notification ?? r);
  },

  async dismissNotification(inst: KlankerInstance, id: string, workspace?: string): Promise<NotificationItem | null> {
    const r = await jsonReq<{ item?: unknown; notification?: unknown }>(
      inst,
      notificationsPath(workspace || "", `/${encodeURIComponent(id)}/dismiss`),
      {}
    );
    return normalizeNotificationItem(r.item ?? r.notification ?? r);
  },

  async markAllNotificationsRead(inst: KlankerInstance, workspace?: string): Promise<number> {
    const r = await jsonReq<{ count?: unknown; updated?: unknown }>(
      inst,
      notificationsPath(workspace || "", "/read-all"),
      {}
    );
    const count = typeof r.count === "number" ? r.count : typeof r.updated === "number" ? r.updated : 0;
    return count;
  },

  async getNotificationSettings(inst: KlankerInstance): Promise<NotificationSettingsBundle | null> {
    try {
      const r = await req<Record<string, unknown>>(inst, "/v1/notifications/prefs", { headers: headers(inst) });
      return parseNotificationSettingsBundle(r);
    } catch (e) {
      if (e instanceof Error && (e.message.startsWith("403") || e.message.startsWith("404"))) return null;
      throw e;
    }
  },

  async saveNotificationSettings(
    inst: KlankerInstance,
    prefs: Partial<NotificationPrefs>
  ): Promise<NotificationSettingsBundle> {
    const r = await req<Record<string, unknown>>(inst, "/v1/notifications/prefs", {
      method: "PUT",
      headers: headers(inst, true),
      body: JSON.stringify(prefs),
    });
    return parseNotificationSettingsBundle(r);
  },

  async configureNotificationChannel(
    inst: KlankerInstance,
    platform: "telegram" | "discord",
    payload: { bot_token?: string; clear_token?: boolean; target?: string; enabled?: boolean }
  ): Promise<NotificationSettingsBundle> {
    const r = await req<Record<string, unknown>>(inst, `/v1/notifications/channels/${encodeURIComponent(platform)}`, {
      method: "POST",
      headers: headers(inst, true),
      body: JSON.stringify(payload),
    });
    return parseNotificationSettingsBundle(r);
  },

  async testNotificationChannel(
    inst: KlankerInstance,
    channel: "in_app" | "web_push" | "telegram" | "discord"
  ): Promise<{ ok: boolean; channel: string; result: { status: string; error?: string; count?: number; target?: string } }> {
    const r = await req<Record<string, unknown>>(inst, "/v1/notifications/test", {
      method: "POST",
      headers: headers(inst, true),
      body: JSON.stringify({ channel }),
    });
    const res = (r && typeof r.result === "object" && r.result ? r.result : {}) as Record<string, unknown>;
    return {
      ok: r?.ok !== false,
      channel: typeof r?.channel === "string" ? r.channel : channel,
      result: {
        status: typeof res.status === "string" ? res.status : "unknown",
        error: typeof res.error === "string" ? res.error : undefined,
        count: typeof res.count === "number" ? res.count : undefined,
        target: typeof res.target === "string" ? res.target : undefined,
      },
    };
  },

  async getNotificationPrefs(inst: KlankerInstance): Promise<NotificationPrefs | null> {
    const bundle = await this.getNotificationSettings(inst);
    return bundle ? bundle.prefs : null;
  },

  async saveNotificationPrefs(inst: KlankerInstance, prefs: Partial<NotificationPrefs>): Promise<NotificationPrefs> {
    const bundle = await this.saveNotificationSettings(inst, prefs);
    return bundle.prefs;
  },

  /** Session record + trace events; null when unknown. */
  /** Relay-native transcript export. Older relays do not mount the route;
   *  null lets callers fall back to client-side event reconstruction. */
  async exportSession(
    inst: KlankerInstance,
    workspace: string,
    session: string,
    format: "md" | "json"
  ): Promise<string | null> {
    try {
      const path = `/v1/workspaces/${encodeURIComponent(workspace)}/sessions/${encodeURIComponent(session)}/export?format=${encodeURIComponent(format)}`;
      const res = await authedFetch(inst, `${base(inst)}${path}`, { headers: headers(inst) });
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    }
  },

  async exportDiagnostics(
    inst: KlankerInstance,
    workspace: string,
    session = ""
  ): Promise<Record<string, unknown> | null> {
    try {
      const qs = new URLSearchParams({ workspace });
      if (session) qs.set("session", session);
      const path = `/v1/klanker/diagnostics/export?${qs.toString()}`;
      const res = await authedFetch(inst, `${base(inst)}${path}`, { headers: headers(inst) });
      if (!res.ok) return null;
      const data = (await res.json()) as Record<string, unknown>;
      return data && typeof data === "object" ? data : null;
    } catch {
      return null;
    }
  },

  async sessionEvents(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    session: string
  ): Promise<SessionEvent[] | null> {
    const detail = await this.sessionDetail(inst, workspace, persona, session);
    return detail ? detail.events : null;
  },

  /** Strict session events variant: unlike sessionEvents/sessionDetail it
   *  preserves HTTP failures so callers can negative-cache a real 404. */
  async sessionEventsStrict(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    session: string
  ): Promise<SessionEvent[] | null> {
    const r = await req<{ events?: SessionEvent[] }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/sessions/${encodeURIComponent(session)}`,
      { headers: headers(inst) }
    );
    return r.events || [];
  },

  /** Full session detail: trace events plus the top-level artifact list the
   *  relay attaches to the session record (klanker#219). */
  async sessionDetail(
    inst: KlankerInstance,
    workspace: string,
    persona: string,
    session: string
  ): Promise<{ events: SessionEvent[]; artifacts?: unknown; persona?: string } | null> {
    try {
      const r = await req<{ session?: SessionEvent; events?: SessionEvent[]; artifacts?: unknown }>(
        inst,
        `/v1/workspaces/${encodeURIComponent(workspace)}/personas/${encodeURIComponent(persona)}/sessions/${encodeURIComponent(session)}`,
        { headers: headers(inst) }
      );
      const sessionRow = (r.session && typeof r.session === "object" ? r.session : {}) as Record<string, unknown>;
      const resolvedPersona = typeof sessionRow.persona === "string" ? sessionRow.persona : undefined;
      return { events: r.events || [], artifacts: r.artifacts ?? sessionRow.artifacts, persona: resolvedPersona };
    } catch {
      return null;
    }
  },

  /** Files of one chat: what the person sent and what the answers made. */
  async chatFiles(inst: KlankerInstance, ws: string, session: string): Promise<ArtifactRef[]> {
    const r = await req<{ artifacts?: unknown }>(
      inst, `/v1/workspaces/${encodeURIComponent(ws)}/artifacts?session=${encodeURIComponent(session)}`);
    return normalizeArtifactList(r.artifacts);
  },

  /** Send one file ahead of its message. The body is the file itself, so the
   *  browser streams it from disk. */
  async uploadFile(
    inst: KlankerInstance, ws: string, session: string, file: File, signal?: AbortSignal,
  ): Promise<ArtifactRef> {
    const failed = (why: string) => new UploadError(`${file.name}: ${why}`);
    const auth = { ...headers(inst, true) } as Record<string, string>;
    let res: Response;
    try {
      res = await authedFetch(
        inst,
        `${base(inst)}/v1/workspaces/${encodeURIComponent(ws)}/artifacts?session=${encodeURIComponent(session)}`,
        {
          method: "POST",
          headers: {
            ...auth,
            "Content-Type": file.type || "application/octet-stream",
            "X-File-Name": encodeURIComponent(file.name),
          },
          body: file,
          signal,
        },
      );
    } catch {
      throw failed(signal?.aborted ? t("Stopped before it was sent.") : t("The connection broke off. Send it again."));
    }
    if (res.status === 507) throw failed(t("The disk of the server is nearly full. Free some space there, then send it again."));
    const ref = normalizeArtifactRef((await res.json().catch(() => ({})) as { artifact?: unknown }).artifact);
    if (!res.ok || !ref) {
      throw failed(t("The server did not take the file ({status}). Files up to {size} still work.", { status: res.status, size: humanSize(INLINE_BYTES) }));
    }
    return ref;
  },

  // --- chat ---------------------------------------------------------------

  /**
   * POST /v1/chat/stream — SSE over fetch. Yields relay events:
   * {type:"start",run} {type:"status"|"delta"|"error",text} {type:"trailer",session,user_id,returncode}
   */
  async *streamChat(
    inst: KlankerInstance,
    body: {
      text: string;
      run: string;
      session?: string;
      workspace?: string;
      persona?: string;
      provider?: string;
      model?: string;
      acp_mode?: string;
      thought_level?: string;
      speed?: string;
      reasoning?: "off" | "low" | "medium" | "high";
      new_session?: boolean;
      attachments?: SentAttachment[];
      unbounded?: boolean;
      queue_if_busy?: boolean;
      turn_mode: "ask" | "plan" | "auto" | "bypass" | "fast" | "agent" | "deep";
    }
  ): AsyncGenerator<{ type: string; text?: string; run?: string; session?: string; user_id?: string; returncode?: number; tier?: string; mode?: string; position?: number }> {
    const res = await authedFetch(inst, base(inst) + "/v1/chat/stream", {
      method: "POST",
      headers: { ...headers(inst, true), Accept: "text/event-stream" },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      const msg = await res.text().catch(() => "");
      const err = new Error(httpErrorMessage(res.status, msg)) as Error & { status?: number; payload?: unknown };
      err.status = res.status;
      try { err.payload = JSON.parse(msg); } catch { /* non-JSON error body */ }
      throw err;
    }
    if (res.status === 202) {
      const data = await res.json().catch(() => ({})) as Record<string, unknown>;
      yield {
        type: "queued",
        run: typeof data.run_id === "string" ? data.run_id : body.run,
        session: typeof data.session === "string" ? data.session : body.session,
        position: typeof data.position === "number" ? data.position : undefined,
      };
      return;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of chunk.split("\n")) {
          if (line.startsWith(": ping")) {
            yield { type: "ping" }; // keepalive: lets callers tell a live quiet stream from a dead one
            continue;
          }
          if (!line.startsWith("data:")) continue;
          try {
            yield JSON.parse(line.slice(5).trim());
          } catch {}
        }
      }
    }
  },

  /** Active server-side run for one session. null means no active run or an
   *  older relay without the endpoint. The relay wire shape is
   *  `{ok, active, run: {run_id, ...} | null}`; tolerate direct legacy rows,
   *  but always return a normalized flat info object. */
  /** When a chat goes on by itself after a usage limit, in ms; 0 when it does not. */
  async continueAt(inst: KlankerInstance, q: { workspace?: string; session: string }, stop = false): Promise<number> {
    const qs = new URLSearchParams({ session: q.session });
    if (q.workspace) qs.set("workspace", q.workspace);
    const res = await authedFetch(inst, `${base(inst)}/v1/klanker/continue?${qs}`, { method: stop ? "DELETE" : "GET", headers: headers(inst) });
    if (!res.ok) throw new Error(httpErrorMessage(res.status, await res.text().catch(() => "")));
    const data = await res.json() as { resume_at?: unknown };
    return typeof data.resume_at === "number" ? data.resume_at * 1000 : 0;
  },

  async getActiveRun(
    inst: KlankerInstance,
    q: { workspace?: string; session: string; persona?: string }
  ): Promise<{ run?: string; run_id?: string; active_run_id?: string; session?: string; workspace?: string; active?: boolean } | null> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) qs.set(k, v);
    const res = await authedFetch(inst, `${base(inst)}/v1/runs/active?${qs}`, { headers: headers(inst) });
    if (res.status === 404) return null;
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(httpErrorMessage(res.status, msg));
    }
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (!data) return null;
    const nested = data.run;
    const info = nested && typeof nested === "object" && !Array.isArray(nested)
      ? nested as Record<string, unknown>
      : data;
    const active = data.active === true || info.active === true;
    if (!active) return null;
    const rawRun = info.run_id ?? info.active_run_id ?? (typeof info.run === "string" ? info.run : undefined);
    const runId = typeof rawRun === "string" && rawRun ? rawRun : undefined;
    return {
      ...info,
      run: runId,
      run_id: runId,
      active: true,
    } as { run?: string; run_id?: string; active_run_id?: string; session?: string; workspace?: string; active?: boolean };
  },

  /** The run ids the server really stopped; empty when it knows none. */
  async stopRun(inst: KlankerInstance, run: string): Promise<string[]> {
    const out = await jsonReq<{ stopped?: string[] }>(inst, "/v1/chat/stop", { run });
    return out?.stopped || [];
  },

  /**
   * GET /v1/runs/stream — attach to a running turn on this relay (klanker#92).
   * Yields {"attach",run,meta} then buffered+live start/status/delta/trailer.
   * 404 when no matching run is active.
   */
  async *attachRun(
    inst: KlankerInstance,
    q: { run?: string; session?: string; workspace?: string; persona?: string }
  ): AsyncGenerator<{ type: string; text?: string; run?: string; session?: string; meta?: Record<string, string>; tier?: string; mode?: string }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) qs.set(k, v);
    const res = await authedFetch(inst, `${base(inst)}/v1/runs/stream?${qs}`, {
      headers: { ...headers(inst), Accept: "text/event-stream" },
    });
    if (!res.ok || !res.body) {
      const msg = await res.text().catch(() => "");
      const err = new Error(httpErrorMessage(res.status, msg)) as Error & { status?: number; payload?: unknown };
      err.status = res.status;
      try { err.payload = JSON.parse(msg); } catch { /* non-JSON error body */ }
      throw err;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of chunk.split("\n")) {
          if (line.startsWith(": ping")) {
            yield { type: "ping" }; // keepalive: lets callers tell a live quiet stream from a dead one
            continue;
          }
          if (!line.startsWith("data:")) continue;
          try {
            yield JSON.parse(line.slice(5).trim());
          } catch {}
        }
      }
    }
  },

  // --- approvals (agents-relay#12) -----------------------------------------

  /** First pending approval matching this chat. When `opts.session` or
   *  `opts.device` is given, rows claiming a DIFFERENT session/device are
   *  skipped — deciding a foreign session's ask under this banner would
   *  resume the wrong turn (klanker#152 R12). Legacy rows without
   *  session/device fields still match (old relays). */
  async pendingApproval(
    inst: KlankerInstance,
    workspaceId = "",
    opts?: { session?: string; device?: string }
  ): Promise<PendingApproval | null> {
    try {
      const ws = workspaceId.trim();
      const q = ws ? `?workspace=${encodeURIComponent(ws)}` : "";
      const r = await req<{ approvals?: PendingApproval[] }>(inst, `/v1/approvals${q}`, {
        headers: headers(inst),
      });
      const rows = r.approvals || [];
      return filterPendingApprovals(rows, opts)[0] ?? null;
    } catch {
      return null;
    }
  },

  /** All currently matching approval rows. The UI consumes them as a strict
   *  FIFO queue — deciding row 1 re-polls and row 2 becomes visible. */
  async pendingApprovals(
    inst: KlankerInstance,
    workspaceId = "",
    opts?: { session?: string; device?: string }
  ): Promise<PendingApproval[]> {
    try {
      const ws = workspaceId.trim();
      const q = ws ? `?workspace=${encodeURIComponent(ws)}` : "";
      const r = await req<{ approvals?: PendingApproval[] }>(inst, `/v1/approvals${q}`, {
        headers: headers(inst),
      });
      return filterPendingApprovals(r.approvals || [], opts);
    } catch {
      return [];
    }
  },

  async resolveApproval(inst: KlankerInstance, approvalId: string, allow: boolean, remember = false): Promise<void> {
    // remember=true is the "Allow always" wire flag (U02) — the relay
    // persists the rule so matching future asks skip the prompt.
    await jsonReq(inst, `/v1/approvals/${encodeURIComponent(approvalId)}`, remember ? { allow, remember: true } : { allow });
  },

  // --- auto-recall (workspace config on the serving relay) -----------------

  async getRecall(inst: KlankerInstance, workspace: string): Promise<boolean> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    const r = await req<{ recall?: { enabled?: boolean } }>(inst, `/v1/klanker/recall${q}`, {
      headers: headers(inst),
    });
    return !!r.recall?.enabled;
  },

  async setRecall(inst: KlankerInstance, workspace: string, enabled: boolean): Promise<boolean> {
    const r = await jsonReq<{ recall?: { enabled?: boolean } }>(inst, "/v1/klanker/recall", {
      workspace,
      enabled,
    });
    return !!r.recall?.enabled;
  },

  // --- OS autostart (desktop only; tauri-plugin-autostart) ------------------

  async autostartIsEnabled(): Promise<boolean> {
    if (!caps.spawn) return false;
    try {
      return !!(await invoke<boolean>("autostart_is_enabled"));
    } catch {
      return false;
    }
  },

  async autostartSet(enabled: boolean): Promise<void> {
    if (!caps.spawn) return;
    await invoke("autostart_set", { enabled });
  },

  // --- traces (agents-relay#12) ---------------------------------------------

  async readRecentTraces(inst: KlankerInstance, workspaceId = "", limit = 40): Promise<TracePage> {
    const ws = workspaceId.trim();
    try {
      const wq = ws ? `&workspace=${encodeURIComponent(ws)}` : "";
      // Relay needs a session id for lines; without one it returns the list.
      const first = await req<{ lines?: string[]; sessions?: string[]; note?: string }>(
        inst,
        `/v1/traces?limit=${limit}${wq}`,
        { headers: headers(inst) }
      );
      if (first.lines?.length) return { lines: first.lines, note: first.note || "traces" };
      const last = (first.sessions || []).slice(-1)[0];
      if (!last) return { lines: [], note: first.note || "no sessions yet" };
      const r = await req<{ lines?: string[]; note?: string }>(
        inst,
        `/v1/traces?limit=${limit}&session=${encodeURIComponent(last)}${wq}`,
        { headers: headers(inst) }
      );
      return { lines: r.lines || [], note: r.note || `session ${last}` };
    } catch (e) {
      return { lines: [], note: `${RELAY_501_NOTE} (${e instanceof Error ? e.message : e})` };
    }
  },

  /** `ts` of the session's newest trace event — the cheap change detector for
   *  cross-device sync (one raw JSONL line instead of the full events pull). */
  async sessionTailTs(inst: KlankerInstance, workspace: string, session: string): Promise<string> {
    try {
      const wq = workspace ? `&workspace=${encodeURIComponent(workspace)}` : "";
      const r = await req<{ lines?: string[] }>(
        inst,
        `/v1/traces?limit=1&session=${encodeURIComponent(session)}${wq}`,
        { headers: headers(inst) }
      );
      const line = r.lines?.[0];
      if (!line) return "";
      return String(JSON.parse(line).ts || "");
    } catch {
      return "";
    }
  },

  // --- jobs (goal-sessions) --------------------------------------------------

  async listJobs(
    inst: KlankerInstance,
    workspace: string,
    persona = ""
  ): Promise<{ id: string; goal?: string; status?: string; result?: string; created_at?: string }[]> {
    try {
      const q = `?workspace=${encodeURIComponent(workspace)}${persona ? `&persona=${encodeURIComponent(persona)}` : ""}`;
      const r = await req<{ jobs?: WireRow[] }>(inst, `/v1/jobs${q}`, { headers: headers(inst) });
      return (r.jobs || []).map((j): JobRow => ({
        id: wstr(j.id) || "",
        goal: wstr(j.goal),
        status: wstr(j.status),
        result: wstr(j.result),
        created_at: wstr(j.created_at),
      }));
    } catch {
      return [];
    }
  },

  async createJob(
    inst: KlankerInstance,
    body: {
      workspace: string;
      persona: string;
      goal: string;
      workdir?: string;
      provider?: string;
      model?: string;
    }
  ): Promise<{ id?: string; status?: string }> {
    const r = await jsonReq<{ job?: WireRow }>(inst, "/v1/jobs", body);
    return { id: wstr(r.job?.id), status: wstr(r.job?.status) };
  },

  // --- klanker management (/v1/klanker/*, klanker serve hosts only) ----------

  async listSkills(inst: KlankerInstance, workspace: string): Promise<{ name: string; files: number; bytes: number }[]> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    const r = await req<{ skills?: WireRow[] }>(inst, `/v1/klanker/skills${q}`, { headers: headers(inst) });
    return (r.skills || []).map((s) => ({
      name: wstr(s.name) || "",
      files: typeof s.files === "number" ? s.files : 0,
      bytes: typeof s.bytes === "number" ? s.bytes : 0,
    }));
  },

  async deleteSkill(inst: KlankerInstance, workspace: string, name: string): Promise<void> {
    const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    await req(inst, `/v1/klanker/skills/${encodeURIComponent(name)}${q}`, { method: "DELETE", headers: headers(inst) });
  },

  async listPlanned(inst: KlankerInstance): Promise<PlannedRow[]> {
    const r = await req<{ planned?: PlannedRow[] }>(inst, "/v1/klanker/planned", { headers: headers(inst) });
    return r.planned || [];
  },

  async addPlanned(
    inst: KlankerInstance,
    body: { type: "remind" | "do" | "watch"; text: string; watch?: string; at?: string; cron?: string; timezone?: string; workspace?: string }
  ): Promise<void> {
    await jsonReq(inst, "/v1/klanker/planned", body);
  },

  async changePlanned(
    inst: KlankerInstance,
    row: PlannedRow,
    fields: { text?: string; watch?: string; at?: string; cron?: string; paused?: boolean }
  ): Promise<void> {
    if (Object.keys(fields).length === 0) return;
    await jsonReq(inst, plannedPath(row), { action: "change", fields, scope: row.scope, workspace: row.workspace });
  },

  async removePlanned(inst: KlankerInstance, row: PlannedRow): Promise<void> {
    await jsonReq(inst, plannedPath(row), { action: "remove", scope: row.scope, workspace: row.workspace });
  },

  /** Runs once on the connected computer and answers when it is done. */
  async runPlanned(inst: KlankerInstance, row: PlannedRow): Promise<void> {
    await jsonReq(inst, `/v1/klanker/routines/${encodeURIComponent(row.name)}`, {
      action: "run", scope: row.scope, workspace: row.workspace || undefined,
    }, { timeoutMs: 330_000 });
  },

  async listMemory(inst: KlankerInstance, workspace: string, q = ""): Promise<{ path: string; bytes: number }[]> {
    const wq = workspace ? `workspace=${encodeURIComponent(workspace)}&` : "";
    const r = await req<{ files?: WireRow[] }>(inst, `/v1/klanker/memory?${wq}q=${encodeURIComponent(q)}`, { headers: headers(inst) });
    return (r.files || []).map((f) => ({
      path: wstr(f.path) || "",
      bytes: typeof f.bytes === "number" ? f.bytes : 0,
    }));
  },

  async readMemory(inst: KlankerInstance, workspace: string, path: string): Promise<string> {
    const wq = workspace ? `&workspace=${encodeURIComponent(workspace)}` : "";
    const r = await req<{ content?: string }>(inst, `/v1/klanker/memory/file?path=${encodeURIComponent(path)}${wq}`, { headers: headers(inst) });
    return r.content || "";
  },

  async deleteMemory(inst: KlankerInstance, workspace: string, path: string): Promise<void> {
    const wq = workspace ? `&workspace=${encodeURIComponent(workspace)}` : "";
    await req(inst, `/v1/klanker/memory/file?path=${encodeURIComponent(path)}${wq}`, { method: "DELETE", headers: headers(inst) });
  },

  // --- user plane (/v1/klanker/user*) ----------------------------------------

  async fetchUserProfile(inst: KlankerInstance, user = "", options: ApiRequestOptions = {}): Promise<UserPlaneProfile> {
    const uq = user ? `?user=${encodeURIComponent(user)}` : "";
    const r = await req<{ user?: WireRow }>(inst, `/v1/klanker/user${uq}`, { headers: headers(inst) }, options);
    return mapUserProfile(r.user || {});
  },

  /** PUT /v1/klanker/user — operator-authored user-plane sync policy. The
   *  server owns the fail-closed host-device validation; the client never
   *  treats registry-unknown ids as saveable hosts. */
  async updateUserProfile(inst: KlankerInstance, user: string, patch: UserSyncPatch): Promise<UserPlaneProfile> {
    const uq = user ? `?user=${encodeURIComponent(user)}` : "";
    const r = await req<{ user?: WireRow }>(inst, `/v1/klanker/user${uq}`, {
      method: "PUT",
      headers: headers(inst, true),
      body: JSON.stringify({
        sync_policy: patch.sync_policy,
        sync_hosts: patch.sync_hosts,
      }),
    });
    return mapUserProfile(r.user || {});
  },

  async listUserMemory(inst: KlankerInstance, user = "", q = "", options: ApiRequestOptions = {}): Promise<UserMemoryFile[]> {
    const params = new URLSearchParams();
    if (user) params.set("user", user);
    if (q) params.set("q", q);
    const encodedParams = params.toString();
    const suffix = encodedParams ? `?${encodedParams}` : "";
    const r = await req<{ files?: WireRow[] }>(inst, `/v1/klanker/user/memory${suffix}`, { headers: headers(inst) }, options);
    return (r.files || []).map((f) => ({
      path: wstr(f.path) || "",
      bytes: typeof f.bytes === "number" ? f.bytes : 0,
    }));
  },

  async readUserMemory(inst: KlankerInstance, path: string, user = "", options: ApiRequestOptions = {}): Promise<string> {
    const params = new URLSearchParams({ path });
    if (user) params.set("user", user);
    const r = await req<{ content?: string }>(inst, `/v1/klanker/user/memory/file?${params.toString()}`, { headers: headers(inst) }, options);
    return r.content || "";
  },

  async writeUserMemory(inst: KlankerInstance, path: string, content: string, user = ""): Promise<void> {
    const params = new URLSearchParams();
    if (user) params.set("user", user);
    const encodedParams = params.toString();
    const suffix = encodedParams ? `?${encodedParams}` : "";
    await req(inst, `/v1/klanker/user/memory/file${suffix}`, {
      method: "PUT",
      headers: headers(inst, true),
      body: JSON.stringify({ path, content }),
    });
  },

  async deleteUserMemory(inst: KlankerInstance, path: string, user = ""): Promise<void> {
    const params = new URLSearchParams({ path });
    if (user) params.set("user", user);
    await req(inst, `/v1/klanker/user/memory/file?${params.toString()}`, { method: "DELETE", headers: headers(inst) });
  },

  async fetchMemberProfile(inst: KlankerInstance, workspace: string, member = "self", options: ApiRequestOptions = {}): Promise<{ member: WorkspaceMemberProfile; profile: MemberProfileCard }> {
    const r = await req<{ member?: WireRow; profile?: WireRow }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/members/${encodeURIComponent(member)}/profile`,
      { headers: headers(inst) },
      options,
    );
    const row = r.member || {};
    return {
      member: {
        id: wstr(row.id) || "",
        role: wstr(row.role),
        did: wstr(row.did),
        profile: (r.profile || {}) as MemberProfileCard,
      },
      profile: (r.profile || {}) as MemberProfileCard,
    };
  },

  async saveMemberProfile(inst: KlankerInstance, workspace: string, member: string, profile: MemberProfileCard): Promise<MemberProfileCard> {
    const r = await req<{ profile?: WireRow }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspace)}/members/${encodeURIComponent(member)}/profile`,
      {
        method: "PUT",
        headers: headers(inst, true),
        body: JSON.stringify({ profile }),
      },
    );
    return (r.profile || {}) as MemberProfileCard;
  },

  // --- not available in the browser -----------------------------------------
  // Tailnet discovery: desktop uses its native CLI scan; the web surface
  // asks the serving relay to run the same probe server-side (/v1/discover).

  async discoverPeers(inst?: KlankerInstance): Promise<DiscoveredPeer[]> {
    if (isTauri()) {
      try {
        const peers = await invoke<DiscoveredPeer[]>("discover_peers");
        if (peers.length) return peers;
      } catch {}
    }
    try {
      const res = inst
        ? await req<{ peers?: DiscoveredPeer[] }>(inst, "/v1/discover", { headers: headers(inst) })
        : await fetch("/v1/discover").then((r) => (r.ok ? r.json() : { peers: [] }));
      return res.peers || [];
    } catch {
      return [];
    }
  },

  // --- desktop (Tauri) only ---------------------------------------------------

  /** Presence only — abi/v1 §3.4 forbids keyring reads from the webview. */
  async secretStatus(account: string): Promise<boolean> {
    return invoke<boolean>("secret_status", { account });
  },
  async secretSet(account: string, secret: string): Promise<void> {
    await invoke("secret_set", { account, secret });
  },
  async secretDelete(account: string): Promise<void> {
    await invoke("secret_delete", { account });
  },

  async serveStatus(): Promise<ServeStatus> {
    const st = await invoke<ServeStatus>("serve_status");
    noteProviderEnv(st);
    noteServeToken(st);
    if (st.port) localServePort = st.port;
    return st;
  },
  /** hubMode binds the spawned serve on 0.0.0.0 (LAN hub) — the desktop
   *  settings toggle. Passed per call; the serve env is the only sink. */
  async serveEnsureLocal(hubMode?: boolean): Promise<ServeStatus> {
    const st = await invoke<ServeStatus>("serve_ensure_local", { hubMode });
    noteProviderEnv(st);
    noteServeToken(st);
    if (st.port) localServePort = st.port;
    return st;
  },
  async serveRestart(hubMode?: boolean): Promise<ServeStatus> {
    const st = await invoke<ServeStatus>("serve_restart", { hubMode });
    noteProviderEnv(st);
    noteServeToken(st);
    if (st.port) localServePort = st.port;
    return st;
  },
  async serveStop(): Promise<ServeStatus> {
    const st = await invoke<ServeStatus>("serve_stop");
    noteProviderEnv(st);
    if (st.port) localServePort = st.port;
    return st;
  },
  async serveAdopt(token: string): Promise<ServeStatus> {
    const trimmed = token.trim();
    const st = await invoke<ServeStatus>("serve_adopt", { token: trimmed });
    rememberSecret("relay.local", trimmed);
    noteProviderEnv(st);
    noteServeToken(st);
    if (st.port) localServePort = st.port;
    return st;
  },

  /** POST /v1/abi/call — unary abi/v1 verb invocation. Throws AbiError on
   *  the kernel error envelope (HTTP status is only a projection). */
  async abiCall<T = unknown>(
    inst: KlankerInstance,
    verb: string,
    params: Record<string, unknown>,
    scope: Record<string, unknown> = {},
    /** The plugin this call comes from. It gets that plugin's rights only. */
    pluginId = ""
  ): Promise<T> {
    const res = await authedFetch(inst, `${base(inst)}/v1/abi/call`, {
      method: "POST",
      headers: headers(inst, true),
      body: JSON.stringify({ schema: "abi/v1", verb, scope, params, ...(pluginId ? { plugin_id: pluginId } : {}) }),
    });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      error?: { code?: string; message?: string; details?: unknown; retryable?: boolean };
    } | null;
    if (!body || body.ok !== true) {
      const err = body?.error;
      throw new AbiError(err?.code || `http_${res.status}`, err?.message || `abi call ${verb} failed`, err?.details, err?.retryable === true);
    }
    return body.result as T;
  },

  /** GET /v1/abi/stream — multiplexed SSE subscription. Feeds parsed frames
   *  to onFrame until the signal aborts or the stream ends. Returns the last
   *  resume cursor seen. */
  async abiStream(
    inst: KlankerInstance,
    topics: string[],
    onFrame: (frame: AbiStreamFrame) => void,
    opts: { cursor?: string; signal?: AbortSignal } = {}
  ): Promise<string | null> {
    const qs = new URLSearchParams({ topics: topics.join(",") });
    if (opts.cursor) qs.set("cursor", opts.cursor);
    const res = await authedFetch(inst, `${base(inst)}/v1/abi/stream?${qs}`, { signal: opts.signal });
    if (!res.ok || !res.body) throw new AbiError(`http_${res.status}`, `abi stream failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let cursor: string | null = opts.cursor || null;
    const emitFrame = (raw: string) => {
      let data = "";
      for (const line of raw.split("\n")) {
        if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
      }
      if (!data) return;
      try {
        const frame = JSON.parse(data) as AbiStreamFrame;
        if (typeof frame.cursor === "string") cursor = frame.cursor;
        onFrame(frame);
      } catch { /* a non-JSON line is not a frame */ }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          emitFrame(buf.slice(0, idx));
          buf = buf.slice(idx + 2);
        }
      }
      if (buf.trim()) emitFrame(buf);
    } finally {
      reader.cancel().catch(() => {});
    }
    return cursor;
  },

  /** Spawn/attach the managed local serve and return the instance plus its
   *  bearer secret in one shot (desktop only). */
  /** One-time import of legacy app settings from `~/.klanker` (pre-thin-shell
   *  builds). Instance configs need no import — the file registry reads the
   *  same `instances/<id>/instance.json` files the monolith wrote. */
  async importLegacy(): Promise<void> {
    if (!caps.keyring || localStorage.getItem(LS_IMPORTED)) return;
    try {
      const st = await invoke<{ settings?: unknown }>("legacy_state");
      if (st?.settings && !localStorage.getItem(LS_SETTINGS)) {
        localStorage.setItem(LS_SETTINGS, JSON.stringify(st.settings));
      }
    } catch {}
    localStorage.setItem(LS_IMPORTED, "1");
  },

  async desktopBootstrap(): Promise<DesktopBootstrap> {
    await this.importLegacy();
    const settings = await this.loadSettings();
    const st = await this.serveEnsureLocal(settings.hub_mode);
    const inst = desktopLocalInstance();
    // The managed serve's bearer arrives scoped on ServeStatus — the one
    // credential IPC returns (Rust resolves it; no keyring read here).
    const secret = st.token || secretCache.get("relay.local") || "";
    if (secret) rememberSecret(secretAccount(inst), secret);
    const base_url = inst.endpoint?.base_url || "";
    return { instance: inst, base_url, secret, status: serveToProcess(st) };
  },

  async klankerVersion(): Promise<ProvisionStatus> {
    return invoke<ProvisionStatus>("klanker_version");
  },
  async klankerInstall(): Promise<ProvisionStatus> {
    return invoke<ProvisionStatus>("klanker_install");
  },
  async klankerUpgrade(): Promise<ProvisionStatus> {
    return invoke<ProvisionStatus>("klanker_upgrade");
  },

  async checkAppUpdates(): Promise<UpdateInfo> {
    return invoke<UpdateInfo>("check_for_updates");
  },
  async installAppUpdate(): Promise<void> {
    await invoke("install_update");
  },

  // --- Wave 5 Phase 2: /v1/events, pairing, store, capabilities ----------

  async getCapabilities(inst: KlankerInstance): Promise<RelayCapabilities> {
    try {
      const res = await authedFetch(inst, `${base(inst)}/v1/capabilities`, {
        headers: headers(inst),
      });
      if (!res.ok) return { store: false, voice: false, caldav: false, sttConfigured: null, sttReason: null, sttProvider: null, sttStreaming: null };
      const r = (await res.json()) as Partial<RelayCapabilities> & { stt_configured?: boolean; stt_reason?: string; stt_provider?: string | null; stt_streaming?: boolean };
      const sttProvider = typeof r.stt_provider === "string" && r.stt_provider ? r.stt_provider : null;
      const sttStreaming = typeof r.stt_streaming === "boolean" ? r.stt_streaming : false;
      return {
        store: Boolean(r.store),
        voice: Boolean(r.voice),
        caldav: Boolean(r.caldav),
        sttConfigured: typeof r.stt_configured === "boolean" ? r.stt_configured : null,
        sttReason: typeof r.stt_reason === "string" ? r.stt_reason : null,
        sttProvider,
        sttStreaming,
      };
    } catch {
      return { store: false, voice: false, caldav: false, sttConfigured: null, sttReason: null, sttProvider: null, sttStreaming: null };
    }
  },

  async createPairCode(
    inst: KlankerInstance,
    mode: "web" | "remote" | "any" = "web",
    ttlSec = 60
  ): Promise<PairCreateResult> {
    return jsonReq<PairCreateResult>(inst, "/v1/pair/create", {
      mode,
      ttl_sec: ttlSec,
    });
  },

  async redeemPairToken(
    inst: KlankerInstance,
    credential: string
  ): Promise<{ ok: boolean; mode?: string; host_id?: string; token?: string; error?: string }> {
    const res = await fetch(`${base(inst)}/v1/pair/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ token: credential }),
    });
    const text = await res.text().catch(() => "");
    let data: { ok?: boolean; mode?: string; host_id?: string; token?: string; error?: string } = {};
    try {
      data = JSON.parse(text);
    } catch {}
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `${res.status}`);
    }
    return {
      ok: true,
      mode: data.mode,
      host_id: data.host_id,
      token: data.token,
    };
  },

  async listStoreItems(
    inst: KlankerInstance,
    workspaceId: string,
    kind?: string,
    status?: string
  ): Promise<StoreListResult> {
    const ws = workspaceId.trim();
    if (!ws) return { supported: false, items: [] };
    const qs = new URLSearchParams();
    if (kind) qs.set("kind", kind);
    if (status) qs.set("status", status);
    const suffix = qs.toString() ? `?${qs}` : "";
    const res = await authedFetch(
      inst,
      `${base(inst)}/v1/workspaces/${encodeURIComponent(ws)}/store/items${suffix}`,
      { headers: headers(inst) }
    );
    const text = await res.text().catch(() => "");
    return parseStoreListResponse(res.status, text);
  },

  async renderStorePane(
    inst: KlankerInstance,
    workspaceId: string,
    entityId: string,
    target: "markdown" | "ical" | "html" = "markdown"
  ): Promise<StorePaneResult> {
    const r = await req<StorePaneResult>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/store/pane/${encodeURIComponent(entityId)}?target=${encodeURIComponent(target)}`,
      { headers: headers(inst) }
    );
    return r;
  },

  async appendStoreItem(
    inst: KlankerInstance,
    workspaceId: string,
    domain: string,
    payload: Record<string, unknown>
  ): Promise<{ id: string; actor?: string }> {
    return jsonReq<{ id: string; actor?: string }>(
      inst,
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/store/append`,
      { domain, payload }
    );
  },

  async openRelayEvents(
    inst: KlankerInstance,
    signal: AbortSignal,
    onEvent: (ev: RelayEvent) => void,
    workspace = "",
    after: number | string = ""
  ): Promise<void> {
    const ws = workspace.trim();
    const qs = new URLSearchParams();
    if (ws) qs.set("workspace", ws);
    const cursor = String(after ?? "").trim();
    if (cursor) qs.set("after", cursor);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await authedFetch(inst, `${base(inst)}/v1/events${suffix}`, {
      headers: { ...headers(inst), Accept: "text/event-stream" },
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`events ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx = buf.indexOf("\n\n");
        let crlfIdx = buf.indexOf("\r\n\r\n");
        while (idx >= 0 || crlfIdx >= 0) {
          const splitAt =
            idx >= 0 && (crlfIdx < 0 || idx < crlfIdx) ? idx : crlfIdx;
          const sepLen = splitAt === idx ? 2 : 4;
          const frame = buf.slice(0, splitAt);
          buf = buf.slice(splitAt + sepLen);
          for (const ev of parseRelayEventFrame(frame)) {
            onEvent(ev);
          }
          idx = buf.indexOf("\n\n");
          crlfIdx = buf.indexOf("\r\n\r\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  },

  // --- hub links / paired devices / ws-share (agents-relay#43) ---------
  // Operator surfaces on the LOCAL relay: desktop goes over loopback with
  // the keyring bearer, PWA uses same-origin (cookie/bearer session).
  // All deny ws_member device tokens server-side.

  /** GET /v1/hub/links — live paired-hub links (this relay as spoke). */
  /** GET /v1/host — this relay's host identity (U01 contract). */
  async fetchHostInfo(inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<HostInfo> {
    return inst
      ? await req<HostInfo>(inst, "/v1/host", { headers: headers(inst) }, options)
      : await localRelayJson<HostInfo>("/v1/host");
  },

  /** PATCH /v1/host — rename this host; the friendly label is what every
   *  device row, host picker and session pill displays. */
  async setHostLabel(label: string): Promise<HostInfo> {
    return localRelayJson<HostInfo>("/v1/host", "PATCH", { label });
  },

  /** GET /v1/onboarding — first-launch progress for this user. */
  async readOnboarding(workspace = "", user = ""): Promise<StartRecord> {
    const q = new URLSearchParams();
    if (workspace) q.set("workspace", workspace);
    if (user) q.set("user", user);
    const suffix = q.toString() ? `?${q}` : "";
    return localRelayJson<StartRecord>(`/v1/onboarding${suffix}`);
  },

  /** GET /v1/onboarding/setup-items — capability-driven setup rail rows. */
  async readOnboardingSetupItems(workspace = "", user = ""): Promise<{ groups: SetupRailGroup[] }> {
    const q = new URLSearchParams();
    if (workspace) q.set("workspace", workspace);
    if (user) q.set("user", user);
    const suffix = q.toString() ? `?${q}` : "";
    return localRelayJson<{ groups: SetupRailGroup[] }>(`/v1/onboarding/setup-items${suffix}`);
  },

  /** POST /v1/onboarding — advance, go back, restart, or save one page. */
  async updateOnboarding(
    action: "advance" | "back" | "restart" | "answer" | "skip",
    workspace = "",
    user = "",
    detail?: { page: string; answers: StartAnswers | SetupAnswers }
  ): Promise<StartRecord> {
    const body: Record<string, unknown> = { action, workspace, user };
    if (detail) {
      body.page = detail.page;
      body.answers = { ...detail.answers };
    }
    return localRelayJson<StartRecord>("/v1/onboarding", "POST", body);
  },

  /** POST /v1/providers/secret — write a provider key into the host secret
   *  vault (U01 contract). One-way: the API never reads secrets back, so
   *  the UI must clear the input after save and rely on key_configured. */
  async setProviderSecret(inst: KlankerInstance, keyEnv: string, value: string): Promise<{ ok: boolean }> {
    return jsonReq<{ ok: boolean }>(inst, "/v1/providers/secret", { key_env: keyEnv, value });
  },

  /** Tauri-native folder picker — desktop only (caps.spawn). Resolves null
   *  when the user cancels or the shell is a plain browser. */
  async pickFolder(title = "Choose folder"): Promise<string | null> {
    if (!caps.spawn) return null;
    try {
      const dir = await (window as unknown as { __TAURI__: { core: { invoke: (c: string, a?: Record<string, unknown>) => Promise<string | null> } } })
        .__TAURI__.core.invoke("plugin:dialog|open", { options: { directory: true, title } });
      return typeof dir === "string" && dir ? dir : null;
    } catch {
      return null;
    }
  },

  /** GET /v1/hub/links including klanker#283 owner-link metadata when the
   *  relay serves it. `inst` is optional so the same surface can inspect a
   *  mounted remote relay; omitted means the managed/same-origin relay. */
  async fetchHubLinksState(inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<HubLinksState> {
    return readHubLinksState(inst, options);
  },

  async fetchHubLinks(inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<HubLink[]> {
    return (await readHubLinksState(inst, options)).links;
  },

  /** POST /v1/hub/connect — redeem a ws/hub invite (`url` may carry a
   *  `#pair=` fragment) and attach the live channel without a restart. */
  async connectHub(params: {
    url: string;
    code?: string;
    token?: string;
    label?: string;
    hub_label?: string;
    local_advertised_url?: string;
  }): Promise<HubConnectResult> {
    return localRelayJson<HubConnectResult>("/v1/hub/connect", "POST", {
      ...params,
    });
  },

  /** DELETE /v1/hub/links/<hub_id> — stop the channel client, drop the
   *  hubs.json row + vault token. */
  async disconnectHub(id: string, inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<void> {
    if (inst) await req(inst, `/v1/hub/links/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(inst) }, options);
    else await localRelayJson(`/v1/hub/links/${encodeURIComponent(id)}`, "DELETE");
  },

  /** GET /v1/hub/devices — devices paired with this relay (hub side). */
  async fetchHubDevices(inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<HubDevice[]> {
    const r = inst
      ? await req<{ devices?: HubDevice[] }>(inst, "/v1/hub/devices", { headers: headers(inst) }, options)
      : await localRelayJson<{ devices?: HubDevice[] }>("/v1/hub/devices");
    return r.devices || [];
  },

  /** DELETE /v1/hub/devices/<id> — revoke a paired device (total: live
   *  stream, leases and the dev-<id> remote row all drop). */
  async revokeHubDevice(id: string, inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<void> {
    if (inst) await req(inst, `/v1/hub/devices/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(inst) }, options);
    else await localRelayJson(`/v1/hub/devices/${encodeURIComponent(id)}`, "DELETE");
  },

  /** GET /v1/hub/leases — active (ws, session) execution leases. */
  async fetchHubLeases(inst?: KlankerInstance, options: ApiRequestOptions = {}): Promise<HubLease[]> {
    const r = inst
      ? await req<{ leases?: HubLease[] }>(inst, "/v1/hub/leases", { headers: headers(inst) }, options)
      : await localRelayJson<{ leases?: HubLease[] }>("/v1/hub/leases");
    return r.leases || [];
  },

  /** PATCH /v1/workspaces/<ws> — ownership/share policy keys only.
   *  ws_member tokens are denied these fields server-side. */
  async patchWorkspacePolicy(
    ws: string,
    patch: WorkspacePolicyPatch
  ): Promise<WorkspaceRow | null> {
    const r = await localRelayJson<{ workspace?: WireRow }>(
      `/v1/workspaces/${encodeURIComponent(ws)}`,
      "PATCH",
      { ...patch }
    );
    const w = r.workspace;
    if (!w || typeof w !== "object") return null;
    return mapWorkspaceRow(w, ws);
  },

  /** GET /v1/workspaces/<ws>/repo-paths — this host's checkout map
   *  (host_paths.json). Owner/admin only; older relays and denied
   *  callers read an empty map rather than throwing. */
  async fetchRepoPaths(ws: string): Promise<Record<string, string>> {
    try {
      const r = await localRelayJson<{ paths?: Record<string, unknown> }>(
        `/v1/workspaces/${encodeURIComponent(ws)}/repo-paths`
      );
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(r.paths || {})) {
        if (typeof v === "string" && v) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  },

  /** PUT /v1/workspaces/<ws>/repo-paths — write host-local checkout
   *  paths (server applies each slug via set_host_repo_path). */
  async putRepoPaths(ws: string, paths: Record<string, string>): Promise<void> {
    await localRelayJson(
      `/v1/workspaces/${encodeURIComponent(ws)}/repo-paths`,
      "PUT",
      { paths }
    );
  },

  /** GET /v1/workspaces/<ws>/hosts — member devices + presence + active
   *  leases for the host picker. */
  async fetchWorkspaceHosts(ws: string): Promise<WorkspaceHosts> {
    const raw = await localRelayJson<unknown>(
      `/v1/workspaces/${encodeURIComponent(ws)}/hosts`
    );
    return mapWorkspaceHosts(ws, raw);
  },

  async adoptWorkspace(ws: string, hub = ""): Promise<WorkspaceAdoptResult> {
    return localRelayJson<WorkspaceAdoptResult>(
      `/v1/workspaces/${encodeURIComponent(ws)}/adopt`,
      "POST",
      hub.trim() ? { hub: hub.trim() } : {}
    );
  },

  /** POST .../sessions/<sid>/host — checkpoint -> rebind -> cleanup.
   *  Returns the parsed payload instead of throwing so a 409
   *  `lease_held`/`wip_unpushed` conflict reaches the caller with the
   *  lease holder intact. */
  async switchSessionHost(
    ws: string,
    session: string,
    host: string,
    force = false
  ): Promise<SessionHostSwitch> {
    const path = `/v1/workspaces/${encodeURIComponent(ws)}/sessions/${encodeURIComponent(session)}/host`;
    const body = { host, force };
    let res: Response | null;
    if (caps.keyring) {
      res = await localRelayFetch(path, "POST", body as Record<string, unknown>);
      if (res === null) throw new Error("local relay unreachable");
    } else {
      res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      noteAuthResponse(path, res.status);
    }
    const text = await res.text().catch(() => "");
    let data: SessionHostSwitch = {};
    try {
      data = JSON.parse(text);
    } catch {}
    if (!res.ok && !data.error) throw new Error(`session host switch: ${res.status}`);
    return data;
  },
};

/** Minimal authenticated transport primitives for feature-specific services.
 *  Domain helpers belong in those services; api.ts exposes only routing/auth. */
export async function apiRequest<T = unknown>(
  inst: KlankerInstance,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  return req<T>(inst, path, init);
}

export async function apiJson<T = unknown>(inst: KlankerInstance, path: string, body: object): Promise<T> {
  return jsonReq<T>(inst, path, body);
}

export async function apiFetch(inst: KlankerInstance, path: string, init: RequestInit = {}): Promise<Response> {
  return authedFetch(inst, base(inst) + path, init);
}

export interface AgentInstallJob {
  id: string;
  agent: string;
  status: "running" | "done" | "error";
  error?: string;
  verified?: boolean;
  resolved_path?: string;
  output_tail?: string;
}

export interface AgentAuthSession {
  session_id: string;
  agent: string;
  status: "starting" | "awaiting_code" | "awaiting_browser" | "verifying" | "done" | "error" | "cancelled";
  url?: string;
  user_code?: string;
  needs_code?: boolean;
  error?: string;
  authenticated?: boolean;
}

/** Kernel error envelope from /v1/abi/* — `code` is the abi/v1 taxonomy
 *  (unauthorized, forbidden, not_found, invalid_request, conflict,
 *  missing_capability, ambiguous_capability, provider_unavailable,
 *  host_offline, …); HTTP status is only a projection of it. */
export class AbiError extends Error {
  code: string;
  details?: unknown;
  retryable: boolean;
  constructor(code: string, message: string, details?: unknown, retryable = false) {
    super(message);
    this.name = "AbiError";
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

/** One frame off the multiplexed /v1/abi/stream SSE subscription. */
export interface AbiStreamFrame {
  event?: string;
  op?: string;
  kind?: string;
  topic?: string;
  generation?: number;
  seq?: number;
  cursor?: string;
  data?: unknown;
  payload?: unknown;
  [k: string]: unknown;
}

export interface ServeStatus {
  state: "running" | "ready" | "starting" | "warming" | "stopped" | "lost" | "not_found" | "incompatible" | string;
  pid?: number;
  owned: boolean;
  port: number;
  /** Bind host the spawned serve uses: 127.0.0.1 or 0.0.0.0 (hub mode). */
  host?: string;
  klanker_version?: string | null;
  detail?: string | null;
  /** True when the desktop process has provider env (URL, API key, or an
   * explicit LOOP_PROVIDER). Echo stays the fallback only when this is false
   * and no provider manifest is configured. */
  provider_env?: boolean;
  /** The managed serve's web bearer — the single credential IPC returns
   * (abi/v1 §3.4). Always cache it: rotation lands on every status call. */
  token?: string | null;
}

function noteProviderEnv(st: ServeStatus): void {
  if (typeof st.provider_env === "boolean") setLocalProviderEnvActive(st.provider_env);
}

function noteServeToken(st: ServeStatus): void {
  if (st.token) secretCache.set("relay.local", st.token);
}

export interface ProvisionStatus {
  uv_path?: string | null;
  klanker_version?: string | null;
  detail?: string | null;
}

export interface UpdateInfo {
  available: boolean;
  current_version: string;
  version?: string | null;
  date?: string | null;
  body?: string | null;
}

/** Map a desktop serve_status onto the shared ProcessStatus shape. */
export function serveToProcess(ss: ServeStatus): ProcessStatus {
  const ready = ss.state === "running" || ss.state === "ready";
  const state: ProcessStatus["state"] = ready
    ? "running"
    : ss.state === "starting"
      ? "starting"
      : ss.state === "warming"
        ? "warming"
        : ss.state === "not_found"
          ? "not_found"
          : ss.state === "lost"
            ? "lost"
            : ss.state === "incompatible"
              ? "incompatible"
              : "stopped";
  return {
    is_running: ready,
    pid: ss.pid,
    port: ss.port,
    state,
    detail: ss.detail ?? undefined,
    owned: ss.owned,
  };
}

/** Serialize a relay workspace row (list/GET/PATCH all share the shape);
 *  policy keys ride along when the relay serves them (agents-relay#43). */
function mapWorkspaceRow(w: WireRow | string, fallbackId = ""): WorkspaceRow {
  const o: WireRow = typeof w === "object" && w !== null ? w : {};
  const fallback = typeof w === "string" ? w : "";
  const id = wstr(o.id) || fallback || fallbackId;
  const row: WorkspaceRow = {
    id,
    // The first workspace is called "Default" until somebody names it.
    label: wstr(o.label) === "Default" ? t("General") : wstr(o.label) || wstr(o.name) || wstr(o.id) || id,
    origin_host_id: wstr(o.origin_host_id),
    workdir: wstr(o.workdir),
    workdir_lock: wbool(o.workdir_lock),
    browser_profile: wstr(o.browser_profile),
    approval_mode: wstr(o.approval_mode),
  };
  if (o.sync_policy !== undefined) row.sync_policy = wstr(o.sync_policy);
  if (Array.isArray(o.sync_hosts)) row.sync_hosts = o.sync_hosts.map(String);
  if (o.default_host !== undefined) row.default_host = wstr(o.default_host);
  if (o.default_persona !== undefined) row.default_persona = wstr(o.default_persona);
  if (Array.isArray(o.repos)) row.repos = o.repos as WsRepoPatch[];
  if (o.execution && typeof o.execution === "object") row.execution = o.execution as WorkspaceRow["execution"];
  // klanker#175/#176: attached folders + isolation surface (absent on
  // older relays — readers treat undefined as empty/local).
  if (Array.isArray(o.folders)) row.folders = o.folders.map(String);
  if (o.isolation !== undefined) row.isolation = wstr(o.isolation);
  if (o.effective_isolation !== undefined) row.effective_isolation = wstr(o.effective_isolation);
  if (o.effective_workdir_lock !== undefined) row.effective_workdir_lock = wbool(o.effective_workdir_lock);
  if (o.is_home !== undefined) row.is_home = wbool(o.is_home);
  if (o.shared_externally !== undefined) row.shared_externally = wbool(o.shared_externally);
  if (o.shared_member_count !== undefined) row.shared_member_count = wnum(o.shared_member_count);
  if (o.sync_state !== undefined) row.sync_state = wstr(o.sync_state);
  return row;
}

/** Map a legacy `~/.klanker` instance.json onto the current shape. */
function mapLegacyInstance(raw: Record<string, unknown>): KlankerInstance {
  const now = new Date().toISOString();
  const endpoint = (raw.endpoint || {}) as { base_url?: string | null };
  const baseUrl = endpoint.base_url || (raw.base_url as string) || "";
  return {
    id: (raw.id as string) || (raw.slug as string) || randomUuid(),
    name: (raw.name as string) || (raw.slug as string) || "instance",
    slug: (raw.slug as string) || "",
    role: (raw.role as string) || "",
    provider: (raw.provider as string) || "",
    model: (raw.model as string) || "",
    workspace: (raw.workspace as string) || "",
    lock_workspace: !!raw.lock_workspace,
    port: (raw.port as number) || 0,
    system_prompt: (raw.system_prompt as string) || "",
    sensors: raw.sensors as Record<string, boolean> | undefined,
    kind: raw.kind === "local" ? "local" : "remote",
    endpoint: baseUrl ? { base_url: baseUrl } : undefined,
    tailscale: (raw.tailscale as KlankerInstance["tailscale"]) || undefined,
    created_at: (raw.created_at as string) || now,
    updated_at: (raw.updated_at as string) || now,
  };
}

/** Keyring path only: never persist plaintext secrets to localStorage. */
function stripSecrets(inst: KlankerInstance): KlankerInstance {
  const copy = { ...inst, secret: undefined };
  if (copy.endpoint) copy.endpoint = { ...copy.endpoint, secret: undefined };
  return copy;
}

// --- instance registry backend ---------------------------------------------
// Desktop: `~/.klanker/instances/<id>/instance.json` via tauri commands.
// Web/PWA: localStorage (relay-hosted registry is the web half of #60).

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function uniqueSlug(base: string, taken: string[]): string {
  const root = slugify(base) || "instance";
  let id = root;
  for (let n = 2; taken.includes(id); n++) id = `${root}-${n}`;
  return id;
}

async function registryList(): Promise<KlankerInstance[]> {
  // Listing is pure: no implicit import of stale localStorage bookmarks.
  // That move is the explicit one-time migrateLegacyInstances() — a poll
  // must never write (klanker#149).
  if (isTauri()) {
    try {
      return (await invoke<Record<string, unknown>[]>("instances_list")).map(mapLegacyInstance);
    } catch {
      return [];
    }
  }
  // Web/PWA: the serving relay holds the registry + secrets server-side.
  const remote = await relayRemotes();
  if (remote !== null) return remote;
  const ls = load(LS_INSTANCES, [] as KlankerInstance[]);
  return Array.isArray(ls) ? ls : [];
}

/** `/v1/remotes` rows as mounted instances; null = relay predates the mount API. */
async function relayRemotes(): Promise<KlankerInstance[] | null> {
  try {
    const r = await fetch("/v1/remotes");
    noteAuthResponse("/v1/remotes", r.status);
    if (!r.ok) return null;
    const data = await r.json();
    const now = new Date().toISOString();
    return ((data.remotes || []) as {
      id: string;
      base_url: string;
      label: string;
      via?: string;
      device_id?: string;
      user_id?: string;
      has_secret: boolean;
    }[]).map(
      (m): KlankerInstance => ({
        id: m.id,
        name: m.label || m.id,
        slug: m.id,
        role: "",
        provider: "",
        model: "",
        workspace: "",
        lock_workspace: false,
        port: 0,
        system_prompt: "",
        kind: "remote",
        via: m.via === "channel" ? "channel" : "relay",
        device_id: m.device_id || undefined,
        user_id: m.user_id || undefined,
        has_secret: m.has_secret,
        endpoint: { base_url: m.base_url },
        created_at: now,
        updated_at: now,
      })
    );
  } catch {
    return null;
  }
}

type RelayRemoteRow = {
  id: string;
  base_url: string;
  label: string;
  via?: string;
  device_id?: string;
  user_id?: string;
  has_secret?: boolean;
};

function mapRelayRemoteRow(raw: unknown): RelayRemoteRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = wstr(row.id);
  if (!id) return null;
  return {
    id,
    base_url: wstr(row.base_url) || "",
    label: wstr(row.label) || "",
    via: wstr(row.via),
    device_id: wstr(row.device_id),
    user_id: wstr(row.user_id),
    has_secret: typeof row.has_secret === "boolean" ? row.has_secret : undefined,
  };
}

/** Adopt the relay's canonical upsert row after host dedupe (#144): the
 *  pre-dedupe client id must never survive when the server reused an
 *  existing mount. */
function mergeCanonicalRemote(inst: KlankerInstance, remote: RelayRemoteRow | undefined): KlankerInstance {
  if (!remote?.id) return inst;
  const baseUrl = remote.base_url || inst.endpoint?.base_url || inst.base_url || "";
  const out: KlankerInstance = {
    ...inst,
    id: remote.id,
    slug: remote.id,
    name: remote.label || inst.name || remote.id,
    via: remote.via === "channel" ? "channel" : "relay",
    device_id: remote.device_id || undefined,
    user_id: remote.user_id || inst.user_id || undefined,
    has_secret: remote.has_secret ?? (!!(inst.secret || inst.endpoint?.secret) || !!inst.has_secret),
  };
  if (baseUrl) out.endpoint = { ...(out.endpoint || {}), base_url: baseUrl };
  if (out.base_url !== undefined) out.base_url = baseUrl;
  return out;
}

/** Endpoint host — the dedupe key between the desktop file registry and
 *  the relay-side remotes.json (same key as keyring accounts). */
function hostKey(inst: { endpoint?: { base_url?: string }; base_url?: string }): string {
  try {
    return new URL(inst.endpoint?.base_url || inst.base_url || "").host;
  } catch {
    return "";
  }
}

/** Managed local relay fetch — desktop talks to the canonical host relay
 *  on loopback (remotes graph, presence registry). PWA uses same-origin
 *  paths instead. */
async function localRelayFetch(
  path: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
  body?: Record<string, unknown>
): Promise<Response | null> {
  if (!caps.keyring) return null;
  try {
    let secret = secretCache.get("relay.local") || "";
    if (!secret) {
      // abi/v1 §3.4: no keyring reads from the webview — the mediated
      // equivalent of the old secret_get fallback is serve_status, which
      // carries the managed serve's bearer scoped on ServeStatus.token.
      const st = await invoke<ServeStatus>("serve_status").catch(() => null);
      if (st) noteServeToken(st);
      secret = st?.token || "";
    }
    return await fetch(`${localRelayBaseUrl()}${path}`, {
      method,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    return null;
  }
}

/** JSON call against the managed local relay (desktop loopback + keyring
 *  bearer) or, on PWA, the same-origin relay (cookie/session). Throws on
 *  HTTP errors with the relay's `error` field attached as `payload` —
 *  structured conflicts (409 holder) are readable off the Error. */
export async function localRelayJson<T>(
  path: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
  body?: Record<string, unknown>
): Promise<T> {
  let res: Response | null;
  if (caps.keyring) {
    res = await localRelayFetch(path, method, body);
    if (res === null) throw new Error("local relay unreachable");
  } else {
    res = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    noteAuthResponse(path, res.status);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let msg = text;
    let payload: unknown;
    try {
      payload = JSON.parse(text);
      msg = (payload as { error?: string }).error || text;
    } catch {}
    const err = new Error(
      /^\s*</.test(msg)
        ? httpErrorMessage(res.status, msg)
        : `${res.status}${msg ? `: ${String(msg).slice(0, 200)}` : ""}`
    );
    (err as Error & { status?: number; payload?: unknown }).status = res.status;
    (err as Error & { payload?: unknown }).payload = payload;
    throw err;
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** True only for a transient 503 boot-warming reply from the local relay or
 *  Vite dev proxy (`{"ok": false, "status": "warming", "error": "relay warming"}`).
 *  Real errors (401/403/500 or non-warming 503) return false so they throw loudly. */
export function isRelayWarmingResponse(status: number, detail: string): boolean {
  if (status !== 503) return false;
  try {
    const parsed = JSON.parse(detail) as { status?: unknown; error?: unknown };
    if (String(parsed.status || "").toLowerCase() === "warming") return true;
    if (String(parsed.error || "").toLowerCase().includes("warming")) return true;
  } catch {
    if (detail.toLowerCase().includes("relay warming")) return true;
  }
  return false;
}

/** Managed local relay `/v1/remotes` — the canonical remote graph shared
 *  with PWA clients of this host. The desktop file registry mirrors into
 *  it so an instance added on either surface appears on both (#60).
 *  Returns null only when the relay is unreachable (network) or a read GET
 *  hits the transient 503 `relay warming` boot window. Any other HTTP error
 *  — above all a 401 credential mismatch or any mutating write error — throws
 *  loudly: silent nulls here are how stale keyring secrets got promoted into
 *  the canonical vault (klanker#144). */
async function localRelayRemotes(
  method: "GET" | "POST" | "DELETE" = "GET",
  body?: Record<string, unknown>,
  id?: string
): Promise<{
  remotes?: RelayRemoteRow[];
  remote?: RelayRemoteRow;
} | null> {
  const res = await localRelayFetch(`/v1/remotes${id ? `/${encodeURIComponent(id)}` : ""}`, method, body);
  if (res === null) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    if (method === "GET" && isRelayWarmingResponse(res.status, detail)) return null;
    throw new Error(`local relay /v1/remotes ${method} failed: ${res.status} ${detail.slice(0, 200)}`);
  }
  const data = (await res.json().catch(() => ({}))) as { remotes?: unknown; remote?: unknown };
  return {
    remotes: Array.isArray(data.remotes)
      ? data.remotes.map(mapRelayRemoteRow).filter((r): r is RelayRemoteRow => !!r)
      : undefined,
    remote: mapRelayRemoteRow(data.remote) || undefined,
  };
}

/** POST /v1/remotes on the same-origin relay (PWA path). false = relay
 *  unreachable (offline fallback is legitimate); an HTTP error throws —
 *  a refused write must never fall back to localStorage silently
 *  (klanker#144). */
async function remoteSave(inst: KlankerInstance): Promise<true | RelayRemoteRow | false> {
  let r: Response;
  try {
    r = await fetch("/v1/remotes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: inst.id,
        base_url: inst.endpoint?.base_url || inst.base_url || "",
        label: inst.name,
        secret: inst.secret || inst.endpoint?.secret || "",
      }),
    });
  } catch {
    return false;
  }
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    throw new Error(`remote save refused: ${r.status} ${detail.slice(0, 200)}`);
  }
  const data = (await r.json().catch(() => ({}))) as { remote?: unknown };
  return mapRelayRemoteRow(data.remote) || true;
}

/** Persist an instance; returns the stored form (secrets stripped). */
async function registrySave(inst: KlankerInstance): Promise<KlankerInstance> {
  if (isTauri()) {
    const stored = stripSecrets(inst);
    await invoke("instance_save", { inst: stored });
    return stored;
  }
  // The synthetic origin entry never goes to the relay registry.
  if (inst.id === "local") {
    lsWrite(inst);
    return inst;
  }
  const remote = await remoteSave(inst);
  if (remote) {
    const merged = mergeCanonicalRemote(inst, typeof remote === "object" ? remote : undefined);
    return { ...stripSecrets(merged), via: "relay", has_secret: merged.has_secret || !!(inst.secret || inst.endpoint?.secret) };
  }
  lsWrite(inst);
  return inst;
}

function lsWrite(inst: KlankerInstance): void {
  const clean = stripSecrets(inst);
  const ls = load(LS_INSTANCES, [] as KlankerInstance[]);
  const arr = Array.isArray(ls) ? ls.map(stripSecrets) : [];
  const idx = arr.findIndex((i) => i.id === clean.id);
  if (idx >= 0) arr[idx] = clean;
  else arr.push(clean);
  localStorage.setItem(LS_INSTANCES, JSON.stringify(arr));
}

/** The managed local serve entry for desktop builds. */
export function desktopLocalInstance(): KlankerInstance {
  const now = new Date().toISOString();
  return {
    id: "local",
    name: "klanker (local)",
    slug: "local",
    role: "",
    provider: "",
    model: "",
    workspace: "",
    lock_workspace: false,
    port: 8787,
    system_prompt: "",
    kind: "local",
    endpoint: { base_url: `http://127.0.0.1:${localServePort}` },
    created_at: now,
    updated_at: now,
  };
}

export function localInstance(): KlankerInstance {
  const now = new Date().toISOString();
  const host = (window.location.hostname.split(".")[0] || "klanker").toLowerCase();
  return {
    id: "local",
    name: host === "localhost" || host === "127" ? "klanker" : host,
    slug: "local",
    role: "",
    provider: "",
    model: "",
    workspace: "",
    lock_workspace: false,
    port: 0,
    system_prompt: "",
    kind: "local",
    endpoint: { base_url: "" },
    created_at: now,
    updated_at: now,
  };
}
