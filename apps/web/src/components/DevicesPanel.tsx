import React, { useCallback, useState } from "react";
import { Check, Pencil, RefreshCw } from "lucide-react";
import type {
  HubDevice,
  HubLink,
  KlankerInstance,
  ProcessStatus,
} from "../types/klanker";
import { api, caps, localRelayBaseUrl } from "../services/api";
import { swrKey, useSWR, writeSWR } from "../services/swrCache";
import { dialogs } from "../services/dialogs";
import { deviceBadge, deviceLeases, deviceWsPills, deviceRoleBadge, linkBadge } from "../wsShare";
import { friendlyHostName } from "../hostPicker";
import { isLoopbackOrigin } from "../pairLink";

export interface DevicesPanelProps {
  instance: KlankerInstance;
  status: ProcessStatus | null;
  instances: KlankerInstance[];
  /** Open the legacy/advanced instance sheet for a row. */
  onEditInstance: (inst: KlankerInstance) => void;
  /** Open the unified connect device modal. */
  onConnect: (mode?: "connect" | "add") => void;
  /** Compatibility hook for older callers; the unified modal owns minting now. */
  onPair?: () => void;
}

const badgeClass = (on: boolean) =>
  `shrink-0 px-1.5 py-0.5 rounded-full border text-[9px] uppercase tracking-wider ${
    on ? "border-accent text-ink-primary" : "border-strong text-ink-muted"
  }`;

const subtleBadge = "shrink-0 px-1.5 py-0.5 rounded-full border border-strong text-[9px] uppercase tracking-wider text-ink-muted";

/** Unified devices surface: this device, outbound relay links, inbound
 *  paired devices, and active leases in one operator list. The legacy
 *  per-remote ops sheet stays reachable under "advanced / ops remotes". */
export const DevicesPanel: React.FC<DevicesPanelProps> = ({
  instance,
  status,
  instances,
  onEditInstance,
  onConnect,
}) => {
  const [labelEdit, setLabelEdit] = useState<string | null>(null);
  const [labelBusy, setLabelBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const devicesKey = swrKey("local", "devices-panel");
  const devicesSwr = useSWR(
    devicesKey,
    async () => {
      let fetchError = "";
      const [l, d, s, h, st] = await Promise.all([
        api.fetchHubLinks().catch((e) => {
          fetchError = e instanceof Error ? e.message : String(e);
          return null;
        }),
        api.fetchHubDevices().catch(() => null),
        api.fetchHubLeases().catch(() => null),
        api.fetchHostInfo().catch(() => null),
        caps.spawn ? api.serveStatus().catch(() => null) : Promise.resolve(null),
      ]);
      return { links: l, devices: d, leases: s, hostInfo: h, serveHost: st?.host || "", fetchError };
    },
    { ttlMs: 15_000, persist: "session", refreshIntervalMs: 10_000 }
  );
  const links = devicesSwr.data?.links ?? null;
  const devices = devicesSwr.data?.devices ?? null;
  const leases = devicesSwr.data?.leases ?? null;
  const hostInfo = devicesSwr.data?.hostInfo ?? null;
  const serveHost = devicesSwr.data?.serveHost || "";

  const load = useCallback(async () => {
    setNote(null);
    await devicesSwr.refresh().catch((e) => {
      setNote(e instanceof Error ? e.message : String(e));
    });
  }, [devicesSwr.refresh]);

  const disconnect = async (link: HubLink) => {
    if (!(await dialogs.confirm(`Disconnect from device ${link.label || link.hub_id}?`, { danger: true }))) return;
    try {
      await api.disconnectHub(link.hub_id);
      await load();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const saveLabel = async () => {
    const next = (labelEdit ?? "").trim();
    if (!next || labelBusy) return;
    setLabelBusy(true);
    try {
      const info = await api.setHostLabel(next);
      const cur = devicesSwr.data;
      if (cur) writeSWR(devicesKey, { ...cur, hostInfo: info }, { persist: "session" });
      writeSWR(swrKey("local", "host-info"), info, { persist: "session" });
      void devicesSwr.refresh().catch(() => {});
      setLabelEdit(null);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setLabelBusy(false);
    }
  };

  const revoke = async (device: HubDevice) => {
    if (
      !(await dialogs.confirm(
        `Revoke ${device.label || device.id}? This removes its access and disconnects its channel.`,
        { danger: true }
      ))
    )
      return;
    try {
      await api.revokeHubDevice(device.id);
      await load();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const hostId = hostInfo?.host_id || "";
  const hostLabel = hostInfo?.host_label || "";
  const opsRemotes = instances.filter((i) => i.kind === "remote" && i.via === "relay");
  const running = status?.state === "running";
  // The serve address peers actually reach: desktop = managed loopback
  // port; web = the origin this page was served from — never a hardcoded
  // 127.0.0.1:8787 on a VPS deployment (klanker#159 U04).
  const serveUrl = caps.spawn ? localRelayBaseUrl() : window.location.origin;
  const isLoopbackHost = isLoopbackOrigin(serveUrl);
  const relayBadge = !isLoopbackHost || (devices?.length ?? 0) > 0;
  const primaryBtn = "inline-flex items-center justify-center gap-1.5 min-h-9 px-3 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md transition-colors";
  const actionBtn = "ml-auto shrink-0 px-2 py-0.5 border border-strong rounded-md text-[10px] text-ink-secondary hover:text-ink-primary";
  const hostMeta = [
    friendlyHostName(hostId),
    serveUrl,
    status?.port ? `:${status.port}` : "",
    serveHost,
  ].filter(Boolean).join(" · ");
  const empty = links !== null && devices !== null && links.length === 0 && devices.length === 0;
  // Guests (ws_member) are restricted-access invitees — visually separated
  // from the operator's own herd so the trust boundary is scannable.
  const isGuest = (d: HubDevice) => String(d.role || "").toLowerCase() === "ws_member";
  const ownDevices = (devices || []).filter((d) => !isGuest(d));
  const guestDevices = (devices || []).filter(isGuest);

  const deviceRow = (d: HubDevice) => {
    const pills = deviceWsPills(d, leases || []);
    const held = deviceLeases(d, leases || []);
    return (
      <div key={`device-${d.id}`} className="border border-subtle rounded-md p-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="text-ink-primary truncate">{d.label || d.id}</span>
          <span className={badgeClass(deviceBadge(d) === "online")}>{deviceBadge(d)}</span>
          <span className={subtleBadge}>{deviceRoleBadge(d.role)}</span>
          <button
            type="button"
            onClick={() => void revoke(d)}
            className={`${actionBtn} text-red-400`}
            aria-label={`revoke ${d.label || d.id}`}
          >
            Revoke
          </button>
        </div>
        <div className="text-ink-dim text-[10px] truncate">{d.id}{d.host_id ? ` · ${d.host_id}` : ""}</div>
        {pills.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {pills.map((ws) => (
              <span key={ws} className="px-1.5 py-0.5 rounded-full bg-hover border border-strong text-[9px] text-ink-secondary">
                {ws}
              </span>
            ))}
          </div>
        )}
        {held.map((l) => (
          <div key={`${l.ws}:${l.session}`} className="text-[10px] text-ink-muted truncate">
            lease {l.ws}:{l.session} · run {l.run_id || "—"} · {Math.max(0, Math.round(l.expires_in))}s
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col font-mono text-xs">
      <div className="shrink-0 px-4 py-2.5 border-b border-subtle flex items-center gap-2">
        <button
          type="button"
          onClick={() => onConnect()}
          title="Connect a phone, browser, laptop, or reachable host"
          className={primaryBtn}
        >
          + Connect device
        </button>
        <button
          type="button"
          onClick={() => void load()}
          className="ml-auto inline-flex h-9 w-9 shrink-0 items-center justify-center text-ink-muted hover:text-ink-primary transition-colors"
          aria-label="Refresh devices"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 pb-[max(1rem,var(--sab))] md:pb-4 space-y-4">
        {(note || devicesSwr.data?.fetchError || devicesSwr.error) && <div className="text-[11px] text-red-500 break-words">{note || devicesSwr.data?.fetchError || devicesSwr.error}</div>}

        <section className="space-y-2" data-testid="devices-herd">
          <div className="text-[10px] uppercase tracking-wider text-ink-muted">your herd — own devices &amp; hub</div>

          <div className="border border-subtle rounded-md p-2.5 space-y-1.5">
            <div className="flex items-center gap-2 min-w-0">
              {labelEdit !== null ? (
                <span className="flex min-w-0 flex-1 items-center gap-1">
                  <input
                    autoFocus
                    value={labelEdit}
                    onChange={(e) => setLabelEdit(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void saveLabel();
                      if (e.key === "Escape") setLabelEdit(null);
                    }}
                    aria-label="Host name"
                    className="min-w-0 flex-1 bg-elevated border border-strong focus:border-accent rounded-md px-1.5 py-0.5 text-ink-primary outline-none"
                  />
                  <button
                    type="button"
                    disabled={labelBusy}
                    onClick={() => void saveLabel()}
                    aria-label="Save host name"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center text-ink-secondary hover:text-ink-primary"
                  >
                    <Check className="w-3 h-3" />
                  </button>
                </span>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-ink-primary">{hostLabel || friendlyHostName(hostId) || instance.name}</span>
                  <button
                    type="button"
                    onClick={() => setLabelEdit(hostLabel)}
                    aria-label="Rename this host"
                    title="Rename this host"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center text-ink-dim hover:text-ink-primary"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                </>
              )}
              <span className={badgeClass(running)}>{running ? "online" : status?.state || "unknown"}</span>
              <span className={subtleBadge}>this device</span>
              {relayBadge && <span className={subtleBadge}>hub</span>}
            </div>
            <div className="text-ink-dim text-[10px] truncate">{hostMeta}</div>
          </div>

          {links === null && devices === null && <div className="text-ink-dim text-[11px]">…</div>}

          {links?.map((link) => (
            <div key={`link-${link.hub_id}`} className="border border-subtle rounded-md p-2.5 space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-ink-primary truncate">{link.label || link.hub_id}</span>
                <span className={badgeClass(linkBadge(link) === "connected")}>{linkBadge(link)}</span>
                <span className={subtleBadge}>hub</span>
                <button
                  type="button"
                  onClick={() => void disconnect(link)}
                  className={actionBtn}
                  aria-label={`disconnect ${link.label || link.hub_id}`}
                >
                  Disconnect
                </button>
              </div>
              <div className="text-ink-dim text-[10px] truncate">
                {link.hub_url} · as {link.device_id || "—"}
              </div>
            </div>
          ))}

          {ownDevices.map((d) => deviceRow(d))}

          {empty && (
            <div className="border border-subtle rounded-md p-3 space-y-1 text-[11px] text-ink-dim">
              <p>No other devices connected yet — click '+ Connect device' above to add a phone, laptop, or VPS.</p>
              {isLoopbackHost && (
                <p className="text-[10px]">Syncing across networks requires at least one reachable device (e.g. a VPS or Tailscale peer) as a hub.</p>
              )}
            </div>
          )}
        </section>

        {guestDevices.length > 0 && (
          <section className="space-y-2" data-testid="devices-guests">
            <div className="text-[10px] uppercase tracking-wider text-ink-muted">workspace guests — restricted access</div>
            <p className="text-[10px] text-ink-dim">
              Guests can only see &amp; sync their invited workspace — never other workspaces, devices, or secrets.
            </p>
            {guestDevices.map((d) => deviceRow(d))}
          </section>
        )}

        <section className="space-y-2 border-t border-subtle pt-3">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="text-[10px] text-ink-dim hover:text-ink-secondary uppercase tracking-wider"
          >
            {advancedOpen ? "− hide advanced / ops remotes" : "+ advanced / ops remotes"}
          </button>
          {advancedOpen && (
            <div className="space-y-1">
              <p className="text-[10px] text-ink-dim">
                legacy direct remote mounts (via relay proxy) — kept for relays without hub channel support.
              </p>
              <button
                type="button"
                onClick={() => onEditInstance(instance)}
                className="w-full text-left min-h-9 px-2 py-1.5 rounded-md border border-strong text-ink-secondary hover:bg-elevated hover:text-ink-primary"
              >
                {instance.name} <span className="text-ink-dim">local instance settings</span>
              </button>
              {opsRemotes.map((i) => (
                <button
                  key={i.id}
                  type="button"
                  onClick={() => onEditInstance(i)}
                  className="w-full text-left min-h-9 px-2 py-1.5 rounded-md border border-strong text-ink-secondary hover:bg-elevated hover:text-ink-primary"
                >
                  {i.name}
                  <span className="text-ink-dim"> {(i.endpoint?.base_url || "").replace(/^https?:\/\//, "")}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
