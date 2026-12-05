import React, { useEffect, useMemo, useRef, useState } from "react";
import { Radar, RefreshCw } from "lucide-react";
import type { DiscoveredPeer, KlankerInstance, PairCreateResult } from "../types/klanker";
import { api, caps, localRelayBaseUrl } from "../services/api";
import { encodeQrMatrix, qrSvgPath } from "../qr";
import { guessScheme, isLoopbackOrigin, normCode, pairLinkView, parseBareCode, parsePairInput } from "../pairLink";
import { Dialog } from "./ui/Dialog";

export type ConnectDeviceMode = "connect" | "add";
type PairMode = "web" | "remote";

export interface ConnectDeviceModalProps {
  instance: KlankerInstance;
  isOpen?: boolean;
  initialMode?: ConnectDeviceMode;
  onClose: () => void;
  onConnected?: () => void;
}

interface PairMintedBlockProps {
  pair: PairCreateResult;
  linkUrl: string;
  linkLoopback: boolean;
  secondsLeft: number;
  totalTtl: number;
  mode: PairMode;
  onSwitchToConnect?: () => void;
}

function cleanHubInput(raw: string): string {
  const t = (raw || "").trim();
  if (!t) return "";
  if (/^https?:\/\//i.test(t)) {
    try {
      return new URL(t).host;
    } catch {
      return t;
    }
  }
  return t.replace(/\/.*$/, "");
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

function hostPart(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** Minted single-use link surface. Phone/browser is QR-first; desktop/host
 *  is code-first because scanning a host invite with a phone camera is the
 *  wrong mental model. Loopback links are dev-only behind an explicit toggle. */
export const PairMintedBlock: React.FC<PairMintedBlockProps> = ({
  pair,
  linkUrl,
  linkLoopback,
  secondsLeft,
  totalTtl,
  mode,
  onSwitchToConnect,
}) => {
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showLocal, setShowLocal] = useState(false);
  const pct = Math.max(0, Math.min(100, Math.round((secondsLeft / Math.max(1, totalTtl)) * 100)));
  const showLoopbackWarning = Boolean(
    linkUrl && (pair.loopback_warning === true || (pair.loopback_warning === undefined && linkLoopback))
  );
  const guarded = showLoopbackWarning && !showLocal;
  const qrData = useMemo(() => {
    if (secondsLeft <= 0 || mode !== "web" || guarded) return null;
    const payload = linkUrl || pair.code;
    if (!payload) return null;
    try {
      const mat = encodeQrMatrix(payload);
      const quiet = 4;
      return { total: mat.length + quiet * 2, d: qrSvgPath(mat, quiet) };
    } catch {
      return null;
    }
  }, [pair, secondsLeft, linkUrl, mode, guarded]);

  const copy = (text: string, done: (v: boolean) => void) => {
    void navigator.clipboard?.writeText(text).then(() => done(true)).catch(() => {});
  };

  return (
    <>
      {guarded ? (
        <div className="border border-strong rounded-md bg-elevated px-3 py-3 space-y-2" data-testid="loopback-warning">
          <div className="text-ink-primary font-semibold">Local-only link</div>
          <p className="text-[11px] leading-relaxed text-ink-secondary">
            This machine only listens locally (127.0.0.1). Switch to 'Connect to a device' to pair with a reachable machine
            (such as your VPS), or enable LAN/Tailscale in Settings.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {onSwitchToConnect && (
              <button
                type="button"
                onClick={onSwitchToConnect}
                className="px-2 py-1 border border-strong rounded-md text-[10px] text-ink-secondary hover:text-ink-primary"
              >
                Switch to Connect to a device
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowLocal(true)}
              className="text-[10px] text-ink-dim hover:text-ink-primary underline underline-offset-2"
            >
              Show local link anyway
            </button>
          </div>
        </div>
      ) : null}

      {qrData && (
        <div className="self-center p-2 bg-accent rounded-md" data-testid="pair-qr">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox={`0 0 ${qrData.total} ${qrData.total}`}
            className="w-44 h-44"
            shapeRendering="crispEdges"
            role="img"
            aria-label="Single-use pairing QR code"
          >
            <rect width={qrData.total} height={qrData.total} fill="#ffffff" />
            <path d={qrData.d} fill="#000000" />
          </svg>
        </div>
      )}
      {mode === "web" && !guarded ? (
        <p className="text-center text-[11px] text-ink-muted">Scan with your phone camera to open Klanker signed in.</p>
      ) : null}

      {!guarded && (mode === "remote" ? (
        <div className="border border-strong rounded-md bg-elevated px-3 py-3 space-y-2" data-testid="desktop-code-card">
          <div className="flex items-center justify-between gap-2 text-[10px] uppercase tracking-wider text-ink-muted">
            <span>Host</span>
            <span className="normal-case tracking-normal text-ink-secondary">{hostPart(linkUrl) || "this device"}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xl font-semibold tracking-[0.22em] text-ink-primary">{pair.code}</span>
            <button
              type="button"
              onClick={() => copy(pair.code, setCopied)}
              className="px-2 py-1 border border-strong rounded-md text-[11px] text-ink-secondary hover:text-ink-primary"
            >
              {copied ? "copied" : "copy"}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 bg-elevated border border-strong rounded-md px-3 py-2">
          <span className="text-ink-primary tracking-widest text-sm">{pair.code}</span>
          <button
            type="button"
            onClick={() => copy(pair.code, setCopied)}
            className="px-2 py-1 border border-strong rounded-md text-[11px] text-ink-secondary hover:text-ink-primary"
          >
            {copied ? "copied" : "copy"}
          </button>
        </div>
      ))}

      {linkUrl && !guarded && (
        <div className="flex items-center justify-between gap-2 bg-elevated border border-strong rounded-md px-3 py-2">
          <span className="text-ink-muted truncate text-[11px]">{linkUrl}</span>
          <button
            type="button"
            onClick={() => copy(linkUrl, setCopiedLink)}
            className="px-2 py-1 border border-strong rounded-md text-[11px] text-ink-secondary hover:text-ink-primary shrink-0"
          >
            {copiedLink ? "copied" : "copy link"}
          </button>
        </div>
      )}
      {linkUrl && pair.loopback_substituted === true && (
        <p className="text-[10px] text-ink-muted" data-testid="loopback-substituted-note">
          Reachable network address selected automatically
        </p>
      )}
      {linkUrl && mode === "remote" && !guarded && (
        <p className="text-[10px] text-ink-dim select-text">cli: klanker workspace join "{linkUrl}"</p>
      )}

      <div className="flex flex-col gap-1">
        <div className="flex justify-between text-[11px] text-ink-muted">
          <span>single-use pairing expires</span>
          <span>{secondsLeft}s</span>
        </div>
        <div className="w-full h-1 bg-hover rounded-md overflow-hidden">
          <div className="h-full bg-accent transition-all duration-1000" style={{ width: `${pct}%` }} />
        </div>
      </div>
    </>
  );
};

const ConnectToDeviceForm: React.FC<{ onClose: () => void; onConnected?: () => void }> = ({ onClose, onConnected }) => {
  const [hubAddress, setHubAddress] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [hostLabel, setHostLabel] = useState("");
  const [renameOpen, setRenameOpen] = useState(false);
  const [nameOverride, setNameOverride] = useState("");
  const [recentHubs, setRecentHubs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offers, setOffers] = useState<DiscoveredPeer[] | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setRecentHubs(readRecentHubs());
    let stop = false;
    void api.fetchHostInfo().then((info) => {
      if (!stop && info.host_label) setHostLabel((cur) => cur || info.host_label);
    }).catch(() => {});
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    let stop = false;
    let timer = 0;
    const scan = async () => {
      try {
        const peers = await api.discoverPeers();
        if (!stop) setOffers(peers);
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

  const smartPaste = (raw: string, field: "host" | "code") => {
    const target = parsePairInput(raw);
    if (target) {
      setHubAddress(cleanHubInput(target.origin));
      setPairCode(normCode(target.credential));
      return;
    }
    if (field === "host") setHubAddress(raw);
    else setPairCode(raw.toUpperCase());
  };

  const pick = (peer: DiscoveredPeer) => {
    setHubAddress(cleanHubInput(peer.endpoint));
    setError(null);
    window.setTimeout(() => codeRef.current?.focus(), 0);
  };

  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    let origin = hubOrigin(hubAddress);
    let credential = parseBareCode(pairCode) || "";
    const combined = parsePairInput(pairCode) || parsePairInput(hubAddress);
    if (combined) {
      origin = combined.origin;
      credential = combined.credential;
    }
    if (!origin || !credential) {
      setError("enter device address and pair code — or paste a full invite link into either field");
      return;
    }
    setBusy(true);
    try {
      const label = (nameOverride.trim() || hostLabel).trim();
      const res = await api.connectHub({
        url: origin,
        code: credential,
        label,
        hub_label: cleanHubInput(origin),
      });
      if (!res.ok) throw new Error(res.error || "device connect failed");
      writeRecentHub(origin);
      onConnected?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const connectingAs = (nameOverride.trim() || hostLabel || "this device").trim();

  return (
    <>
      <p className="text-[11px] leading-relaxed text-ink-muted">
        Connect to a reachable device (such as your VPS or a Tailscale peer) to sync workspaces across machines.
        Joining a shared workspace instead? Paste the invite link you received into either field — it redeems
        through the same form.
      </p>
      <form onSubmit={(e) => void connect(e)} className="space-y-2">
        <label className="text-[11px] text-ink-muted uppercase tracking-wider block" htmlFor="join-hub-address">Device address</label>
        <input
          id="join-hub-address"
          type="text"
          autoFocus
          aria-label="Device address"
          placeholder="klanker.example.com"
          value={hubAddress}
          onChange={(e) => smartPaste(e.target.value, "host")}
          className="w-full bg-elevated border border-strong focus:border-accent rounded-md px-2.5 py-1.5 text-ink-primary outline-none"
        />
        {recentHubs.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {recentHubs.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => { setHubAddress(h); codeRef.current?.focus(); }}
                className="px-2 py-1 border border-subtle rounded-full text-[10px] text-ink-muted hover:border-strong hover:text-ink-primary"
              >
                {h}
              </button>
            ))}
          </div>
        )}
        <label className="text-[11px] text-ink-muted uppercase tracking-wider block" htmlFor="join-hub-code">Pair code</label>
        <input
          id="join-hub-code"
          ref={codeRef}
          type="text"
          aria-label="Pair code"
          placeholder="ABCD-1234"
          value={pairCode}
          onChange={(e) => smartPaste(e.target.value, "code")}
          className="w-full bg-elevated border border-strong focus:border-accent rounded-md px-2.5 py-2 text-ink-primary outline-none uppercase tracking-widest font-mono text-base"
        />
        <div className="flex items-center justify-between gap-2 text-[10px] text-ink-dim">
          <span>Connecting as {connectingAs}</span>
          <button type="button" onClick={() => setRenameOpen((v) => !v)} className="hover:text-ink-secondary underline underline-offset-2">
            rename
          </button>
        </div>
        {renameOpen && (
          <input
            type="text"
            aria-label="Device name override"
            placeholder={hostLabel || "device name"}
            value={nameOverride}
            onChange={(e) => setNameOverride(e.target.value)}
            className="w-full bg-elevated border border-strong focus:border-accent rounded-md px-2.5 py-1.5 text-ink-primary outline-none"
          />
        )}
        {error && <p className="text-[11px] text-red-500">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className="w-full min-h-9 px-4 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md transition-colors disabled:opacity-50"
        >
          {busy ? "connecting…" : "Connect"}
        </button>
      </form>

      <div className="border border-strong rounded-md p-2">
        <div className="px-1 pb-1 text-[10px] uppercase tracking-wider text-ink-dim">Nearby Tailscale devices</div>
        {offers && offers.length > 0 ? (
          <div className="space-y-1">
            {offers.map((peer) => (
              <button
                key={peer.endpoint}
                type="button"
                onClick={() => pick(peer)}
                className="w-full text-left min-h-9 px-2 py-1.5 rounded-md transition-colors text-ink-secondary hover:bg-elevated hover:text-ink-primary"
              >
                {peer.hostname}
                <span className="text-ink-dim"> {peer.endpoint.replace(/^https?:\/\//, "")}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-center justify-center min-h-9 py-1" aria-label="Scanning for peers">
            <Radar className="w-4 h-4 text-ink-dim animate-pulse" />
          </div>
        )}
      </div>
    </>
  );
};

function effectiveOrigin(instance: KlankerInstance): string {
  const explicit = instance.endpoint?.base_url || instance.base_url || "";
  if (explicit) return explicit;
  if (caps.spawn) return localRelayBaseUrl();
  return typeof window !== "undefined" ? window.location.origin : "";
}

const AddDevicePanel: React.FC<{ instance: KlankerInstance; onSwitchToConnect: () => void }> = ({ instance, onSwitchToConnect }) => {
  const baseUrl = effectiveOrigin(instance);
  const [mode, setMode] = useState<PairMode>(() => (isLoopbackOrigin(baseUrl) ? "remote" : "web"));
  const [pair, setPair] = useState<PairCreateResult | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mint = async (targetMode: PairMode) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.createPairCode(instance, targetMode, 60);
      setPair(res);
      setSecondsLeft(Math.max(1, Number(res.expires_in || 60)));
    } catch (e) {
      setPair(null);
      setSecondsLeft(0);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void mint(mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, instance.id]);

  useEffect(() => {
    if (!pair || secondsLeft <= 0) return;
    const t = window.setInterval(() => {
      setSecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(t);
  }, [pair, secondsLeft]);

  useEffect(() => {
    if (pair && secondsLeft === 0 && !busy) void mint(mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair, secondsLeft, busy, mode]);

  const resolvedUrl = useMemo(() => {
    if (!pair?.pair_url) return "";
    if (pair.pair_url.startsWith("/")) {
      const origin = (baseUrl || window.location.origin).replace(/\/+$/, "");
      return `${origin}${pair.pair_url}`;
    }
    return pair.pair_url;
  }, [pair, baseUrl]);

  const { linkUrl, loopback: linkLoopback } = pairLinkView(resolvedUrl);
  const totalTtl = Math.max(1, pair?.expires_in || 60);
  const modeBtn = (m: PairMode, label: string) => (
    <button
      type="button"
      onClick={() => setMode(m)}
      className={`py-1.5 rounded-md transition-colors ${mode === m ? "bg-hover text-ink-primary" : "text-ink-muted hover:text-ink-primary"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-1 p-1 bg-elevated border border-strong rounded-md">
        {modeBtn("web", "Phone / Browser")}
        {modeBtn("remote", "Desktop / Host")}
      </div>
      {error && <div className="text-red-500">{error}</div>}
      {pair && secondsLeft > 0 ? (
        <PairMintedBlock
          pair={pair}
          linkUrl={linkUrl}
          linkLoopback={linkLoopback}
          secondsLeft={secondsLeft}
          totalTtl={totalTtl}
          mode={mode}
          onSwitchToConnect={onSwitchToConnect}
        />
      ) : (
        <div className="py-6 text-center text-ink-muted">
          {busy ? "creating single-use code…" : pair ? "renewing…" : "pairing code expired"}
        </div>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void mint(mode)}
        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 border border-strong rounded-md bg-elevated hover:bg-hover text-ink-primary disabled:opacity-50"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        new single-use code
      </button>
    </div>
  );
};

/** Unified layer-1 device connection surface: connect this machine outward
 *  to a reachable device, or mint a single-use invite for another device. */
export const ConnectDeviceModal: React.FC<ConnectDeviceModalProps> = ({
  instance,
  isOpen = true,
  initialMode,
  onClose,
  onConnected,
}) => {
  const baseUrl = effectiveOrigin(instance);
  const [mode, setMode] = useState<ConnectDeviceMode>(() => initialMode ?? (isLoopbackOrigin(baseUrl) ? "connect" : "add"));
  if (!isOpen) return null;

  const tabBtn = (m: ConnectDeviceMode, label: string) => (
    <button
      type="button"
      aria-pressed={mode === m}
      onClick={() => setMode(m)}
      className={`py-1.5 rounded-md transition-colors ${mode === m ? "bg-hover text-ink-primary" : "text-ink-muted hover:text-ink-primary"}`}
    >
      {label}
    </button>
  );

  return (
    <Dialog open onClose={onClose} title="CONNECT DEVICE">
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-4">
        <div className="grid grid-cols-2 gap-1 p-1 bg-elevated border border-strong rounded-md" role="group" aria-label="Device connection mode">
          {tabBtn("connect", "Connect to a device")}
          {tabBtn("add", "Add another device")}
        </div>
        {mode === "connect" ? (
          <ConnectToDeviceForm onClose={onClose} onConnected={onConnected} />
        ) : (
          <AddDevicePanel instance={instance} onSwitchToConnect={() => setMode("connect")} />
        )}
      </div>
    </Dialog>
  );
};
