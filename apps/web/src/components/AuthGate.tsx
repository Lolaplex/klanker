import { useEffect, useState } from "react";
import { api, caps, localInstance, rememberSecret, secretAccount } from "../services/api";
import { classifyPairHash, fullInviteUrl } from "../pairLink";
import { copyText } from "../lib/clipboard";
import {
  fetchAuthStatus,
  isPasskeyCancellation,
  isWebAuthnAvailable,
  passkeyErrorDiagnostic,
  passkeyLoginOptions,
  passkeyLoginVerify,
  serializeAssertion,
  toRequestOptions,
} from "../services/passkeyApi";

export type AuthState = "checking" | "needed" | "ok";

interface PairPrompt {
  token: string;
  ws: string;
  mode: string;
  /** Full original `#…` fragment captured before replaceState clears it —
   *  "copy invite for the app" must copy a link parsePairInput accepts,
   *  not a bare token nobody can redeem (klanker#159 U04). */
  hash: string;
}

function nonWebPairError(mode: string): Error & { pairMode?: string } {
  const err = new Error(
    `that link paired a ${mode} device — it is consumed; mint a fresh invite and use Join shared workspace in the app`
  ) as Error & { pairMode?: string };
  err.pairMode = mode;
  return err;
}

/** Passkey/WebAuthn login returns the same signed session as a Bearer token,
 *  pair redemption may return one, and the compat operator token is itself a
 *  bearer credential. Cookies cover relay-hosted browsers; desktop/custom-origin
 *  surfaces need that credential in the OS keyring before reload. */
async function persistSessionToken(token?: string): Promise<void> {
  const clean = (token || "").trim();
  if (!clean) return;
  const inst = localInstance();
  const account = secretAccount(inst);
  rememberSecret(account, clean);
  if (caps.keyring) await api.secretSet(account, clean);
}

/** Same-origin relay login gate. Passkeys are the owner-primary path, web
 *  pair codes are the recovery/bootstrap path in every auth mode, and the raw
 *  operator token is only a collapsed compat-mode fallback. */
export function AuthGate({ auth }: { auth: Exclude<AuthState, "ok"> }) {
  const [loginToken, setLoginToken] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [cookieWarning, setCookieWarning] = useState<string | null>(null);
  const [pairPrompt, setPairPrompt] = useState<PairPrompt | null>(null);
  const [pairCopied, setPairCopied] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [authMode, setAuthMode] = useState<string>("compat");
  const [passkeyCount, setPasskeyCount] = useState(0);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyNote, setPasskeyNote] = useState<string | null>(null);
  const [backendWebauthnError, setBackendWebauthnError] = useState<string | null>(null);

  const redeemWebPair = async (token: string) => {
    const res = await api.redeemPairToken(localInstance(), token);
    if (res.mode && res.mode !== "web") throw nonWebPairError(res.mode);
    await persistSessionToken(res.token);
    window.location.reload();
  };

  const redeem = (token: string) => {
    setLoginBusy(true);
    setLoginError(null);
    void redeemWebPair(token).catch((err) => {
      if ((err as { pairMode?: string }).pairMode) setPairPrompt(null);
      setLoginError(err instanceof Error ? err.message : String(err));
      setLoginBusy(false);
    });
  };

  // `#pair=<token>` handling (klanker#151): only a BARE web-session link
  // auto-redeems. A fragment carrying ws=/kind= markers is a device or
  // workspace invite — burning the single-use token in a browser would
  // mint a device credential nobody holds, so the user picks intent first.
  useEffect(() => {
    const originalHash = window.location.hash;
    const action = classifyPairHash(originalHash);
    if (action.kind === "none") return;
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {}
    if (action.kind === "confirm") {
      setPairPrompt({ token: action.token, ws: action.ws, mode: action.mode, hash: originalHash });
      return;
    }
    let stop = false;
    setLoginBusy(true);
    setLoginError(null);
    void redeemWebPair(action.token).catch((err) => {
      if (!stop) {
        setLoginError(err instanceof Error ? err.message : String(err));
        setLoginBusy(false);
      }
    });
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The relay reports an actionable warning when the session cookie was
  // minted under a different scheme/host (X-Forwarded-Proto mismatch).
  useEffect(() => {
    let stop = false;
    void fetchAuthStatus(localInstance())
      .then((s) => {
        if (stop) return;
        if (s.cookie_warning) setCookieWarning(String(s.cookie_warning));
        setAuthMode(s.auth_mode || "compat");
        setPasskeyCount(s.passkey_count);
        if (s.webauthn_available === false) {
          setBackendWebauthnError(s.webauthn_error || "relay WebAuthn verifier unavailable");
        }
      })
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, []);

  // Passkey login (klanker#336): options -> navigator.credentials.get ->
  // verify. The relay mints the same cookie as the legacy login and returns a
  // Bearer-capable signed session for non-cookie shells.
  const passkeyLogin = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setPasskeyNote(null);
    setLoginError(null);
    let rpId = "";
    try {
      const options = await passkeyLoginOptions(localInstance());
      rpId = options.rpId || "";
      const credential = (await navigator.credentials.get({
        publicKey: toRequestOptions(options),
      })) as PublicKeyCredential | null;
      if (!credential) {
        setPasskeyNote("passkey sign-in cancelled");
        return;
      }
      const result = await passkeyLoginVerify(serializeAssertion(credential), localInstance());
      await persistSessionToken(result.token);
      window.location.reload();
    } catch (err) {
      if (isPasskeyCancellation(err)) {
        setPasskeyNote("passkey sign-in cancelled");
      } else {
        setLoginError(passkeyErrorDiagnostic(err, { rpId, operation: "sign-in" }));
      }
    } finally {
      setPasskeyBusy(false);
    }
  };

  const strictMode = authMode === "strict";
  const passkeyAvailable = isWebAuthnAvailable();
  const showPasskeyButton = passkeyCount > 0;

  const submitLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loginBusy || !loginToken.trim()) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const credential = loginToken.trim();
      await api.login(localInstance(), credential);
      // Desktop shells cannot rely on the relay-domain cookie; the operator
      // token itself is their bearer credential and belongs in the OS keyring.
      await persistSessionToken(credential);
      window.location.reload();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : String(err));
      setLoginBusy(false);
    }
  };

  const submitPairCode = (e: React.FormEvent) => {
    e.preventDefault();
    const credential = pairCode.trim();
    if (loginBusy || !credential) return;
    redeem(credential);
  };

  if (pairPrompt) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-main text-ink-primary font-sans p-4">
        <div className="w-full max-w-sm rounded-lg border border-subtle bg-surface p-5 flex flex-col gap-3 font-mono text-xs shadow-lg">
          <div className="text-ink-secondary tracking-widest uppercase">KLANKER</div>
          <div className="text-ink-primary text-sm">pair device or web login?</div>
          <p className="text-ink-muted leading-relaxed">
            This link {pairPrompt.ws ? (
              <>joins workspace <span className="text-ink-primary">{pairPrompt.ws}</span> — it pairs a <span className="text-ink-primary">device</span>, not a browser.</>
            ) : (
              <>carries a <span className="text-ink-primary">{pairPrompt.mode || "device"}</span> pairing token — it pairs a device, not a browser.</>
            )}{" "}
            It is single-use: redeeming it on the wrong surface consumes it.
          </p>
          <button
            type="button"
            onClick={() => {
              const inviteUrl = fullInviteUrl(window.location.origin, pairPrompt.hash);
              void copyText(inviteUrl).then((ok) => setPairCopied(ok));
            }}
            className="rounded-md border border-strong px-3 py-2 text-left hover:bg-hover"
          >
            {pairCopied ? "invite copied — paste it in the app under Join shared workspace" : "copy invite for the app — workspace menu → Join shared workspace"}
          </button>
          <button
            type="button"
            disabled={loginBusy}
            onClick={() => redeem(pairPrompt.token)}
            className="rounded-md border border-strong px-3 py-2 hover:bg-hover disabled:opacity-50"
          >
            {loginBusy ? "…" : "web login — redeem here (consumes the link)"}
          </button>
          <button
            type="button"
            onClick={() => {
              setPairPrompt(null);
              setLoginBusy(false);
            }}
            className="text-ink-dim hover:text-ink-primary text-left"
          >
            dismiss — choose another sign-in method
          </button>
          {loginError && <div className="text-danger">{loginError}</div>}
        </div>
      </div>
    );
  }

  const passkeyBlock = showPasskeyButton ? (
    <section className="flex flex-col gap-2" data-testid="passkey-login-section">
      {passkeyAvailable ? (
        <button
          type="button"
          data-testid="passkey-login-button"
          disabled={passkeyBusy || loginBusy}
          onClick={() => void passkeyLogin()}
          className="inline-flex min-h-10 items-center justify-center rounded-md border border-accent bg-accent px-3 py-2 font-medium text-accent-ink hover:bg-accent-hover disabled:opacity-50"
        >
          {passkeyBusy ? "…" : "Sign in with Passkey"}
        </button>
      ) : (
        <div className="rounded-md border border-subtle px-3 py-2 text-ink-dim" data-testid="passkey-unavailable">
          this browser does not support passkeys
        </div>
      )}
      {passkeyNote && <div className="text-ink-dim">{passkeyNote}</div>}
    </section>
  ) : null;

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-main text-ink-primary font-sans p-4">
      {auth === "needed" ? (
        <div className="w-full max-w-sm rounded-lg border border-subtle bg-surface p-5 flex flex-col gap-4 font-mono text-xs shadow-lg" data-testid="auth-gate-card">
          <div>
            <div className="text-ink-secondary tracking-widest uppercase">KLANKER</div>
            <div className="mt-1 text-sm text-ink-primary">Owner sign-in</div>
            <p className="mt-1 leading-relaxed text-ink-muted">
              Unlock this relay with a passkey or a one-time web pair code.
            </p>
          </div>

          {strictMode && (
            <div className="rounded-md border border-subtle bg-elevated px-3 py-2 text-ink-muted" data-testid="strict-auth-notice">
              Strict DID/Passkey auth enabled — operator token login is disabled on this relay.
            </div>
          )}
          {backendWebauthnError && (
            <div className="rounded-md border border-danger/50 px-3 py-2 text-danger" data-testid="authgate-webauthn-error">
              {backendWebauthnError}
            </div>
          )}
          {loginError && <div className="rounded-md border border-danger/50 px-3 py-2 text-danger" data-testid="authgate-error">{loginError}</div>}
          {cookieWarning && <div className="rounded-md border border-warn/50 px-3 py-2 text-warn">{cookieWarning}</div>}

          {passkeyBlock}

          <section className="flex flex-col gap-2" data-testid="pair-code-login">
            <button
              type="button"
              data-testid="pair-code-toggle"
              aria-expanded={pairOpen}
              onClick={() => setPairOpen((open) => !open)}
              className="inline-flex min-h-10 items-center justify-center rounded-md border border-strong px-3 py-2 text-ink-primary hover:bg-hover"
            >
              Sign in with Pair Code
            </button>
            {pairOpen && (
              <form onSubmit={submitPairCode} className="flex flex-col gap-2 rounded-md border border-subtle bg-elevated p-3" data-testid="pair-code-form">
                <label className="text-ink-muted" htmlFor="pair-code-input">
                  one-time web pair code or pair token
                </label>
                <input
                  id="pair-code-input"
                  data-testid="pair-code-input"
                  value={pairCode}
                  onChange={(e) => setPairCode(e.target.value)}
                  placeholder="XXXX-XXXX or pair token"
                  autoComplete="one-time-code"
                  className="bg-surface border border-subtle px-3 py-2 outline-none focus:border-strong"
                />
                <button
                  type="submit"
                  data-testid="pair-code-submit"
                  disabled={loginBusy || !pairCode.trim()}
                  className="rounded-md border border-strong px-3 py-2 hover:bg-hover disabled:opacity-50"
                >
                  {loginBusy ? "…" : "redeem pair code"}
                </button>
              </form>
            )}
          </section>

          {!strictMode && (
            <details className="rounded-md border border-subtle bg-elevated px-3 py-2" data-testid="operator-token-login">
              <summary className="cursor-pointer select-none text-ink-muted hover:text-ink-primary">
                Operator token fallback
              </summary>
              <form onSubmit={submitLogin} className="mt-3 flex flex-col gap-2" data-testid="operator-token-form">
                <input
                  type="password"
                  value={loginToken}
                  onChange={(e) => setLoginToken(e.target.value)}
                  placeholder="relay web token"
                  autoComplete="current-password"
                  className="bg-surface border border-subtle px-3 py-2 outline-none focus:border-strong"
                />
                <button
                  type="submit"
                  disabled={loginBusy || !loginToken.trim()}
                  className="rounded-md border border-strong px-3 py-2 hover:bg-hover disabled:opacity-50"
                >
                  {loginBusy ? "…" : "unlock with operator token"}
                </button>
                <p className="text-[10px] leading-relaxed text-ink-dim">
                  RELAY_WEB_TOKEN is the recovery path only; prefer a passkey after first sign-in.
                </p>
              </form>
            </details>
          )}
        </div>
      ) : (
        <div className="text-ink-dim font-mono text-xs">…</div>
      )}
    </div>
  );
}
