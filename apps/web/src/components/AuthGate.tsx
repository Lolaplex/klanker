import { useEffect, useState } from "react";
import { api, localInstance } from "../services/api";
import {classifyPairHash, fullInviteUrl } from "../pairLink";
import {
  isPasskeyCancellation,
  isWebAuthnAvailable,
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

/** Same-origin relay token gate. "checking" renders the quiet spinner,
 *  "needed" the token form; a good login sets the cookie and reloads. */
export function AuthGate({ auth }: { auth: Exclude<AuthState, "ok"> }) {
  const [loginToken, setLoginToken] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [cookieWarning, setCookieWarning] = useState<string | null>(null);
  const [pairPrompt, setPairPrompt] = useState<PairPrompt | null>(null);
  const [pairCopied, setPairCopied] = useState(false);
  const [authMode, setAuthMode] = useState<string>("compat");
  const [passkeyCount, setPasskeyCount] = useState(0);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyNote, setPasskeyNote] = useState<string | null>(null);

  const redeem = (token: string) => {
    setLoginBusy(true);
    setLoginError(null);
    void api
      .redeemPairToken(localInstance(), token)
      .then((res) => {
        if (res.mode && res.mode !== "web") {
          // The stored mode wins: a ws/remote invite redeemed here minted
          // a device credential instead of a cookie — the link is spent.
          setPairPrompt(null);
          setLoginError(
            `that link paired a ${res.mode} device — it is consumed; mint a fresh invite and use Join shared workspace in the app`
          );
          setLoginBusy(false);
          return;
        }
        window.location.reload();
      })
      .catch((err) => {
        setLoginError(`pairing failed: ${err instanceof Error ? err.message : String(err)}`);
        setLoginBusy(false);
      });
    // callers own the stop flag via unmount/choice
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
    void api
      .redeemPairToken(localInstance(), action.token)
      .then((res) => {
        if (res.mode && res.mode !== "web") {
          if (!stop) {
            setLoginError(
              `that link paired a ${res.mode} device — it is consumed; mint a fresh invite and use Join shared workspace in the app`
            );
            setLoginBusy(false);
          }
          return;
        }
        if (!stop) window.location.reload();
      })
      .catch((err) => {
        if (!stop) {
          setLoginError(`pairing failed: ${err instanceof Error ? err.message : String(err)}`);
          setLoginBusy(false);
        }
      });
    return () => {
      stop = true;
    };
  }, []);

  // The relay reports an actionable warning when the session cookie was
  // minted under a different scheme/host (X-Forwarded-Proto mismatch).
  useEffect(() => {
    let stop = false;
    void fetch("/v1/auth/status")
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => {
        if (stop || !s) return;
        if (s.cookie_warning) setCookieWarning(String(s.cookie_warning));
        if (typeof s.auth_mode === "string") setAuthMode(s.auth_mode);
        if (typeof s.passkey_count === "number") setPasskeyCount(s.passkey_count);
      })
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, []);

  // Passkey login (klanker#336): options -> navigator.credentials.get ->
  // verify. The relay mints the exact same cookie as the legacy login, so a
  // success is a reload, identical to submitLogin.
  const passkeyLogin = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setPasskeyNote(null);
    setLoginError(null);
    try {
      const options = await passkeyLoginOptions();
      const credential = (await navigator.credentials.get({
        publicKey: toRequestOptions(options),
      })) as PublicKeyCredential | null;
      if (!credential) {
        setPasskeyNote("passkey sign-in cancelled");
        setPasskeyBusy(false);
        return;
      }
      await passkeyLoginVerify(serializeAssertion(credential));
      window.location.reload();
    } catch (err) {
      if (isPasskeyCancellation(err)) {
        setPasskeyNote("passkey sign-in cancelled");
      } else {
        setLoginError(err instanceof Error ? err.message : String(err));
      }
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
      await api.login(localInstance(), loginToken.trim());
      window.location.reload();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : String(err));
      setLoginBusy(false);
    }
  };

  if (pairPrompt) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-main text-ink-primary font-sans p-4">
        <div className="w-80 flex flex-col gap-3 font-mono text-xs">
          <div className="text-ink-secondary tracking-widest uppercase">KLANKER</div>
          <div className="text-ink-primary">pair device or web login?</div>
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
              void navigator.clipboard?.writeText(inviteUrl).then(() => setPairCopied(true)).catch(() => {});
            }}
            className="border border-strong px-3 py-2 text-left hover:bg-hover"
          >
            {pairCopied ? "invite copied — paste it in the app under Join shared workspace" : "copy invite for the app — workspace menu → Join shared workspace"}
          </button>
          <button
            type="button"
            disabled={loginBusy}
            onClick={() => redeem(pairPrompt.token)}
            className="border border-strong px-3 py-2 hover:bg-hover disabled:opacity-50"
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
            dismiss — plain token login
          </button>
          {loginError && <div className="text-red-500">{loginError}</div>}
        </div>
      </div>
    );
  }

  const passkeyBlock = showPasskeyButton ? (
    <>
      {passkeyAvailable ? (
        <button
          type="button"
          data-testid="passkey-login-button"
          disabled={passkeyBusy || loginBusy}
          onClick={() => void passkeyLogin()}
          className="border border-strong px-3 py-2 hover:bg-hover disabled:opacity-50"
        >
          {passkeyBusy ? "…" : "Sign in with Passkey"}
        </button>
      ) : (
        <div className="text-ink-dim" data-testid="passkey-unavailable">
          this browser does not support passkeys
        </div>
      )}
      {passkeyNote && <div className="text-ink-dim">{passkeyNote}</div>}
    </>
  ) : null;

  const loginFields = (
    <>
      <input
        type="password"
        value={loginToken}
        onChange={(e) => setLoginToken(e.target.value)}
        placeholder="relay web token"
        autoFocus
        className="bg-surface border border-strong px-3 py-2 outline-none focus:border-strong"
      />
      {loginError && <div className="text-red-500">{loginError}</div>}
      {cookieWarning && <div className="text-amber-500">{cookieWarning}</div>}
      <button
        type="submit"
        disabled={loginBusy}
        className="border border-strong px-3 py-2 hover:bg-hover disabled:opacity-50"
      >
        {loginBusy ? "..." : "unlock"}
      </button>
      {passkeyBlock}
    </>
  );

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-main text-ink-primary font-sans">
      {auth === "needed" ? (
        strictMode ? (
          <div className="w-72 flex flex-col gap-3 font-mono text-xs">
            <div className="text-ink-secondary tracking-widest uppercase">KLANKER</div>
            <div className="text-ink-muted" data-testid="strict-auth-notice">
              Strict DID/Passkey auth enabled — token login is disabled on this relay.
            </div>
            {loginError && <div className="text-red-500">{loginError}</div>}
            {cookieWarning && <div className="text-amber-500">{cookieWarning}</div>}
            {passkeyBlock}
          </div>
        ) : (
          <form onSubmit={submitLogin} className="w-72 flex flex-col gap-3 font-mono text-xs">
            <div className="text-ink-secondary tracking-widest uppercase">KLANKER</div>
            {loginFields}
          </form>
        )
      ) : (
        <div className="text-ink-dim font-mono text-xs">…</div>
      )}
    </div>
  );
}
