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

/** True for the browser-authenticator cancellation family — not a failure. */
export function isPasskeyCancellation(err: unknown): boolean {
  return err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "AbortError");
}

// --- HTTP ---------------------------------------------------------------------

/** Error renderer matching api.ts: unwrap the relay's JSON {error} body. */
function renderHttpError(status: number, body: string): string {
  let msg = body;
  try {
    const parsed = JSON.parse(body) as { error?: string; detail?: string };
    msg = parsed.error || parsed.detail || body;
  } catch {}
  if (/^\s*</.test(msg)) msg = msg.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return `${status}${msg ? `: ${String(msg).slice(0, 300)}` : ""}`;
}

/** Passkey endpoints live on the serving relay (same-origin for the web
 *  surface — AuthGate, SettingsPanel). Cookies carry the session; no bearer
 *  secret is ever held by the browser client. */
async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, init);
  const body = await res.text().catch(() => "");
  if (!res.ok) throw new Error(renderHttpError(res.status, body));
  try {
    return JSON.parse(body) as T;
  } catch {
    return body as unknown as T;
  }
}

const post = <T>(path: string, payload?: object) =>
  call<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });

export async function fetchAuthStatus(): Promise<AuthStatus> {
  const r = await call<Record<string, unknown>>("/v1/auth/status");
  return {
    authenticated: !!r.authenticated,
    enabled: !!r.enabled,
    user: typeof r.user === "string" ? r.user : "",
    cookie_warning: typeof r.cookie_warning === "string" ? r.cookie_warning : undefined,
    auth_mode: typeof r.auth_mode === "string" ? r.auth_mode : "compat",
    did_auth_enabled: r.did_auth_enabled !== false,
    passkey_count: typeof r.passkey_count === "number" ? r.passkey_count : 0,
  };
}

export async function passkeyRegisterOptions(): Promise<ServerCreationOptions> {
  return post<ServerCreationOptions>("/v1/auth/passkey/register/options");
}

export async function passkeyRegisterVerify(payload: AttestationPayload): Promise<PasskeyRow> {
  const r = await post<{ ok?: boolean; credential?: PasskeyRow }>("/v1/auth/passkey/register/verify", payload);
  if (!r.ok || !r.credential) throw new Error("registration failed");
  return r.credential;
}

export async function passkeyLoginOptions(): Promise<ServerRequestOptions> {
  return post<ServerRequestOptions>("/v1/auth/passkey/login/options");
}

export async function passkeyLoginVerify(payload: AssertionPayload): Promise<{ ok: boolean; token?: string }> {
  const r = await post<{ ok?: boolean; token?: string }>("/v1/auth/passkey/login/verify", payload);
  if (!r.ok) throw new Error("passkey sign-in failed");
  return { ok: true, token: r.token };
}

export async function listPasskeys(): Promise<PasskeyRow[]> {
  const r = await call<{ ok?: boolean; passkeys?: PasskeyRow[] }>("/v1/auth/passkeys");
  return Array.isArray(r.passkeys) ? r.passkeys : [];
}

export async function deletePasskey(credentialId: string): Promise<void> {
  await call(`/v1/auth/passkeys/${encodeURIComponent(credentialId)}`, { method: "DELETE" });
}
