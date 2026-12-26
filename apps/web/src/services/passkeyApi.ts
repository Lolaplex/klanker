import { caps, localRelayBaseUrl } from "./api";

/** Passkey/WebAuthn API helpers (klanker#335/#336).
 *
 *  Wire contract: agents-relay `webauthn.py` + `http_adapter.py`. All binary
 *  fields on the wire are unpadded base64url strings; the server compares
 *  `body.id`/`body.rawId` against the base64url credential id, which is
 *  exactly what the browser exposes as `PublicKeyCredential.id`.
 *
 *  Endpoints:
 *    GET    /v1/auth/status                      -> auth_mode/passkey_count/…
 *    POST   /v1/auth/passkey/register/options    -> creation options JSON
 *    POST   /v1/auth/passkey/register/verify     -> {ok, credential}
 *    GET    /v1/auth/passkeys                    -> {ok, passkeys: [...]}
 *    DELETE /v1/auth/passkeys/<credential_id>    -> {ok, credential_id}
 *    POST   /v1/auth/passkey/login/options       -> request options JSON
 *    POST   /v1/auth/passkey/login/verify        -> {ok, auth_method, token}
 */

// --- wire types ------------------------------------------------------------

export interface AuthStatus {
  authenticated: boolean;
  enabled: boolean;
  user: string;
  cookie_warning?: string;
  /** "compat" keeps the legacy static-secret login; "strict" refuses it. */
  auth_mode: string;
  did_auth_enabled: boolean;
  passkey_count: number;
  /** False when the relay cannot load/run its WebAuthn verifier at all. */
  webauthn_available?: boolean;
  /** Backend verifier/import/storage diagnostic when unavailable. */
  webauthn_error?: string;
}

export interface PasskeyRow {
  credential_id: string;
  label: string;
  alg: number;
  sign_count: number;
  created_at: number;
}

export interface ServerCreationOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: string; alg: number }[];
  timeout?: number;
  attestation?: string;
  authenticatorSelection?: {
    authenticatorAttachment?: string;
    residentKey?: string;
    userVerification?: string;
  };
}

export interface ServerRequestOptions {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: string;
  allowCredentials?: { type: string; id: string }[];
}

/** Serialized attestation the relay expects on register/verify. */
export interface AttestationPayload {
  id: string;
  rawId: string;
  type: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
  };
  label?: string;
}

/** Serialized assertion the relay expects on login/verify. */
export interface AssertionPayload {
  id: string;
  rawId: string;
  type: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

// --- base64url <-> binary ---------------------------------------------------

export function arrayBufferToBase64url(buf: ArrayBuffer | ArrayBufferView): string {
  const bytes = buf instanceof ArrayBuffer
    ? new Uint8Array(buf)
    : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlToArrayBuffer(value: string): ArrayBuffer {
  const clean = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// --- option/response conversion ----------------------------------------------

/** Server creation options JSON -> PublicKeyCredentialCreationOptions. */
export function toCreationOptions(server: ServerCreationOptions): PublicKeyCredentialCreationOptions {
  return {
    challenge: base64urlToArrayBuffer(server.challenge),
    rp: { id: server.rp.id, name: server.rp.name },
    user: {
      id: base64urlToArrayBuffer(server.user.id),
      name: server.user.name,
      displayName: server.user.displayName,
    },
    pubKeyCredParams: server.pubKeyCredParams.map((p) => ({
      type: p.type as PublicKeyCredentialType,
      alg: p.alg,
    })),
    timeout: server.timeout,
    attestation: (server.attestation || "none") as AttestationConveyancePreference,
    authenticatorSelection: server.authenticatorSelection
      ? {
          authenticatorAttachment: server.authenticatorSelection.authenticatorAttachment as AuthenticatorAttachment | undefined,
          residentKey: server.authenticatorSelection.residentKey as ResidentKeyRequirement | undefined,
          userVerification: server.authenticatorSelection.userVerification as UserVerificationRequirement | undefined,
        }
      : undefined,
  };
}

/** Server request options JSON -> PublicKeyCredentialRequestOptions. */
export function toRequestOptions(server: ServerRequestOptions): PublicKeyCredentialRequestOptions {
  return {
    challenge: base64urlToArrayBuffer(server.challenge),
    rpId: server.rpId,
    timeout: server.timeout,
    userVerification: (server.userVerification || "preferred") as UserVerificationRequirement,
    allowCredentials: (server.allowCredentials || []).map((c) => ({
      type: c.type as PublicKeyCredentialType,
      id: base64urlToArrayBuffer(c.id),
    })),
  };
}

/** navigator.credentials.create result -> relay verify payload. */
export function serializeAttestation(credential: PublicKeyCredential, label?: string): AttestationPayload {
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    rawId: arrayBufferToBase64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: arrayBufferToBase64url(response.clientDataJSON),
      attestationObject: arrayBufferToBase64url(response.attestationObject),
    },
    ...(label ? { label } : {}),
  };
}

/** navigator.credentials.get result -> relay verify payload. */
export function serializeAssertion(credential: PublicKeyCredential): AssertionPayload {
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: arrayBufferToBase64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: arrayBufferToBase64url(response.clientDataJSON),
      authenticatorData: arrayBufferToBase64url(response.authenticatorData),
      signature: arrayBufferToBase64url(response.signature),
      userHandle: response.userHandle ? arrayBufferToBase64url(response.userHandle) : null,
    },
  };
}

export function isWebAuthnAvailable(): boolean {
  return typeof window !== "undefined" && !!window.PublicKeyCredential;
}

function errorName(err: unknown): string {
  if (err && typeof err === "object") {
    const name = String((err as { name?: unknown }).name || "").trim();
    if (name) return name;
  }
  return err instanceof Error ? "Error" : "UnknownError";
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || "";
  if (err && typeof err === "object") return String((err as { message?: unknown }).message || "");
  return String(err || "");
}

/** True only when the browser/authenticator explicitly reports user
 *  cancellation. NotAllowedError is NOT enough: browsers also use it for
 *  RP/origin/security-context failures, and hiding those as "cancelled" makes
 *  broken enrollment indistinguishable from a user abort. */
export function isPasskeyCancellation(err: unknown): boolean {
  const name = errorName(err);
  if (name === "AbortError") return true;
  if (name !== "NotAllowedError") return false;
  return /(?:cancelled|canceled) by user|user (?:cancelled|canceled|declined|denied)/i.test(errorMessage(err));
}

export type WebAuthnOriginIssueKind = "tauri" | "loopback-ip" | "raw-ip";

export interface WebAuthnOriginIssue {
  kind: WebAuthnOriginIssueKind;
  origin: string;
  hostname: string;
  /** Loopback-IP only: same scheme/port on the WebAuthn-viable localhost name. */
  localhostOrigin?: string;
}

const ipv4Host = (host: string): boolean => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/** Detect origins that cannot produce portable/valid WebAuthn ceremonies.
 *  Tauri custom webview schemes are caller origins in production desktop;
 *  raw IP hosts are not valid relying-party domains. `localhost` itself is
 *  fine — `127.0.0.1` is the trap because the relay prints it by default. */
export function detectWebAuthnOriginIssue(origin = ""): WebAuthnOriginIssue | null {
  const raw = (origin || (typeof window !== "undefined" ? window.location.origin : "")).trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const protocol = url.protocol.toLowerCase();
  const hostname = url.hostname.toLowerCase();
  const displayOrigin = url.origin === "null" ? raw.replace(/\/+$/, "") : url.origin;
  if (protocol === "tauri:" || hostname === "tauri.localhost" || hostname.endsWith(".tauri.localhost")) {
    return { kind: "tauri", origin: displayOrigin, hostname };
  }
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if ((ipv4Host(bareHost) && bareHost.startsWith("127.")) || bareHost === "::1") {
    const port = url.port ? `:${url.port}` : "";
    return {
      kind: "loopback-ip",
      origin: displayOrigin,
      hostname: bareHost,
      localhostOrigin: `${url.protocol}//localhost${port}`,
    };
  }
  if (ipv4Host(bareHost) || bareHost.includes(":")) {
    return { kind: "raw-ip", origin: displayOrigin, hostname: bareHost };
  }
  return null;
}

/** Render the honest browser/backend failure plus the origin/RP pair needed
 *  to diagnose the dominant WebAuthn misconfiguration. Never collapse this to
 *  a generic cancellation string. */
export function passkeyErrorDiagnostic(err: unknown, opts: { rpId?: string; operation?: string } = {}): string {
  const name = errorName(err);
  const message = errorMessage(err).trim();
  const operation = opts.operation || "ceremony";
  const base = `${name}: ${message || `passkey ${operation} failed`}`;
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "unknown";
  return opts.rpId
    ? `${base} — origin ${origin} vs rp.id ${opts.rpId}`
    : `${base} — origin ${origin}`;
}

// --- HTTP ---------------------------------------------------------------------

/** Error renderer matching api.ts: unwrap the relay's JSON {error} body. */
function renderHttpError(status: number, body: string): string {
  let msg = body;
  try {
    const parsed = JSON.parse(body) as {
      error?: string;
      detail?: string;
      hint?: string;
      rp_id?: string;
      expected_origin?: string;
      webauthn_error?: string;
    };
    const code = parsed.error || "";
    const detail = parsed.detail || parsed.webauthn_error || "";
    msg = code && detail && detail !== code ? `${code} — ${detail}` : detail || code || body;
    const extras = [
      parsed.rp_id ? `rp.id ${parsed.rp_id}` : "",
      parsed.expected_origin ? `expected origin ${parsed.expected_origin}` : "",
      parsed.hint || "",
    ].filter(Boolean);
    if (extras.length) msg = `${msg} (${extras.join("; ")})`;
  } catch {}
  if (/^\s*</.test(msg)) msg = msg.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return `${status}${msg ? `: ${String(msg).slice(0, 500)}` : ""}`;
}

/** Optional target relay for passkey calls. Accepts either the plain
 *  `{url, token}` shape or a full KlankerInstance (`endpoint.base_url` /
 *  `base_url` + `secret`). Without it the calls stay same-origin and rely on
 *  the session cookie — in Tauri desktop or bearer-token sessions there is
 *  no cookie, so the instance must be passed or every call 401s. */
export interface PasskeyTarget {
  url?: string;
  token?: string;
  base_url?: string;
  secret?: string;
  kind?: string;
  endpoint?: { base_url?: string; secret?: string };
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "localhost" || bare === "::1") return true;
  return ipv4Host(bare) && bare.startsWith("127.");
}

function normalizeLoopbackBase(base: string): string {
  if (!base) return base;
  try {
    const url = new URL(base);
    if (isLoopbackHost(url.hostname) && url.hostname.replace(/^\[|\]$/g, "").toLowerCase() !== "localhost") {
      url.hostname = "localhost";
    }
    return url.origin;
  } catch {
    return base;
  }
}

function resolveTarget(instance?: PasskeyTarget | null): { base: string; token: string } {
  if (!instance) return { base: "", token: "" };
  let base = (instance.url || instance.endpoint?.base_url || instance.base_url || "").replace(/\/+$/, "");
  // Desktop production runs the UI on a custom webview origin, so a bare
  // synthetic local instance must still address the managed loopback relay.
  if (!base && caps.spawn && instance.kind === "local") base = localRelayBaseUrl();
  const token = (instance.token || instance.endpoint?.secret || instance.secret || "").trim();
  base = normalizeLoopbackBase(base);
  if (
    base &&
    typeof window !== "undefined" &&
    window.location?.protocol === "http:" &&
    window.location?.hostname?.toLowerCase() === "localhost"
  ) {
    try {
      const winUrl = new URL(window.location.origin);
      const targetUrl = new URL(base);
      if (Boolean(winUrl.port) && isLoopbackHost(targetUrl.hostname) && targetUrl.origin !== winUrl.origin) {
        return { base: "", token };
      }
    } catch {
      /* unparseable base stays as-is */
    }
  }
  return { base, token };
}

export const resolvePasskeyTargetForTest = resolveTarget;

/** Canonical relay enrollment URL for a custom-webview shell. Instance base
 *  wins because desktop remotes can run on non-default ports; the loopback
 *  fallback only covers a bare same-origin card with no target context. */
export function canonicalPasskeyUrl(instance?: PasskeyTarget | null): string {
  const base = resolveTarget(instance).base || localRelayBaseUrl();
  try {
    const url = new URL(base);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if ((/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && host.startsWith("127.")) || host === "::1") {
      url.hostname = "localhost";
    }
    return `${url.origin}/`;
  } catch {
    return `${base.replace(/\/+$/, "")}/`;
  }
}

/** Passkey endpoints live on the serving relay. Cookies carry the session
 *  when same-origin (`credentials: "include"` always); a bearer token is
 *  attached whenever the target carries one so non-cookie sessions auth too. */
async function call<T>(path: string, init: RequestInit = {}, instance?: PasskeyTarget | null): Promise<T> {
  const { base, token } = resolveTarget(instance);
  const headers = new Headers(init.headers || {});
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(`${base}${path}`, { ...init, headers, credentials: "include" });
  const body = await res.text().catch(() => "");
  if (!res.ok) throw new Error(renderHttpError(res.status, body));
  try {
    return JSON.parse(body) as T;
  } catch {
    return body as unknown as T;
  }
}

const post = <T>(path: string, payload?: object, instance?: PasskeyTarget | null) =>
  call<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  }, instance);

export async function fetchAuthStatus(instance?: PasskeyTarget | null): Promise<AuthStatus> {
  const r = await call<Record<string, unknown>>("/v1/auth/status", {}, instance);
  return {
    authenticated: !!r.authenticated,
    enabled: !!r.enabled,
    user: typeof r.user === "string" ? r.user : "",
    cookie_warning: typeof r.cookie_warning === "string" ? r.cookie_warning : undefined,
    auth_mode: typeof r.auth_mode === "string" ? r.auth_mode : "compat",
    did_auth_enabled: r.did_auth_enabled !== false,
    passkey_count: typeof r.passkey_count === "number" ? r.passkey_count : 0,
    webauthn_available: typeof r.webauthn_available === "boolean" ? r.webauthn_available : undefined,
    webauthn_error: typeof r.webauthn_error === "string" ? r.webauthn_error : undefined,
  };
}

export async function passkeyRegisterOptions(instance?: PasskeyTarget | null): Promise<ServerCreationOptions> {
  return post<ServerCreationOptions>("/v1/auth/passkey/register/options", undefined, instance);
}

export async function passkeyRegisterVerify(payload: AttestationPayload, instance?: PasskeyTarget | null): Promise<PasskeyRow> {
  const r = await post<{ ok?: boolean; credential?: PasskeyRow }>("/v1/auth/passkey/register/verify", payload, instance);
  if (!r.ok || !r.credential) throw new Error("registration failed");
  return r.credential;
}

export async function passkeyLoginOptions(instance?: PasskeyTarget | null): Promise<ServerRequestOptions> {
  return post<ServerRequestOptions>("/v1/auth/passkey/login/options", undefined, instance);
}

export async function passkeyLoginVerify(payload: AssertionPayload, instance?: PasskeyTarget | null): Promise<{ ok: boolean; token?: string }> {
  const r = await post<{ ok?: boolean; token?: string }>("/v1/auth/passkey/login/verify", payload, instance);
  if (!r.ok) throw new Error("passkey sign-in failed");
  return { ok: true, token: r.token };
}

export async function listPasskeys(instance?: PasskeyTarget | null): Promise<PasskeyRow[]> {
  const r = await call<{ ok?: boolean; passkeys?: PasskeyRow[] }>("/v1/auth/passkeys", {}, instance);
  return Array.isArray(r.passkeys) ? r.passkeys : [];
}

export async function deletePasskey(credentialId: string, instance?: PasskeyTarget | null): Promise<void> {
  await call(`/v1/auth/passkeys/${encodeURIComponent(credentialId)}`, { method: "DELETE" }, instance);
}
