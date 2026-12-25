import React, { useCallback, useEffect, useState } from "react";
import {
  canonicalPasskeyUrl,
  deletePasskey,
  detectWebAuthnOriginIssue,
  fetchAuthStatus,
  isPasskeyCancellation,
  isWebAuthnAvailable,
  listPasskeys,
  passkeyErrorDiagnostic,
  passkeyRegisterOptions,
  passkeyRegisterVerify,
  serializeAttestation,
  toCreationOptions,
  type AuthStatus,
  type PasskeyRow,
  type PasskeyTarget,
} from "../services/passkeyApi";
import { openExternalUrl } from "../services/desktopApi";
import { t as tr, useI18n } from "../i18n";

/** Passkey management card (klanker#335/#336): list registered passkeys,
 *  register a new one through navigator.credentials.create, remove with an
 *  inline confirm. The relay enrollment endpoints are operator-only — a
 *  401/403 surfaces as a visible error, never a silent empty list.
 *
 *  `instance` stays the only required surface prop (Settings passes it through
 *  unchanged). `origin` is optional embedding/test context; production callers
 *  normally omit it and the browser origin is used. */
export const PasskeysCard: React.FC<{ instance?: PasskeyTarget | null; origin?: string }> = ({ instance = null, origin = "" }) => {
  useI18n();
  const [rows, setRows] = useState<PasskeyRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const webauthn = isWebAuthnAvailable();
  const originIssue = detectWebAuthnOriginIssue(origin);
  const canonicalUrl = canonicalPasskeyUrl(instance);
  const backendUnavailable = authStatus?.webauthn_available === false;

  const refresh = useCallback(async () => {
    try {
      const list = await listPasskeys(instance);
      setRows(list);
      setError(null);
    } catch (e) {
      setRows([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [instance]);

  useEffect(() => {
    void refresh();
    void fetchAuthStatus(instance)
      .then((s) => setAuthStatus(s))
      .catch(() => setAuthStatus(null));
  }, [refresh, instance]);

  const register = async () => {
    if (busy || backendUnavailable) return;
    setBusy(true);
    setError(null);
    setNote(null);
    let rpId = "";
    try {
      const options = await passkeyRegisterOptions(instance);
      rpId = options.rp?.id || "";
      const credential = (await navigator.credentials.create({
        publicKey: toCreationOptions(options),
      })) as PublicKeyCredential | null;
      if (!credential) {
        setNote(tr("passkey registration cancelled"));
        return;
      }
      const cleanLabel = label.trim();
      await passkeyRegisterVerify(serializeAttestation(credential, cleanLabel || undefined), instance);
      setLabel("");
      setNote(tr("passkey registered"));
      await refresh();
    } catch (e) {
      if (isPasskeyCancellation(e)) {
        setNote(tr("passkey registration cancelled"));
      } else {
        setError(passkeyErrorDiagnostic(e, { rpId, operation: "registration" }));
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async (credentialId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await deletePasskey(credentialId, instance);
      setConfirmId(null);
      setNote(tr("passkey removed"));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const openCanonicalRelay = () => {
    void openExternalUrl(canonicalUrl).then((opened) => {
      if (!opened) window.open(canonicalUrl, "_blank", "noopener");
    });
  };

  if (authStatus?.did_auth_enabled === false) {
    return (
      <div className="border border-subtle rounded-md p-3" data-testid="passkeys-card">
        <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{tr("Passkeys")}</div>
        <p className="text-[10px] text-ink-dim">{tr("DID/Passkey auth is not enabled on this relay.")}</p>
      </div>
    );
  }

  return (
    <div className="border border-subtle rounded-md p-3" data-testid="passkeys-card">
      <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{tr("Passkeys")}</div>
      <p className="text-[10px] text-ink-dim mb-2">
        {tr("Sign in to this relay without the web token. Passkeys never leave this host.")}
      </p>

      {backendUnavailable && (
        <div className="mb-2 rounded-md border border-danger/50 bg-surface px-2.5 py-2" data-testid="passkeys-backend-unavailable">
          <div className="text-[10px] font-medium text-danger">{tr("relay WebAuthn unavailable")}</div>
          <p className="text-[10px] text-ink-dim mt-0.5">
            {authStatus?.webauthn_error || tr("The relay reported that its passkey verifier is not available.")}
          </p>
        </div>
      )}

      {originIssue?.kind === "loopback-ip" && (
        <div className="mb-2 rounded-md border border-warn/50 bg-surface px-2.5 py-2" data-testid="passkey-origin-warning">
          <div className="text-[10px] font-medium text-ink-primary">{tr("open enrollment through localhost")}</div>
          <p className="text-[10px] text-ink-dim mt-0.5">
            {tr("This page uses the raw IP origin")} <span className="text-ink-secondary">{originIssue.origin}</span>. {tr("Browsers cannot mint portable passkeys for an IP relying-party id.")}
          </p>
          <a
            href={originIssue.localhostOrigin || "http://localhost"}
            data-testid="passkey-localhost-link"
            className="mt-1 inline-flex min-h-7 items-center rounded-md border border-subtle px-2 py-0.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary"
          >
            {tr("open")} {originIssue.localhostOrigin || "localhost"}
          </a>
        </div>
      )}

      {originIssue?.kind === "raw-ip" && (
        <div className="mb-2 rounded-md border border-warn/50 bg-surface px-2.5 py-2" data-testid="passkey-origin-warning">
          <div className="text-[10px] font-medium text-ink-primary">{tr("raw IP origins cannot enroll passkeys")}</div>
          <p className="text-[10px] text-ink-dim mt-0.5">
            {tr("Use the relay's canonical hostname over HTTPS (or localhost on the same machine). Credentials minted against one IP alias are not portable to another host name.")}
          </p>
        </div>
      )}

      {originIssue?.kind === "tauri" && (
        <div className="mb-2 rounded-md border border-warn/50 bg-surface px-2.5 py-2" data-testid="passkey-origin-warning">
          <div className="text-[10px] font-medium text-ink-primary">{tr("enroll in the system browser")}</div>
          <p className="text-[10px] text-ink-dim mt-0.5">
            {tr("The desktop webview origin")} <span className="text-ink-secondary">{originIssue.origin}</span> {tr("is not the relay's WebAuthn relying-party origin. Open the relay in your browser, enroll there, then return here.")}
          </p>
          <button
            type="button"
            onClick={openCanonicalRelay}
            data-testid="passkey-open-relay"
            data-url={canonicalUrl}
            className="mt-1 inline-flex min-h-7 items-center rounded-md border border-subtle px-2 py-0.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary"
          >
            {tr("open relay in system browser")}
          </button>
        </div>
      )}

      {rows === null ? (
        <p className="text-[10px] text-ink-dim">{tr("loading…")}</p>
      ) : rows.length === 0 && !error ? (
        <p className="text-[10px] text-ink-dim" data-testid="passkeys-empty">{tr("no passkeys registered yet.")}</p>
      ) : (
        <ul className="space-y-1 mb-2" data-testid="passkeys-list">
          {rows.map((row) => (
            <li
              key={row.credential_id}
              className="flex items-center gap-2 bg-surface border border-subtle rounded-md px-2.5 py-1.5"
              data-testid="passkey-row"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[11px] text-ink-primary truncate">{row.label || tr("passkey")}</div>
                <div className="text-[10px] text-ink-dim">
                  {row.created_at ? tr("added {date}", { date: new Date(row.created_at * 1000).toLocaleDateString() }) : tr("added —")}
                  {typeof row.sign_count === "number" ? tr(" · used {count}×", { count: row.sign_count }) : ""}
                </div>
              </div>
              {confirmId === row.credential_id ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void remove(row.credential_id)}
                    data-testid="passkey-confirm-remove"
                    className="inline-flex min-h-7 items-center px-2 py-0.5 border border-danger/50 rounded-md text-[10px] text-danger hover:border-strong disabled:opacity-50"
                  >
                    {tr("confirm remove")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmId(null)}
                    className="inline-flex min-h-7 items-center px-2 py-0.5 border border-subtle rounded-md text-[10px] text-ink-secondary hover:border-strong disabled:opacity-50"
                  >
                    {tr("keep")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmId(row.credential_id)}
                  data-testid="passkey-remove"
                  className="inline-flex min-h-7 items-center px-2 py-0.5 border border-subtle rounded-md text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                >
                  {tr("remove")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {webauthn ? (
        <div className="flex items-center gap-2">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={tr("label (e.g. laptop touch id)")}
            aria-label={tr("new passkey label")}
            className="min-w-0 flex-1 bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-[11px] text-ink-primary outline-none"
          />
          <button
            type="button"
            disabled={busy || backendUnavailable}
            onClick={() => void register()}
            data-testid="passkey-register"
            className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
          >
            {busy ? "…" : tr("Register new passkey")}
          </button>
        </div>
      ) : (
        <p className="text-[10px] text-ink-dim" data-testid="passkeys-webauthn-missing">
          {tr("this browser does not support passkeys — registration unavailable.")}
        </p>
      )}
      {error && <p className="text-[10px] text-danger mt-1" data-testid="passkeys-error">{error}</p>}
      {note && <p className="text-[10px] text-ink-dim mt-1" data-testid="passkeys-note">{note}</p>}
    </div>
  );
};
