import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Copy, Laptop, Link2, Plus, RefreshCw, ShieldOff, Smartphone } from "lucide-react";
import type { HostInfo, HubDevice, HubLease, HubLink, HubLinksState, KlankerInstance, UserPlaneProfile, WorkspaceRow } from "../types/klanker";
import {
  api,
  caps,
  localRelayBaseUrl,
  MANAGEMENT_REQUEST_TIMEOUT_MS,
  type DevicePairResult,
  type OwnerDeviceRow,
} from "../services/api";
import { CopyButton } from "./CopyButton";
import { Switch } from "./ui/Switch";
import { encodeQrMatrix, qrSvgPath } from "../qr";
import { isLoopbackOrigin } from "../pairLink";
import { deviceBadge, deviceLeases, deviceRoleBadge, deviceWsPills, linkBadge } from "../wsShare";
import { surfaceBtnClass, surfaceBtnPrimaryClass, SurfaceEmpty, SurfaceSection } from "./SurfaceShell";
import { ConnectDeviceModal } from "./ConnectDeviceModal";
import {
  buildUserSyncPatch,
  cleanUserSyncHostIds,
  hubLinksExposeOwnerState,
  legacyOwnerLinkHubs,
  unknownUserSyncHosts,
  userSyncHostChoices,
} from "../userSync";

const managementOptions = { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS };

const userSyncButtonCls = "inline-flex min-h-9 items-center gap-1 rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50";
const userSyncLabelCls = "text-[10px] uppercase tracking-wider text-ink-dim";

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** User-plane replication policy. This belongs with the owner fleet because it
 *  chooses host devices; Account & Security only displays the resulting state. */
function UserSyncPolicySection({ instance }: { instance: KlankerInstance }) {
  const [user, setUser] = useState<UserPlaneProfile | null>(null);
  const [userError, setUserError] = useState<string | null>(null);
  const [hubDevices, setHubDevices] = useState<HubDevice[]>([]);
  const [hubDevicesLoaded, setHubDevicesLoaded] = useState(false);
  const [hubDevicesError, setHubDevicesError] = useState<string | null>(null);
  const [hubLinksState, setHubLinksState] = useState<HubLinksState | null>(null);
  const [hubLinksError, setHubLinksError] = useState<string | null>(null);
  const [hubLinksBusy, setHubLinksBusy] = useState(false);
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [syncSelection, setSyncSelection] = useState<string[]>([]);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [userReloadKey, setUserReloadKey] = useState(0);
  const [hubReloadKey, setHubReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setUserError(null);
    void api.fetchUserProfile(instance, "", managementOptions)
      .then((row) => {
        if (cancelled) return;
        setUser(row);
        setSyncEnabled(row.sync_policy === "synced");
        setSyncSelection(cleanUserSyncHostIds(row.sync_hosts));
        setSyncError(null);
        setSyncNote(null);
      })
      .catch((e) => {
        if (cancelled) return;
        setUser(null);
        setUserError(messageOf(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [instance, userReloadKey]);

  useEffect(() => {
    let cancelled = false;
    setHubDevices([]);
    setHubDevicesLoaded(false);
    setHubDevicesError(null);
    setHubLinksState(null);
    setHubLinksError(null);
    void (async () => {
      const [devicesResult, linksResult] = await Promise.allSettled([
        api.fetchHubDevices(instance, managementOptions),
        api.fetchHubLinksState(instance, managementOptions),
      ]);
      if (cancelled) return;
      if (devicesResult.status === "fulfilled") {
        setHubDevices(devicesResult.value);
        setHubDevicesLoaded(true);
      } else {
        setHubDevicesError(messageOf(devicesResult.reason));
      }
      if (linksResult.status === "fulfilled") {
        setHubLinksState(linksResult.value);
      } else {
        setHubLinksError(messageOf(linksResult.reason));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [instance, hubReloadKey]);

  const savedSyncHosts = useMemo(() => cleanUserSyncHostIds(user?.sync_hosts), [user]);
  const hostRows = useMemo(
    () => userSyncHostChoices(syncSelection, hubDevices, hubLinksState),
    [syncSelection, hubDevices, hubLinksState],
  );
  const legacyHubs = useMemo(() => legacyOwnerLinkHubs(hubLinksState), [hubLinksState]);
  const ownerLinkEvidenceMissing = Boolean(
    hubLinksState && hubLinksState.links.length > 0 && !hubLinksExposeOwnerState(hubLinksState),
  );
  const syncDirty = Boolean(
    user && (
      syncEnabled !== (user.sync_policy === "synced")
      || !sameStringList(syncSelection, savedSyncHosts)
    ),
  );
  const syncValidation = useMemo(() => {
    if (!syncEnabled) return null;
    if (!hubDevicesLoaded) {
      return hubDevicesError
        ? "Paired-host registry unavailable; enabling sync is disabled fail-closed."
        : "Loading paired host devices…";
    }
    try {
      buildUserSyncPatch(true, syncSelection);
    } catch (e) {
      return messageOf(e);
    }
    const unknown = unknownUserSyncHosts(syncSelection, hubDevices, hubLinksState);
    if (unknown.length) {
      return `Not paired host device${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Remove them before saving.`;
    }
    return null;
  }, [syncEnabled, hubDevicesLoaded, hubDevicesError, syncSelection, hubDevices, hubLinksState]);

  const resetSyncDraft = () => {
    setSyncEnabled(user?.sync_policy === "synced");
    setSyncSelection(cleanUserSyncHostIds(user?.sync_hosts));
    setSyncError(null);
    setSyncNote(null);
  };

  const toggleSyncHost = (id: string, checked: boolean) => {
    setSyncSelection((cur) => {
      if (checked) return cleanUserSyncHostIds([...cur, id]);
      return cur.filter((item) => item !== id);
    });
    setSyncError(null);
    setSyncNote(null);
  };

  const saveSync = async () => {
    if (!user || syncBusy) return;
    if (syncValidation) {
      setSyncError(syncValidation);
      return;
    }
    setSyncBusy(true);
    setSyncError(null);
    setSyncNote(null);
    try {
      const patch = buildUserSyncPatch(syncEnabled, syncSelection);
      const saved = await api.updateUserProfile(instance, user.id, patch);
      setUser(saved);
      setSyncEnabled(saved.sync_policy === "synced");
      setSyncSelection(cleanUserSyncHostIds(saved.sync_hosts));
      setSyncNote("user sync saved");
    } catch (e) {
      setSyncError(messageOf(e));
    } finally {
      setSyncBusy(false);
    }
  };

  const recheckOwnerLinks = async () => {
    if (hubLinksBusy) return;
    setHubLinksBusy(true);
    setSyncError(null);
    setSyncNote(null);
    try {
      const state = await api.fetchHubLinksState(instance, managementOptions);
      setHubLinksState(state);
      setHubLinksError(null);
      if (hubLinksExposeOwnerState(state) && !legacyOwnerLinkHubs(state).length) {
        setSyncNote("legacy hub links resolved");
      }
    } catch (e) {
      const message = messageOf(e);
      setHubLinksError(message);
      setSyncError(`owner-link re-check failed: ${message}`);
    } finally {
      setHubLinksBusy(false);
    }
  };

  const copyLegacyCommands = async () => {
    const template = hubLinksState?.owner_link_nudge?.command || "klanker hub mark-owner <hub>";
    const commands = legacyHubs.map((hub) => template.split("<hub>").join(hub));
    if (!commands.length) return;
    try {
      await navigator.clipboard.writeText(commands.join("\n"));
      setSyncError(null);
      setSyncNote(commands.length === 1 ? "repair command copied" : "repair commands copied");
    } catch {
      setSyncNote(null);
      setSyncError("Clipboard unavailable — copy the repair command manually.");
    }
  };

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-subtle bg-surface/60 p-3" data-testid="user-sync-settings" aria-label="User-plane replication">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">user-plane replication</div>
          <h4 className="mt-1 text-[12px] font-semibold text-ink-primary">User sync hosts</h4>
          <p className="mt-1 max-w-xl text-[10px] leading-relaxed text-ink-dim">
            Private user memory syncs only to owner-fleet host devices. Workspace guests, ws_member credentials,
            client devices, and unknown ids are refused fail-closed.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">{syncEnabled ? "synced" : "local"}</span>
          <Switch
            checked={syncEnabled}
            onCheckedChange={(checked) => {
              setSyncEnabled(checked);
              setSyncError(null);
              setSyncNote(null);
            }}
            disabled={syncBusy || !user}
            ariaLabel="Enable user memory sync"
          />
        </div>
      </div>

      {loading && <p className="text-[10px] text-ink-dim">loading user sync policy…</p>}
      {userError && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 px-2.5 py-2 text-[10px] text-danger" role="alert">
          <span className="min-w-0 flex-1 break-words">User sync policy unavailable: {userError}</span>
          <button type="button" onClick={() => setUserReloadKey((key) => key + 1)} className={userSyncButtonCls} data-testid="user-sync-retry-btn">
            Retry
          </button>
        </div>
      )}

      {user?.policy_error && (
        <p className="rounded-md border border-amber-500/50 px-2.5 py-2 text-[10px] text-amber-500">
          Stored sync policy is malformed. Saving this editor rewrites it explicitly; nothing is repaired implicitly.
        </p>
      )}

      {(legacyHubs.length > 0 || hubLinksError || ownerLinkEvidenceMissing) && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/50 bg-main px-2.5 py-2" data-testid="owner-link-nudge">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1.5">
            {legacyHubs.length > 0 ? (
              <>
                <div className="text-[10px] uppercase tracking-wider text-amber-500">Legacy hub links need review</div>
                <p className="text-[10px] leading-4 text-ink-secondary">
                  {legacyHubs.length === 1 ? "One hub link predates" : `${legacyHubs.length} hub links predate`} the owner-link marker,
                  so credential kind is ambiguous. It stays excluded from user sync until you explicitly repair it on this host —
                  never mark a workspace-invite or guest link as owner. After repairing, re-check and select the device below if it
                  should sync.
                </p>
                <div className="space-y-1">
                  {legacyHubs.map((hub) => {
                    const template = hubLinksState?.owner_link_nudge?.command || "klanker hub mark-owner <hub>";
                    const command = template.split("<hub>").join(hub);
                    return <code key={hub} className="block w-fit max-w-full overflow-x-auto rounded bg-elevated px-2 py-1 font-mono text-[10px] text-ink-primary">{command}</code>;
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" onClick={() => void copyLegacyCommands()} className={userSyncButtonCls}>
                    <Copy className="h-3.5 w-3.5" />
                    Copy repair command{legacyHubs.length === 1 ? "" : "s"}
                  </button>
                  <button type="button" onClick={() => void recheckOwnerLinks()} disabled={hubLinksBusy} className={userSyncButtonCls}>
                    {hubLinksBusy ? "re-checking…" : "Re-check"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="text-[10px] uppercase tracking-wider text-amber-500">Legacy-link state unavailable</div>
                <p className="text-[10px] leading-4 text-ink-secondary">
                  {hubLinksError
                    ? `Could not read owner-link evidence: ${hubLinksError}`
                    : "This relay does not expose owner-link metadata, so legacy hub links cannot be ruled out here."}
                </p>
                <div>
                  <button type="button" onClick={() => void recheckOwnerLinks()} disabled={hubLinksBusy} className={userSyncButtonCls}>
                    {hubLinksBusy ? "re-checking…" : "Re-check"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className={userSyncLabelCls}>Sync hosts</div>
        {!hubDevicesLoaded && !hubDevicesError && <p className="text-[10px] text-ink-dim">loading paired host devices…</p>}
        {hubDevicesError && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 px-2.5 py-2 text-[10px] text-danger" role="alert">
            <span className="min-w-0 flex-1 break-words">
              Host device registry unavailable: {hubDevicesError}. Enabling sync is refused fail-closed.
            </span>
            <button type="button" onClick={() => setHubReloadKey((key) => key + 1)} className={userSyncButtonCls} data-testid="user-sync-hosts-retry-btn">
              Retry
            </button>
          </div>
        )}
        {hubDevicesLoaded && hostRows.length === 0 && (
          <p className="text-[10px] text-ink-dim">
            No paired host devices are known. Pair an owner-fleet host first; guest and client devices are never eligible.
          </p>
        )}
        {hubDevicesLoaded && hostRows.length > 0 && (
          <div className="space-y-1.5">
            {hostRows.map((row) => (
              <label key={row.id} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5 hover:border-strong">
                <input
                  type="checkbox"
                  checked={row.selected}
                  disabled={syncBusy}
                  onChange={(e) => toggleSyncHost(row.id, e.target.checked)}
                  className="h-3.5 w-3.5 accent-white"
                />
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-primary">{row.label}</span>
                <span className="max-w-40 truncate font-mono text-[9px] text-ink-dim">{row.id}</span>
                {!row.knownHost && (
                  <span className="shrink-0 rounded-full border border-amber-500/60 px-1.5 py-px text-[9px] uppercase tracking-wider text-amber-500">
                    not a paired host
                  </span>
                )}
              </label>
            ))}
          </div>
        )}
      </div>

      {syncValidation && <p className="text-[10px] text-amber-500">{syncValidation}</p>}
      {syncError && <p className="rounded-md border border-danger/50 bg-main px-2.5 py-2 text-[10px] text-danger">{syncError}</p>}
      {syncNote && <p className="text-[10px] text-ink-dim">{syncNote}</p>}

      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] text-ink-dim">
          Current: {user?.sync_policy || "local"}{savedSyncHosts.length ? ` · ${savedSyncHosts.length} host${savedSyncHosts.length === 1 ? "" : "s"}` : ""}
        </p>
        <div className="flex items-center gap-2">
          <button type="button" onClick={resetSyncDraft} disabled={!syncDirty || syncBusy} className={userSyncButtonCls}>
            Reset
          </button>
          <button type="button" onClick={() => void saveSync()} disabled={!syncDirty || syncBusy || Boolean(syncValidation)} className={userSyncButtonCls}>
            <Check className="h-3.5 w-3.5" />
            {syncBusy ? "saving…" : "Save sync policy"}
          </button>
        </div>
      </div>
    </section>
  );
}

function active(device: OwnerDeviceRow): boolean {
  return (device.status || "active").toLowerCase() !== "revoked";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function absoluteHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function cleanOrigin(url: string): string {
  return (url || "").trim().replace(/\/+$/, "");
}

function instancePairOrigin(instance: KlankerInstance): string {
  if (instance.kind === "local" && caps.spawn) return localRelayBaseUrl();
  const explicit = cleanOrigin(instance.endpoint?.base_url || instance.base_url || "");
  if (explicit) return explicit;
  if (caps.spawn) return localRelayBaseUrl();
  if (typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)) {
    if (window.location.port === "1420" && isLoopbackOrigin(window.location.origin)) {
      const viteRelay = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_RELAY_URL || "";
      return cleanOrigin(viteRelay || localRelayBaseUrl());
    }
    return cleanOrigin(window.location.origin);
  }
  return "";
}

function pairPayload(pair: DevicePairResult, instance: KlankerInstance): string {
  const raw = (pair.pair_url || pair.url || "").trim();
  const advertised = cleanOrigin(pair.advertised_url || "");
  if (raw && absoluteHttp(raw)) return raw;
  if (advertised && advertised.includes("pair=")) return advertised;
  if (raw.startsWith("/")) {
    const base = advertised || instancePairOrigin(instance);
    return base ? `${base}${raw}` : raw;
  }
  if (raw) return raw;
  if (advertised && pair.token) return `${advertised}/#kind=remote&pair=${encodeURIComponent(pair.token)}`;
  return pair.code || pair.pair_code || "";
}

function hostOrigin(payload: string): string {
  try {
    return new URL(payload).origin;
  } catch {
    return "";
  }
}

function expiryDeadlineMs(pair: DevicePairResult, mintedAt: number): number {
  const raw = pair.expires_at;
  const numeric = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN;
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  const ttl = Number(pair.expires_in ?? 60);
  return mintedAt + (Number.isFinite(ttl) ? Math.max(0, ttl) : 60) * 1000;
}

function PairQr({ payload, expired = false }: { payload: string; expired?: boolean }) {
  const qr = useMemo(() => {
    if (!payload) return null;
    try {
      const mat = encodeQrMatrix(payload);
      const quiet = 4;
      return { total: mat.length + quiet * 2, d: qrSvgPath(mat, quiet) };
    } catch {
      return null;
    }
  }, [payload]);
  if (!qr) return null;
  return (
    <div
      className={`self-start rounded-md bg-white p-2 transition-opacity ${expired ? "opacity-35 grayscale" : ""}`}
      data-testid="owner-device-pair-qr"
      data-expired={expired ? "true" : undefined}
    >
      <svg width="112" height="112" viewBox={`0 0 ${qr.total} ${qr.total}`} role="img" aria-label={expired ? "Expired device pairing QR code" : "Device pairing QR code"}>
        <rect width={qr.total} height={qr.total} fill="#ffffff" />
        <path d={qr.d} fill="#000000" />
      </svg>
    </div>
  );
}

/** Owner-fleet Devices & Sync settings plus the hub-link/transport credential
 *  visibility that used to live in the legacy ops-remotes drawer. */
export function DevicesSyncTab({
  instance,
  workspaces,
  onChanged,
}: {
  instance: KlankerInstance;
  workspaces?: WorkspaceRow[];
  onChanged?: () => void;
}) {
  const [uid, setUid] = useState("");
  const [devices, setDevices] = useState<OwnerDeviceRow[]>([]);
  const [workspaceRows, setWorkspaceRows] = useState<WorkspaceRow[]>(workspaces || []);
  const [hubLinks, setHubLinks] = useState<HubLink[]>([]);
  const [hubDevices, setHubDevices] = useState<HubDevice[]>([]);
  const [hubLeases, setHubLeases] = useState<HubLease[]>([]);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [fleetLoaded, setFleetLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [transportNote, setTransportNote] = useState("");
  const [pair, setPair] = useState<DevicePairResult | null>(null);
  const [pairDeadline, setPairDeadline] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [connectOpen, setConnectOpen] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setNote("");
    setTransportNote("");
    const workspacePromise: Promise<WorkspaceRow[] | null> = workspaces
      ? Promise.resolve(null)
      : api.listWorkspaces(instance, managementOptions);
    const [fleetRes, workspaceRes, linksRes, hubDevicesRes, leasesRes, hostRes] = await Promise.allSettled([
      api.listOwnerDeviceFleet(instance, managementOptions),
      workspacePromise,
      api.fetchHubLinksState(instance, managementOptions),
      api.fetchHubDevices(instance, managementOptions),
      api.fetchHubLeases(instance, managementOptions),
      api.fetchHostInfo(instance, managementOptions),
    ]);

    if (fleetRes.status === "fulfilled") {
      setUid(fleetRes.value.uid);
      setDevices(fleetRes.value.devices);
      setFleetLoaded(true);
    } else {
      setNote(messageOf(fleetRes.reason));
    }

    if (workspaceRes.status === "fulfilled" && workspaceRes.value) setWorkspaceRows(workspaceRes.value);
    if (linksRes.status === "fulfilled") setHubLinks(linksRes.value.links);
    if (hubDevicesRes.status === "fulfilled") setHubDevices(hubDevicesRes.value);
    if (leasesRes.status === "fulfilled") setHubLeases(leasesRes.value);
    if (hostRes.status === "fulfilled") setHostInfo(hostRes.value);

    const sideErrors: string[] = [];
    if (workspaceRes.status === "rejected") sideErrors.push(`workspaces: ${messageOf(workspaceRes.reason)}`);
    if (linksRes.status === "rejected") sideErrors.push(`hub links: ${messageOf(linksRes.reason)}`);
    if (hubDevicesRes.status === "rejected") sideErrors.push(`paired devices: ${messageOf(hubDevicesRes.reason)}`);
    if (leasesRes.status === "rejected") sideErrors.push(`leases: ${messageOf(leasesRes.reason)}`);
    if (hostRes.status === "rejected") sideErrors.push(`host info: ${messageOf(hostRes.reason)}`);
    setTransportNote(sideErrors.join(" · "));
    setLoading(false);
  }, [instance, workspaces]);

  useEffect(() => {
    if (workspaces) setWorkspaceRows(workspaces);
  }, [workspaces]);
  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!pair || !pairDeadline) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= pairDeadline) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [pair, pairDeadline]);

  const mintPair = useCallback(async () => {
    if (busy) return;
    setBusy("pair");
    setNote("");
    try {
      const minted = await api.pairOwnerDevice(instance, 60, managementOptions);
      const mintedAt = Date.now();
      setPair(minted);
      setPairDeadline(expiryDeadlineMs(minted, mintedAt));
      setNowMs(mintedAt);
    } catch (e) {
      setNote(messageOf(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance]);

  const patchDevice = useCallback(async (device: OwnerDeviceRow, patch: { sync_mode?: string; excluded_workspaces?: string[] }) => {
    if (busy) return;
    setBusy(device.device_id);
    setNote("");
    try {
      await api.patchOwnerDeviceSyncConfig(instance, device.device_id, patch, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      setNote(messageOf(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const toggleWorkspace = useCallback((device: OwnerDeviceRow, workspace: string, exclude: boolean) => {
    const current = new Set(device.excluded_workspaces || []);
    if (exclude) current.add(workspace);
    else current.delete(workspace);
    void patchDevice(device, { excluded_workspaces: [...current].sort() });
  }, [patchDevice]);

  const revoke = useCallback(async (device: OwnerDeviceRow) => {
    if (busy) return;
    if (!window.confirm(`Revoke ${device.label || device.device_id}? This device loses sync and control access.`)) return;
    setBusy(device.device_id);
    setNote("");
    try {
      await api.revokeOwnerDevice(instance, device.device_id, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      setNote(messageOf(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const disconnectLink = useCallback(async (link: HubLink) => {
    const key = `hub:${link.hub_id}`;
    if (busy) return;
    if (!window.confirm(`Disconnect from device ${link.label || link.hub_id}?`)) return;
    setBusy(key);
    setTransportNote("");
    try {
      await api.disconnectHub(link.hub_id, instance, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      setTransportNote(messageOf(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const revokeTransportDevice = useCallback(async (device: HubDevice) => {
    const key = `transport:${device.id}`;
    if (busy) return;
    if (!window.confirm(`Revoke ${device.label || device.id}? This removes its access and disconnects its channel.`)) return;
    setBusy(key);
    setTransportNote("");
    try {
      await api.revokeHubDevice(device.id, instance, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      setTransportNote(messageOf(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const activeDevices = devices.filter(active);
  const revokedDevices = devices.filter((device) => !active(device));
  const payload = pair ? pairPayload(pair, instance) : "";
  const pairLink = payload.includes("pair=") ? payload : "";
  const pairHost = hostOrigin(pairLink || payload);
  const pairSecondsLeft = pair && pairDeadline ? Math.max(0, Math.ceil((pairDeadline - nowMs) / 1000)) : 0;
  const pairExpired = Boolean(pair && pairDeadline && pairSecondsLeft <= 0);
  const pairLoopback = Boolean(payload && isLoopbackOrigin(payload));
  const showLoopbackWarning = Boolean(pair && payload && (pair.loopback_only === true || pair.loopback_warning === true || pairLoopback));
  const errorText = [note, transportNote].filter(Boolean).join(" · ");
  const visibleTransportDevices = hubDevices.filter((device) => !(hostInfo?.host_id && device.host_id && device.host_id === hostInfo.host_id));
  const guestTransportDevices = visibleTransportDevices.filter((device) => String(device.role || "").toLowerCase() === "ws_member");
  const ownTransportDevices = visibleTransportDevices.filter((device) => String(device.role || "").toLowerCase() !== "ws_member");

  const renderDevice = (device: OwnerDeviceRow) => {
    const revoked = !active(device);
    const metadataOnly = (device.sync_mode || "full") === "metadata-only";
    const excluded = new Set(device.excluded_workspaces || []);
    return (
      <article key={device.device_id} data-device-row={device.device_id} data-device-status={device.status || "active"} className="flex flex-col gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {(device.platform || "").includes("phone") ? <Smartphone className="h-4 w-4 shrink-0 text-ink-dim" /> : <Laptop className="h-4 w-4 shrink-0 text-ink-dim" />}
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${device.online === true ? "bg-accent" : device.online === false ? "bg-ink-dim" : "border border-strong bg-transparent"}`}
            title={device.online === true ? "online" : device.online === false ? "offline" : "presence unknown"}
            aria-label={device.online === true ? "online" : device.online === false ? "offline" : "presence unknown"}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12px] text-ink-primary">{device.label || device.device_id}</div>
            <div className="truncate font-mono text-[10px] text-ink-dim">{device.device_id}</div>
          </div>
          <span className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${revoked ? "border-danger text-danger" : "border-accent text-accent"}`}>
            {device.status || "active"}
          </span>
          {!revoked && (
            <button
              type="button"
              onClick={() => void revoke(device)}
              disabled={busy === device.device_id}
              aria-label={`Revoke device ${device.label || device.device_id}`}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-danger px-2 text-[10px] text-danger hover:bg-elevated disabled:opacity-50"
            >
              <ShieldOff className="h-3 w-3" /> revoke
            </button>
          )}
        </div>

        {!revoked && (
          <>
            <label className="flex items-center justify-between gap-3 rounded-md border border-subtle px-2 py-1.5 text-[11px] text-ink-secondary">
              <span>
                <span className="block">Metadata-only sync</span>
                <span className="block text-[10px] text-ink-dim">Workspace memory and file contents stay off this device.</span>
              </span>
              <Switch
                checked={metadataOnly}
                disabled={busy === device.device_id}
                onCheckedChange={(on) => void patchDevice(device, { sync_mode: on ? "metadata-only" : "full" })}
                ariaLabel={`Metadata-only sync for ${device.label || device.device_id}`}
              />
            </label>
            {workspaceRows.length > 0 && (
              <div className="flex flex-col gap-1 rounded-md border border-subtle px-2 py-1.5" data-testid={`device-workspaces-${device.device_id}`}>
                <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">workspaces</div>
                {workspaceRows.map((ws) => {
                  const id = ws.id;
                  const isExcluded = excluded.has(id);
                  return (
                    <label key={id} className="flex min-h-7 items-center justify-between gap-2 text-[11px] text-ink-secondary">
                      <span className="min-w-0 truncate">{ws.label || id}</span>
                      <span className="inline-flex items-center gap-2 text-[10px] text-ink-dim">
                        Exclude on this device
                        <input
                          type="checkbox"
                          checked={isExcluded}
                          disabled={busy === device.device_id}
                          onChange={(e) => toggleWorkspace(device, id, e.target.checked)}
                          aria-label={`Exclude ${ws.label || id} on ${device.label || device.device_id}`}
                        />
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </>
        )}
      </article>
    );
  };

  const renderTransportDevice = (device: HubDevice) => {
    const pills = deviceWsPills(device, hubLeases);
    const held = deviceLeases(device, hubLeases);
    const key = `transport:${device.id}`;
    return (
      <article key={`transport-${device.id}`} data-transport-device-row={device.id} className="flex flex-col gap-1.5 rounded-lg border border-subtle bg-surface/60 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">{device.label || device.id}</span>
          <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${deviceBadge(device) === "online" ? "border-accent text-ink-primary" : "border-strong text-ink-muted"}`}>
            {deviceBadge(device)}
          </span>
          <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">
            {deviceRoleBadge(device.role)}
          </span>
          <button
            type="button"
            onClick={() => void revokeTransportDevice(device)}
            disabled={busy === key}
            className="shrink-0 rounded-md border border-danger px-2 py-0.5 text-[10px] text-danger hover:bg-elevated disabled:opacity-50"
            aria-label={`Revoke transport device ${device.label || device.id}`}
          >
            Revoke
          </button>
        </div>
        <div className="truncate text-[10px] text-ink-dim">{device.id}{device.host_id ? ` · ${device.host_id}` : ""}</div>
        {pills.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {pills.map((ws) => (
              <span key={ws} className="rounded-full border border-strong bg-hover px-1.5 py-0.5 text-[9px] text-ink-secondary">{ws}</span>
            ))}
          </div>
        )}
        {held.map((lease) => (
          <div key={`${lease.ws}:${lease.session}`} className="truncate text-[10px] text-ink-muted">
            lease {lease.ws}:{lease.session} · run {lease.run_id || "—"} · {Math.max(0, Math.round(lease.expires_in))}s
          </div>
        ))}
      </article>
    );
  };

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="devices-sync-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold text-ink-primary">Devices & Sync</h3>
          <p className="text-[10px] text-ink-dim">Connected replicas of your authenticated user{uid ? ` (${uid})` : ""}.</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" onClick={() => void refresh()} aria-label="Refresh devices" className={surfaceBtnClass}>
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
          <button type="button" onClick={() => void mintPair()} disabled={busy === "pair"} data-testid="pair-device-btn" className={surfaceBtnPrimaryClass}>
            <Plus className="h-3.5 w-3.5" /> Add Device
          </button>
          <button type="button" onClick={() => setConnectOpen(true)} data-testid="connect-device-btn" className={surfaceBtnPrimaryClass}>
            <Link2 className="h-3.5 w-3.5" /> Connect Device
          </button>
        </div>
      </div>

      {errorText && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-danger bg-surface/60 px-2.5 py-1.5 text-[11px] text-danger" role="alert">
          <span className="min-w-0 flex-1 break-words">{errorText}</span>
          <button type="button" onClick={() => void refresh()} data-testid="devices-retry-btn" className="rounded-md border border-danger px-2 py-1 text-[10px] text-danger hover:bg-elevated">
            Retry
          </button>
        </div>
      )}
      {loading && <div className="text-[11px] text-ink-dim">loading devices…</div>}

      {pair && (
        <div className="flex flex-col gap-2 rounded-lg border border-accent bg-surface/70 p-3" data-testid="owner-device-pair-card" data-expired={pairExpired ? "true" : undefined}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-secondary">Pair code</span>
            <code className="rounded-md border border-subtle px-2 py-1 text-[15px] tracking-[0.2em] text-ink-primary">{pair.code || pair.pair_code || "—"}</code>
            {(pair.code || pair.pair_code) && <CopyButton text={pair.code || pair.pair_code || ""} label="Copy pair code" borderless />}
            <span className={`text-[10px] ${pairExpired ? "text-danger" : "text-ink-dim"}`} data-testid="owner-device-expiry">
              {pairExpired ? "expired" : `expires in ${pairSecondsLeft}s`}
            </span>
            <button type="button" onClick={() => { setPair(null); setPairDeadline(0); }} className="ml-auto text-[10px] text-ink-dim hover:text-ink-primary">hide</button>
          </div>

          {showLoopbackWarning && (
            <div className="flex flex-col gap-2 rounded-md border border-strong bg-elevated px-3 py-2.5" data-testid="owner-pair-loopback-warning">
              <div className="flex items-center gap-2 text-[11px] font-semibold text-ink-primary">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
                Local-only pairing link
              </div>
              <p className="text-[10px] leading-relaxed text-ink-secondary">
                This host is bound to localhost only, so another device cannot scan or open this link until Hub mode,
                a LAN bind, Tailscale, or a public relay URL is enabled. You can still copy the short code for a local
                connection, or connect this device outward to a reachable hub.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => setConnectOpen(true)} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-secondary hover:text-ink-primary">
                  Connect Device
                </button>
                {pairHost && <CopyButton text={pairHost} label="Copy host URL" borderless />}
              </div>
            </div>
          )}

          {pairHost && (
            <div className="flex items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5">
              <span className="shrink-0 text-[10px] uppercase tracking-wider text-ink-dim">Host</span>
              <code className="min-w-0 flex-1 truncate text-[10px] text-ink-secondary">{pairHost}</code>
              <CopyButton text={pairHost} label="Copy host URL" borderless />
            </div>
          )}

          <PairQr payload={pairLink || payload} expired={pairExpired} />
          {payload && (
            <div className="flex items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5">
              <div className="min-w-0 flex-1 break-all font-mono text-[10px] text-ink-dim" data-testid="owner-device-qr-payload">{payload}</div>
              <CopyButton text={payload} label="Copy pair link" borderless />
            </div>
          )}
          {pair.loopback_substituted === true && <p className="text-[10px] text-ink-muted">Reachable network address selected automatically</p>}
          {pairExpired && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger px-2.5 py-2">
              <span className="min-w-0 flex-1 text-[10px] text-danger">This single-use code expired. Generate a fresh code before pairing.</span>
              <button type="button" onClick={() => void mintPair()} disabled={busy === "pair"} data-testid="regenerate-pair-btn" className={surfaceBtnPrimaryClass}>
                Generate new code
              </button>
            </div>
          )}
        </div>
      )}

      <SurfaceSection label={`replicas of ${uid || "authenticated user"}`} count={activeDevices.length}>
        {activeDevices.length === 0 ? (
          fleetLoaded && !loading ? (
            <SurfaceEmpty icon={<Laptop className="h-5 w-5" />} title="No active devices" description="Pair another device to replicate your user plane." />
          ) : null
        ) : (
          <div className="flex flex-col gap-2">{activeDevices.map(renderDevice)}</div>
        )}
      </SurfaceSection>

      {revokedDevices.length > 0 && (
        <SurfaceSection label="revoked devices" count={revokedDevices.length}>
          <div className="flex flex-col gap-2">{revokedDevices.map(renderDevice)}</div>
        </SurfaceSection>
      )}

      <UserSyncPolicySection instance={instance} />

      <SurfaceSection label="hub links & transport devices" count={hubLinks.length + visibleTransportDevices.length} ariaLabel="Hub links and transport devices">
        <p className="text-[10px] leading-relaxed text-ink-dim">
          Outbound hub links and inbound transport credentials on this relay. Workspace guests stay separated from owner-fleet devices.
        </p>
        {hostInfo && (
          <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-2" data-testid="transport-this-host">
            <span className="text-[11px] text-ink-primary">{hostInfo.host_label || hostInfo.host_id || instance.name}</span>
            <span className="ml-2 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">this relay</span>
            <div className="mt-0.5 truncate font-mono text-[10px] text-ink-dim">{hostInfo.host_id || "host id unavailable"}</div>
          </div>
        )}
        {hubLinks.map((link) => (
          <article key={`hub-link-${link.hub_id}`} data-hub-link-row={link.hub_id} className="flex flex-col gap-1 rounded-lg border border-subtle bg-surface/60 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">{link.label || link.hub_id}</span>
              <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${linkBadge(link) === "connected" ? "border-accent text-ink-primary" : "border-strong text-ink-muted"}`}>
                {linkBadge(link)}
              </span>
              <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">hub</span>
              <button
                type="button"
                onClick={() => void disconnectLink(link)}
                disabled={busy === `hub:${link.hub_id}`}
                className="shrink-0 rounded-md border border-subtle px-2 py-0.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                aria-label={`Disconnect ${link.label || link.hub_id}`}
              >
                Disconnect
              </button>
            </div>
            <div className="truncate text-[10px] text-ink-dim">{link.hub_url} · as {link.device_id || "—"}</div>
          </article>
        ))}
        {ownTransportDevices.map(renderTransportDevice)}
        {guestTransportDevices.length > 0 && (
          <div className="flex flex-col gap-2 rounded-lg border border-subtle bg-main/60 p-2" data-testid="transport-guest-devices">
            <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">workspace guests — restricted access</div>
            {guestTransportDevices.map(renderTransportDevice)}
          </div>
        )}
        {!loading && hubLinks.length === 0 && visibleTransportDevices.length === 0 && (
          <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-2.5 text-[10px] text-ink-dim">
            No outbound hub links or inbound transport devices are visible on this relay.
          </div>
        )}
      </SurfaceSection>

      {connectOpen && (
        <ConnectDeviceModal
          instance={instance}
          initialMode="connect"
          onClose={() => setConnectOpen(false)}
          onConnected={() => {
            void refresh();
            onChanged?.();
          }}
        />
      )}
    </div>
  );
}

export default DevicesSyncTab;
