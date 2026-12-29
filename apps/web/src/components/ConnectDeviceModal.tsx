import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { DiscoveredPeer, KlankerInstance, PairCreateResult } from "../types/klanker";
import { api, caps, localRelayBaseUrl } from "../services/api";
import { encodeQrMatrix, qrSvgPath } from "../qr";
import { guessScheme, pairLinkView, parseBareCode, parsePairInput } from "../pairLink";
import { copyText } from "../lib/clipboard";
import { Dialog } from "./ui/Dialog";
import { t, useI18n } from "../i18n";

export interface ConnectDeviceModalProps {
  instance: KlankerInstance;
  isOpen?: boolean;
  onClose: () => void;
  onConnected?: () => void;
  onEnableLan?: () => Promise<void>;
}

function cleanHubInput(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).host;
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/\/.*$/, "");
}

function hubOrigin(raw: string): string {
  const host = cleanHubInput(raw);
  if (!host) return "";
  if (/^https?:\/\//i.test(raw.trim())) {
    try {
      return new URL(raw.trim()).origin;
    } catch {
      return "";
    }
  }
  return `${guessScheme(host)}://${host}`;
}

function readRecentHubs(): string[] {
  try {
    const rows = JSON.parse(localStorage.getItem("klanker.recentHubs") || "[]");
    return Array.isArray(rows) ? rows.map(String).filter(Boolean).slice(0, 5) : [];
  } catch {
    return [];
  }
}

function writeRecentHub(host: string): void {
  try {
    const clean = cleanHubInput(host);
    if (!clean) return;
    const next = [clean, ...readRecentHubs().filter((h) => h !== clean)].slice(0, 5);
    localStorage.setItem("klanker.recentHubs", JSON.stringify(next));
  } catch {}
}

function effectiveOrigin(instance: KlankerInstance): string {
  const explicit = instance.endpoint?.base_url || instance.base_url || "";
  if (explicit) return explicit;
  if (caps.spawn) return localRelayBaseUrl();
  return typeof window !== "undefined" ? window.location.origin : "";
}

function resolvePairUrl(pair: PairCreateResult | null, baseUrl: string): string {
  if (!pair?.pair_url) return "";
  if (pair.pair_url.startsWith("/")) {
    const fallback = typeof window !== "undefined" ? window.location.origin : "";
    const origin = (baseUrl || fallback).replace(/\/+$/, "");
    return `${origin}${pair.pair_url}`;
  }
  return pair.pair_url;
}

function hasLoopbackWarning(pair: PairCreateResult | null, baseUrl: string): boolean {
  const { linkUrl, loopback } = pairLinkView(resolvePairUrl(pair, baseUrl));
  return Boolean(
    linkUrl && (pair?.loopback_warning === true || (pair?.loopback_warning === undefined && loopback))
  );
}

const CopyTextButton: React.FC<{ text: string; label: string }> = ({ text, label }) => {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const id = window.setTimeout(() => setState("idle"), 1500);
    return () => window.clearTimeout(id);
  }, [state]);
  const title = state === "copied" ? t("Copied") : state === "failed" ? t("Copy failed") : label;
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      data-copy-state={state}
      onClick={() => {
        void copyText(text).then((ok) => setState(ok ? "copied" : "failed"));
      }}
      className={`shrink-0 rounded-md border px-2 py-1 text-[11px] ${
        state === "failed"
          ? "border-danger text-danger"
          : "border-strong text-ink-secondary hover:text-ink-primary"
      }`}
    >
      {state === "copied" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
};

const ThisDeviceSection: React.FC<{
  instance: KlankerInstance;
  onLoopbackChange: (active: boolean) => void;
  onEnableLan?: () => Promise<void>;
}> = ({ instance, onLoopbackChange, onEnableLan }) => {
  const baseUrl = effectiveOrigin(instance);
  const [pair, setPair] = useState<PairCreateResult | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lanBusy, setLanBusy] = useState(false);
  const [lanError, setLanError] = useState<string | null>(null);
  const [lanNoNetwork, setLanNoNetwork] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const mintOnce = useCallback(async (): Promise<PairCreateResult> => {
    const res = await api.createPairCode(instance, "any", 60);
    setPair(res);
    setSecondsLeft(Math.max(1, Number(res.expires_in || 60)));
    return res;
  }, [instance]);

  const mint = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await mintOnce();
    } catch (e) {
      setPair(null);
      setSecondsLeft(0);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [mintOnce]);

  useEffect(() => {
    void mint();
  }, [mint]);

  useEffect(() => {
    if (!pair || secondsLeft <= 0) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [pair, secondsLeft]);

  useEffect(() => {
    if (pair && secondsLeft === 0 && !busy) void mint();
  }, [pair, secondsLeft, busy, mint]);

  const resolvedUrl = useMemo(() => resolvePairUrl(pair, baseUrl), [pair, baseUrl]);
  const { linkUrl } = pairLinkView(resolvedUrl);
  const showLoopbackWarning = hasLoopbackWarning(pair, baseUrl);

  const enableLan = useCallback(async () => {
    if (!onEnableLan || lanBusy) return;
    setLanBusy(true);
    setLanError(null);
    setLanNoNetwork(false);
    try {
      await onEnableLan();
      const deadline = Date.now() + 20_000;
      let lastError: unknown = null;
      while (mountedRef.current) {
        try {
          const res = await mintOnce();
          if (!mountedRef.current) return;
          if (!hasLoopbackWarning(res, baseUrl)) return;
          setLanNoNetwork(true);
          return;
        } catch (e) {
          lastError = e;
          if (!mountedRef.current || Date.now() >= deadline) break;
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
        }
      }
      if (!mountedRef.current) return;
      if (lastError) setLanError(lastError instanceof Error ? lastError.message : String(lastError));
      else setLanNoNetwork(true);
    } catch (e) {
      if (mountedRef.current) setLanError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setLanBusy(false);
    }
  }, [baseUrl, lanBusy, mintOnce, onEnableLan]);

  useEffect(() => {
    onLoopbackChange(showLoopbackWarning);
  }, [onLoopbackChange, showLoopbackWarning]);

  const totalTtl = Math.max(1, pair?.expires_in || 60);
  const pct = Math.max(0, Math.min(100, Math.round((secondsLeft / totalTtl) * 100)));
  const qrData = useMemo(() => {
    if (!linkUrl || secondsLeft <= 0 || showLoopbackWarning) return null;
    try {
      const mat = encodeQrMatrix(linkUrl);
      const quiet = 4;
      return { total: mat.length + quiet * 2, d: qrSvgPath(mat, quiet) };
    } catch {
      return null;
    }
  }, [linkUrl, secondsLeft, showLoopbackWarning]);

  return (
    <section className="flex flex-col gap-3" data-testid="connect-show-code">
      {!showLoopbackWarning && (
        <h2 className="text-[11px] uppercase tracking-wider text-ink-muted">{t("Scan with a phone or enter on a computer")}</h2>
      )}
      {error && <div className="text-[11px] text-danger">{error}</div>}
      {showLoopbackWarning ? (
        onEnableLan ? (
          <div className="flex flex-col gap-2" data-testid="loopback-warning">
            <h2 className="text-[11px] uppercase tracking-wider text-ink-muted">{t("Let another device connect here")}</h2>
            <p className="text-[11px] leading-relaxed text-ink-secondary">
              {t("Klanker restarts briefly and is then reachable in your network. Only devices with a code get in.")}
            </p>
            {/^win/i.test(navigator.platform || "") && (
              <p className="text-[11px] leading-relaxed text-ink-secondary" data-testid="connect-firewall-hint">
                {t("If Windows asks about the firewall, allow private networks.")}
              </p>
            )}
            {lanNoNetwork && (
              <p className="text-[11px] leading-relaxed text-danger">
                {t("No network connection found. Connect both devices to the same network or Tailscale.")}
              </p>
            )}
            {lanError && <p className="text-[11px] text-danger">{lanError}</p>}
            <button
              type="button"
              data-testid="connect-enable-lan"
              disabled={lanBusy}
              onClick={() => void enableLan()}
              className="min-h-9 w-full rounded-md bg-accent px-4 py-1.5 font-semibold text-accent-ink transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {lanBusy ? t("Restarting…") : t("Show a code")}
            </button>
          </div>
        ) : (
          <p className="text-[11px] leading-relaxed text-ink-secondary" data-testid="loopback-warning">
            {t("This device is not reachable from outside. Connect it to another device below.")}
          </p>
        )
      ) : pair && secondsLeft > 0 ? (
        <>
          {qrData && (
            <div className="self-center rounded-md bg-accent p-2" data-testid="pair-qr">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox={`0 0 ${qrData.total} ${qrData.total}`}
                className="h-44 w-44"
                shapeRendering="crispEdges"
                role="img"
                aria-label={t("Scan with a phone or enter on a computer")}
              >
                <rect width={qrData.total} height={qrData.total} fill="#ffffff" />
                <path d={qrData.d} fill="#000000" />
              </svg>
            </div>
          )}
          <div className="flex items-center justify-between gap-2 rounded-md border border-strong bg-elevated px-3 py-3">
            <span className="font-mono text-2xl font-semibold tracking-[0.22em] text-ink-primary" data-testid="pair-code">
              {pair.code}
            </span>
            <CopyTextButton text={pair.code} label={t("copy code")} />
          </div>
          {linkUrl && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-strong bg-elevated px-3 py-2">
              <span className="truncate text-[11px] text-ink-muted">{linkUrl}</span>
              <CopyTextButton text={linkUrl} label={t("copy link")} />
            </div>
          )}
          <div
            className="h-1 w-full overflow-hidden rounded-md bg-hover"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={totalTtl}
            aria-valuenow={secondsLeft}
            aria-label={t("expires in {seconds}s", { seconds: secondsLeft })}
          >
            <div className="h-full bg-accent transition-all duration-1000" style={{ width: `${pct}%` }} />
          </div>
        </>
      ) : null}
    </section>
  );
};

const OtherDeviceSection: React.FC<{ instance: KlankerInstance; onClose: () => void; onConnected?: () => void }> = ({ instance, onClose, onConnected }) => {
  const [codeOrLink, setCodeOrLink] = useState("");
  const [address, setAddress] = useState("");
  const [addressRevealed, setAddressRevealed] = useState(false);
  const [hostLabel, setHostLabel] = useState("");
  const [recentHubs, setRecentHubs] = useState<string[]>([]);
  const [peers, setPeers] = useState<DiscoveredPeer[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRecentHubs(readRecentHubs());
    let stop = false;
    void api.fetchHostInfo().then((info) => {
      if (!stop) setHostLabel(info.host_label || "");
    }).catch(() => {});
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    let stop = false;
    let timer = 0;
    const scan = async () => {
      try {
        const found = await api.discoverPeers();
        if (!stop) setPeers(found);
      } catch {
        // keep previous offers
      } finally {
        if (!stop) timer = window.setTimeout(() => void scan(), 5000);
      }
    };
    void scan();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, []);

  const parsed = parsePairInput(codeOrLink);
  const bareCode = Boolean(parseBareCode(codeOrLink) && !parsed);
  const addressVisible = bareCode || addressRevealed;
  const suggestions = useMemo(() => {
    const out: { host: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const peer of peers) {
      const host = cleanHubInput(peer.endpoint);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      out.push({ host, label: peer.hostname || host });
    }
    for (const recent of recentHubs) {
      const host = cleanHubInput(recent);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      out.push({ host, label: host });
    }
    return out;
  }, [peers, recentHubs]);

  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    let origin = "";
    let credential = "";
    const target = parsePairInput(codeOrLink);
    if (target) {
      origin = target.origin;
      credential = target.credential;
    } else {
      credential = parseBareCode(codeOrLink) || "";
      origin = hubOrigin(address);
    }
    if (!origin || !credential) {
      setError(t("Enter a code or link from the other device."));
      return;
    }
    setBusy(true);
    try {
      const localOrigin = effectiveOrigin(instance);
      const localCheck = localOrigin ? pairLinkView(`${localOrigin.replace(/\/+$/, "")}/#pair=test`) : { loopback: true };
      const res = await api.connectHub({
        url: origin,
        code: credential,
        label: hostLabel.trim(),
        ...(localOrigin && !localCheck.loopback ? { local_advertised_url: localOrigin.replace(/\/+$/, "") } : {}),
      });
      if (!res.ok) throw new Error(res.error || t("device connect failed"));
      writeRecentHub(origin);
      onConnected?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-3" data-testid="connect-enter-code">
      <h2 className="text-[11px] uppercase tracking-wider text-ink-muted">{t("Code or link from the other device")}</h2>
      <form onSubmit={(e) => void connect(e)} className="flex flex-col gap-2">
        <input
          type="text"
          autoFocus
          aria-label={t("Code or link from the other device")}
          placeholder="ABCD-1234"
          value={codeOrLink}
          onChange={(e) => setCodeOrLink(e.target.value)}
          className="w-full rounded-md border border-strong bg-elevated px-2.5 py-2 font-mono text-base tracking-widest text-ink-primary outline-none focus:border-accent"
        />
        <p className="text-[11px] text-ink-muted">{t("Workspace invites work here too.")}</p>
        {addressVisible && (
          <input
            type="text"
            aria-label={t("Address of the other device")}
            placeholder="klanker.example.com"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            className="w-full rounded-md border border-strong bg-elevated px-2.5 py-1.5 text-ink-primary outline-none focus:border-accent"
          />
        )}
        {suggestions.length > 0 && (
          <div className="flex flex-wrap gap-1" data-testid="connect-suggestions">
            {suggestions.map((suggestion) => (
              <button
                key={suggestion.host}
                type="button"
                onClick={() => {
                  setAddress(suggestion.host);
                  setAddressRevealed(true);
                  setError(null);
                }}
                className="rounded-full border border-subtle px-2 py-1 text-[10px] text-ink-muted hover:border-strong hover:text-ink-primary"
              >
                {suggestion.label}
              </button>
            ))}
          </div>
        )}
        {error && <p className="text-[11px] text-danger">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className="min-h-9 w-full rounded-md bg-accent px-4 py-1.5 font-semibold text-accent-ink transition-colors hover:bg-accent-hover disabled:opacity-50"
        >
          {busy ? t("Connecting…") : t("Connect")}
        </button>
      </form>
    </section>
  );
};

/** Unified layer-1 device connection surface: mint this device's invite and
 *  redeem another device's invite in one scrollable dialog. */
export const ConnectDeviceModal: React.FC<ConnectDeviceModalProps> = ({
  instance,
  isOpen = true,
  onClose,
  onConnected,
  onEnableLan,
}) => {
  useI18n();
  const [loopbackWarning, setLoopbackWarning] = useState(false);
  const handleLoopbackChange = useCallback((active: boolean) => setLoopbackWarning(active), []);
  if (!isOpen) return null;

  const showCode = (
    <ThisDeviceSection key="this-device" instance={instance} onLoopbackChange={handleLoopbackChange} onEnableLan={onEnableLan} />
  );
  const enterCode = <OtherDeviceSection key="other-device" instance={instance} onClose={onClose} onConnected={onConnected} />;
  const enterFirst = loopbackWarning && !onEnableLan;

  return (
    <Dialog open mobileFullScreen onClose={onClose} title={t("Connect device")}>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-y-contain p-4">
        {enterFirst ? enterCode : showCode}
        {enterFirst ? showCode : enterCode}
      </div>
    </Dialog>
  );
};
