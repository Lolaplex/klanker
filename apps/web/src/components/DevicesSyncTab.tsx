import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, Laptop, Link2, Pencil, Plus, RefreshCw, ShieldOff, Smartphone } from "lucide-react";
import type { HubDevice, HubLink, KlankerInstance, UserPlaneProfile, WorkspaceRow } from "../types/klanker";
import {
  api,
  caps,
  localRelayBaseUrl,
  MANAGEMENT_REQUEST_TIMEOUT_MS,
  type DevicePairResult,
  type OwnerDeviceFleet,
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
  devicesHostInfoKey,
  devicesHubDevicesKey,
  devicesHubLeasesKey,
  devicesHubLinksKey,
  devicesOwnerFleetKey,
  devicesWorkspacesKey,
  peekSWR,
  profileUserKey,
  useSWR,
  writeSWR,
} from "../hooks/useSWR";
import { useSyncStatus } from "../hooks/useSyncStatus";
import {
  buildUserSyncPatch,
  cleanUserSyncHostIds,
  hubLinksExposeOwnerState,
  legacyOwnerLinkHubs,
  unknownUserSyncHosts,
  userSyncHostChoices,
  userSyncHostDevices,
} from "../userSync";
import { t as tr, useI18n } from "../i18n";

const managementOptions = { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS };

const userSyncButtonCls = "inline-flex min-h-9 items-center gap-1 rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50";
const userSyncLabelCls = "text-[10px] uppercase tracking-wider text-ink-dim";

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function userPolicySignature(user: UserPlaneProfile): string {
  return `${user.sync_policy || "local"}:${cleanUserSyncHostIds(user.sync_hosts).join(",")}`;
}

/** User-plane replication policy. In sync v2 the canonical owner fleet is
 *  the default topology: one calm Synced/Local toggle, with explicit host
 *  selection hidden unless the operator asks for an override or a legacy
 *  stored id needs fail-closed repair. */
function UserSyncPolicySection({
  instance,
  ownerDevices,
  ownerFleetLoaded,
  localHostLabel = "",
}: {
  instance: KlankerInstance;
  ownerDevices: readonly OwnerDeviceRow[];
  ownerFleetLoaded: boolean;
  localHostLabel?: string;
}) {
  const { language } = useI18n();
  const userKey = profileUserKey(instance.id);
  const hubDevicesKey = devicesHubDevicesKey(instance.id);
  const hubLinksKey = devicesHubLinksKey(instance.id);
  const cachedUser = peekSWR<UserPlaneProfile>(userKey);
  const userSwr = useSWR(userKey, () => api.fetchUserProfile(instance, "", managementOptions), { ttlMs: 30_000, persist: "session" });
  const hubDevicesSwr = useSWR(hubDevicesKey, () => api.fetchHubDevices(instance, managementOptions), { ttlMs: 15_000, persist: "session" });
  const hubLinksSwr = useSWR(hubLinksKey, () => api.fetchHubLinksState(instance, managementOptions), { ttlMs: 15_000, persist: "session" });
  const user = userSwr.data ?? null;
  const userError = userSwr.error || null;
  const hubDevices = hubDevicesSwr.data ?? [];
  const hubDevicesLoaded = hubDevicesSwr.hasData;
  const hubDevicesError = hubDevicesSwr.error || null;
  const hubLinksState = hubLinksSwr.data ?? null;
  const [hubLinksBusy, setHubLinksBusy] = useState(false);
  const [syncEnabled, setSyncEnabled] = useState(() => cachedUser?.sync_policy === "synced");
  const [syncSelection, setSyncSelection] = useState<string[]>(() => cleanUserSyncHostIds(cachedUser?.sync_hosts));
  const [hostEditorOpen, setHostEditorOpen] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const loading = userSwr.isLoading;
  const adoptedUserPolicyRef = useRef(cachedUser ? userPolicySignature(cachedUser) : "");
  const fleetDefaultPendingRef = useRef(false);

  const savedSyncHosts = useMemo(() => cleanUserSyncHostIds(user?.sync_hosts), [user]);
  const hostDevices = useMemo(
    () => userSyncHostDevices(hubDevices, hubLinksState, ownerDevices, localHostLabel),
    [hubDevices, hubLinksState, ownerDevices, localHostLabel],
  );
  const allHostIds = useMemo(() => hostDevices.map((device) => device.id), [hostDevices]);
  const hostRows = useMemo(
    () => userSyncHostChoices(syncSelection, hubDevices, hubLinksState, ownerDevices, localHostLabel),
    [syncSelection, hubDevices, hubLinksState, ownerDevices, localHostLabel],
  );
  const legacyHubs = useMemo(() => legacyOwnerLinkHubs(hubLinksState), [hubLinksState]);
  const unknownHosts = useMemo(
    () => unknownUserSyncHosts(syncSelection, hubDevices, hubLinksState, ownerDevices, localHostLabel),
    [syncSelection, hubDevices, hubLinksState, ownerDevices, localHostLabel],
  );
  const sameHostSet = (a: readonly string[], b: readonly string[]) => {
    const aa = [...a].sort();
    const bb = [...b].sort();
    return aa.length === bb.length && aa.every((value, index) => value === bb[index]);
  };
  const explicitHostOverride = Boolean(
    syncSelection.length > 0
      && allHostIds.length > 0
      && !sameHostSet(syncSelection, allHostIds)
  ) || unknownHosts.length > 0;
  const registryLoaded = hubDevicesLoaded || ownerFleetLoaded;
  const syncDirty = Boolean(
    user && (
      syncEnabled !== (user.sync_policy === "synced")
      || !sameStringList(syncSelection, savedSyncHosts)
    ),
  );

  useEffect(() => {
    if (!user) return;
    const signature = userPolicySignature(user);
    if (adoptedUserPolicyRef.current === signature) return;
    adoptedUserPolicyRef.current = signature;
    setSyncEnabled(user.sync_policy === "synced");
    setSyncSelection(cleanUserSyncHostIds(user.sync_hosts));
  }, [user]);

  useEffect(() => {
    if (explicitHostOverride) setHostEditorOpen(true);
  }, [explicitHostOverride]);

  useEffect(() => {
    if (!fleetDefaultPendingRef.current) return;
    if (!syncEnabled || syncSelection.length > 0 || !allHostIds.length) return;
    if (user?.sync_policy === "synced") return;
    fleetDefaultPendingRef.current = false;
    setSyncSelection(allHostIds);
  }, [syncEnabled, syncSelection.length, allHostIds, user?.sync_policy]);

  const syncValidation = useMemo(() => {
    if (!syncEnabled) return null;
    if (!registryLoaded) {
      return hubDevicesError
        ? tr("Device registry unavailable; enabling sync is disabled fail-closed.")
        : tr("Loading owner devices…");
    }
    try {
      buildUserSyncPatch(true, syncSelection);
    } catch (e) {
      return messageOf(e);
    }
    if (unknownHosts.length) {
      return tr(
        unknownHosts.length === 1
          ? "Not paired host device: {hosts}. Remove it before saving."
          : "Not paired host devices: {hosts}. Remove them before saving.",
        { hosts: unknownHosts.join(", ") },
      );
    }
    return null;
  }, [syncEnabled, registryLoaded, hubDevicesError, syncSelection, allHostIds, unknownHosts, language]);

  const resetSyncDraft = () => {
    fleetDefaultPendingRef.current = false;
    setSyncEnabled(user?.sync_policy === "synced");
    setSyncSelection(cleanUserSyncHostIds(user?.sync_hosts));
    setSyncError(null);
    setSyncNote(null);
  };

  const setSynced = (checked: boolean) => {
    fleetDefaultPendingRef.current = checked;
    setSyncEnabled(checked);
    if (checked && syncSelection.length === 0 && allHostIds.length > 0) {
      fleetDefaultPendingRef.current = false;
      setSyncSelection(allHostIds);
    }
    setSyncError(null);
    setSyncNote(null);
  };

  const toggleSyncHost = (id: string, checked: boolean) => {
    fleetDefaultPendingRef.current = false;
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
      fleetDefaultPendingRef.current = false;
      writeSWR(userKey, saved, { persist: "session" });
      setSyncEnabled(saved.sync_policy === "synced");
      setSyncSelection(cleanUserSyncHostIds(saved.sync_hosts));
      setSyncNote(tr("user sync saved"));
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
      const state = await hubLinksSwr.revalidate();
      if (hubLinksExposeOwnerState(state) && !legacyOwnerLinkHubs(state).length) {
        setSyncNote(tr("legacy hub links resolved"));
      }
    } catch (e) {
      const message = messageOf(e);
      setSyncError(tr("owner-link re-check failed: {message}", { message }));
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
      setSyncNote(tr(commands.length === 1 ? "repair command copied" : "repair commands copied"));
    } catch {
      setSyncNote(null);
      setSyncError(tr("Clipboard unavailable — copy the repair command manually."));
    }
  };

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-subtle bg-surface/60 p-3" data-testid="user-sync-settings" aria-label={tr("User-plane memory sync")}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("user-plane memory sync")}</div>
          <h4 className="mt-1 text-[12px] font-semibold text-ink-primary">{tr("Private memory")}</h4>
          <p className="mt-1 max-w-xl text-[10px] leading-relaxed text-ink-dim">
            {tr("Synced privately across your owner fleet. Workspace guests never receive user-plane memory.")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr(syncEnabled ? "Synced" : "Local")}</span>
          <Switch
            checked={syncEnabled}
            onCheckedChange={setSynced}
            disabled={syncBusy || !user}
            ariaLabel={tr("Enable user memory sync")}
          />
        </div>
      </div>

      {loading && <p className="text-[10px] text-ink-dim">{tr("loading user sync policy…")}</p>}
      {userError && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 px-2.5 py-2 text-[10px] text-danger" role="alert">
          <span className="min-w-0 flex-1 break-words">{tr("User sync policy unavailable:")} {userError}</span>
          <button type="button" onClick={() => void userSwr.revalidate().catch(() => {})} className={userSyncButtonCls} data-testid="user-sync-retry-btn">
            {tr("Retry")}
          </button>
        </div>
      )}

      {user?.policy_error && (
        <p className="rounded-md border border-amber-500/50 px-2.5 py-2 text-[10px] text-amber-500">
          {tr("Stored sync policy is malformed. Saving this editor rewrites it explicitly; nothing is repaired implicitly.")}
        </p>
      )}

      {legacyHubs.length > 0 && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/50 bg-main px-2.5 py-2" data-testid="owner-link-nudge">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="text-[10px] uppercase tracking-wider text-amber-500">{tr("Legacy hub links need review")}</div>
            <p className="text-[10px] leading-4 text-ink-secondary">
              {tr(legacyHubs.length === 1 ? "One hub link predates the owner-link marker, so credential kind is ambiguous. Repair it explicitly on this host — never mark a workspace-invite or guest link as owner." : "{count} hub links predate the owner-link marker, so credential kind is ambiguous. Repair them explicitly on this host — never mark a workspace-invite or guest link as owner.", { count: legacyHubs.length })}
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
                {tr(legacyHubs.length === 1 ? "Copy repair command" : "Copy repair commands")}
              </button>
              <button type="button" onClick={() => void recheckOwnerLinks()} disabled={hubLinksBusy} className={userSyncButtonCls}>
                {hubLinksBusy ? tr("re-checking…") : tr("Re-check")}
              </button>
            </div>
          </div>
        </div>
      )}

      {hostEditorOpen ? (
        <div className="space-y-2" data-testid="user-sync-host-editor">
          <div className="flex items-center justify-between gap-2">
            <div className={userSyncLabelCls}>{tr("Host selection override")}</div>
            {!explicitHostOverride && (
              <button type="button" onClick={() => setHostEditorOpen(false)} className="text-[10px] text-ink-dim underline underline-offset-2 hover:text-ink-primary">
                {tr("Use fleet default")}
              </button>
            )}
          </div>
          {!registryLoaded && !hubDevicesError && <p className="text-[10px] text-ink-dim">{tr("loading owner devices…")}</p>}
          {hubDevicesError && hostDevices.length === 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 px-2.5 py-2 text-[10px] text-danger" role="alert">
              <span className="min-w-0 flex-1 break-words">
                {tr("Host device registry unavailable:")} {hubDevicesError}{tr(". Enabling sync is refused fail-closed.")}
              </span>
              <button type="button" onClick={() => { void hubDevicesSwr.revalidate().catch(() => {}); void hubLinksSwr.revalidate().catch(() => {}); }} className={userSyncButtonCls} data-testid="user-sync-hosts-retry-btn">
                {tr("Retry")}
              </button>
            </div>
          )}
          {registryLoaded && hostRows.length === 0 && (
            <p className="text-[10px] text-ink-dim">
              {tr("No owner-fleet host devices are known. Pair a device first; guest and client devices are never eligible.")}
            </p>
          )}
          {hostRows.length > 0 && (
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
                      {tr("not a paired host")}
                    </span>
                  )}
                </label>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-ink-dim">
          <span>{allHostIds.length ? tr(allHostIds.length === 1 ? "Fleet default: all {count} owner machine." : "Fleet default: all {count} owner machines.", { count: allHostIds.length }) : tr("Fleet topology loads with your devices.")}</span>
          <button type="button" onClick={() => setHostEditorOpen(true)} className="underline underline-offset-2 hover:text-ink-primary" data-testid="user-sync-host-override-btn">
            {tr("Host selection")}
          </button>
        </div>
      )}

      {syncValidation && (syncDirty || hostEditorOpen) && <p className="text-[10px] text-amber-500">{syncValidation}</p>}
      {syncError && <p className="rounded-md border border-danger/50 bg-main px-2.5 py-2 text-[10px] text-danger">{syncError}</p>}
      {syncNote && <p className="text-[10px] text-ink-dim">{syncNote}</p>}

      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] text-ink-dim">
          {tr("Current:")} {tr(user?.sync_policy || "local")}{savedSyncHosts.length ? ` · ${savedSyncHosts.length} ${tr(savedSyncHosts.length === 1 ? "host" : "hosts")}` : ""}
        </p>
        <div className="flex items-center gap-2">
          <button type="button" onClick={resetSyncDraft} disabled={!syncDirty || syncBusy} className={userSyncButtonCls}>
            {tr("Reset")}
          </button>
          <button type="button" onClick={() => void saveSync()} disabled={!syncDirty || syncBusy || Boolean(syncValidation)} className={userSyncButtonCls}>
            <Check className="h-3.5 w-3.5" />
            {syncBusy ? tr("saving…") : tr("Save sync policy")}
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

function deviceDisplayName(device: OwnerDeviceRow): string {
  for (const candidate of [device.display_name, device.label, device.host_id, device.device_id]) {
    const clean = (candidate || "").trim();
    if (clean) return clean;
  }
  return tr("device");
}

function canonicalMachineKey(device: OwnerDeviceRow): string {
  return (device.host_id || device.device_id || "").trim();
}

function machineRank(device: OwnerDeviceRow): number {
  return (active(device) ? 8 : 0)
    + (device.is_self ? 4 : 0)
    + (device.is_hub || device.role === "hub" ? 2 : 0)
    + (device.online ? 1 : 0);
}

/** `/v1/devices` is already canonical on new relays. This small merge only
 *  protects the UI from transitional rows that name the same physical host
 *  through multiple credentials; it never fabricates machines. */
function canonicalMachineRows(rows: readonly OwnerDeviceRow[]): OwnerDeviceRow[] {
  const byMachine = new Map<string, OwnerDeviceRow>();
  for (const row of rows) {
    const key = canonicalMachineKey(row) || row.device_id;
    if (!key) continue;
    const prev = byMachine.get(key);
    if (!prev) {
      byMachine.set(key, row);
      continue;
    }
    const primary = machineRank(row) >= machineRank(prev) ? row : prev;
    const secondary = primary === row ? prev : row;
    const credentials = [...new Set([...(secondary.credential_ids || []), ...(primary.credential_ids || []), secondary.device_id, primary.device_id].filter(Boolean))];
    byMachine.set(key, {
      ...secondary,
      ...primary,
      label: primary.label || secondary.label,
      display_name: primary.display_name || secondary.display_name,
      is_hub: primary.is_hub === true || secondary.is_hub === true,
      is_self: primary.is_self === true || secondary.is_self === true,
      online: primary.online ?? secondary.online,
      credential_ids: credentials,
    });
  }
  return [...byMachine.values()];
}

function syncProgressRatio(synced: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(1, synced / total));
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
      <svg width="112" height="112" viewBox={`0 0 ${qr.total} ${qr.total}`} role="img" aria-label={tr(expired ? "Expired device pairing QR code" : "Device pairing QR code")}>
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
  useI18n();
  const ownerFleetKey = devicesOwnerFleetKey(instance.id);
  const workspacesKey = devicesWorkspacesKey(instance.id);
  const hubLinksKey = devicesHubLinksKey(instance.id);
  const hubDevicesKey = devicesHubDevicesKey(instance.id);
  const hubLeasesKey = devicesHubLeasesKey(instance.id);
  const hostInfoKey = devicesHostInfoKey(instance.id);
  const ownerFleetSwr = useSWR<OwnerDeviceFleet>(ownerFleetKey, () => api.listOwnerDeviceFleet(instance, managementOptions), { ttlMs: 15_000, persist: "session" });
  const workspaceRowsSwr = useSWR(workspacesKey, () => api.listWorkspaces(instance, managementOptions), {
    ttlMs: 60_000,
    persist: "session",
    enabled: !workspaces,
  });
  const hubLinksSwr = useSWR(hubLinksKey, () => api.fetchHubLinksState(instance, managementOptions), { ttlMs: 15_000, persist: "session" });
  const hubDevicesSwr = useSWR(hubDevicesKey, () => api.fetchHubDevices(instance, managementOptions), { ttlMs: 15_000, persist: "session" });
  const hubLeasesSwr = useSWR(hubLeasesKey, () => api.fetchHubLeases(instance, managementOptions), { ttlMs: 10_000, persist: "session" });
  const hostInfoSwr = useSWR(hostInfoKey, () => api.fetchHostInfo(instance, managementOptions), { ttlMs: 60_000, persist: "session" });
  const syncStatusSwr = useSyncStatus(instance);
  const devices = ownerFleetSwr.data?.devices ?? [];
  const workspaceRows = workspaces ?? workspaceRowsSwr.data ?? [];
  const hubLinks = hubLinksSwr.data?.links ?? [];
  const hubDevices = hubDevicesSwr.data ?? [];
  const hubLeases = hubLeasesSwr.data ?? [];
  const hostInfo = hostInfoSwr.data ?? null;
  const fleetLoaded = ownerFleetSwr.hasData;
  const loading = ownerFleetSwr.isLoading;
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [transportNote, setTransportNote] = useState("");
  const [pair, setPair] = useState<DevicePairResult | null>(null);
  const [pairDeadline, setPairDeadline] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [connectOpen, setConnectOpen] = useState(false);
  const [renameKey, setRenameKey] = useState("");
  const [renameDraft, setRenameDraft] = useState("");

  const refresh = useCallback(async () => {
    setNote("");
    setTransportNote("");
    const jobs: Promise<unknown>[] = [
      ownerFleetSwr.revalidate(),
      hubLinksSwr.revalidate(),
      hubDevicesSwr.revalidate(),
      hubLeasesSwr.revalidate(),
      hostInfoSwr.revalidate(),
      syncStatusSwr.revalidate(),
    ];
    if (!workspaces) jobs.push(workspaceRowsSwr.revalidate());
    await Promise.allSettled(jobs);
  }, [
    ownerFleetSwr.revalidate,
    hubLinksSwr.revalidate,
    hubDevicesSwr.revalidate,
    hubLeasesSwr.revalidate,
    hostInfoSwr.revalidate,
    syncStatusSwr.revalidate,
    workspaceRowsSwr.revalidate,
    workspaces,
  ]);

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
      await api.patchOwnerDevice(instance, device.host_id || device.device_id, patch, managementOptions);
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

  const beginRename = useCallback((device: OwnerDeviceRow) => {
    setRenameKey(canonicalMachineKey(device) || device.device_id);
    setRenameDraft(deviceDisplayName(device));
    setNote("");
  }, []);

  const cancelRename = useCallback(() => {
    setRenameKey("");
    setRenameDraft("");
  }, []);

  const saveRename = useCallback(async (device: OwnerDeviceRow) => {
    const key = canonicalMachineKey(device) || device.device_id;
    const nextName = renameDraft.trim();
    const currentName = deviceDisplayName(device);
    if (!nextName) {
      setNote(tr("Device name cannot be empty."));
      return;
    }
    if (nextName === currentName) {
      cancelRename();
      return;
    }
    const renameTarget = device.host_id || device.device_id;
    const busyKey = `rename:${key}`;
    if (busy) return;
    setBusy(busyKey);
    setNote("");
    const before = ownerFleetSwr.data;
    if (before) {
      writeSWR<OwnerDeviceFleet>(ownerFleetKey, {
        ...before,
        devices: before.devices.map((row) => (
          (canonicalMachineKey(row) || row.device_id) === key
            ? { ...row, label: nextName, display_name: nextName }
            : row
        )),
      }, { persist: "session" });
    }
    try {
      await api.renameOwnerDevice(instance, renameTarget, nextName, managementOptions);
    } catch (e) {
      if (before) writeSWR(ownerFleetKey, before, { persist: "session" });
      else await ownerFleetSwr.revalidate().catch(() => null);
      setNote(messageOf(e));
      setBusy("");
      return;
    }
    cancelRename();
    onChanged?.();
    try {
      await ownerFleetSwr.revalidate();
    } catch (e) {
      setNote(`Renamed, but refresh failed: ${messageOf(e)}`);
    } finally {
      setBusy("");
    }
  }, [busy, cancelRename, instance, ownerFleetKey, ownerFleetSwr, renameDraft, onChanged]);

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

  const machineRows = useMemo(() => canonicalMachineRows(devices), [devices]);
  const activeDevices = machineRows.filter(active);
  const revokedDevices = machineRows.filter((device) => !active(device));
  const workspaceOptions = useMemo(() => {
    const byId = new Map<string, { id: string; label?: string }>();
    for (const ws of ownerFleetSwr.data?.workspaces || []) {
      if (ws?.id) byId.set(ws.id, { id: ws.id, label: ws.label });
    }
    for (const ws of workspaceRows) {
      if (!ws?.id) continue;
      const prev = byId.get(ws.id);
      byId.set(ws.id, { ...prev, ...ws, label: ws.label || prev?.label });
    }
    return [...byId.values()];
  }, [ownerFleetSwr.data?.workspaces, workspaceRows]);
  const syncStatus = syncStatusSwr.data ?? null;
  const syncPhase = String(syncStatus?.phase || "");
  const syncTotal = Math.max(0, Number(syncStatus?.total_count || 0));
  const syncDone = Math.max(0, Number(syncStatus?.synced_count || 0));
  const syncBannerVisible = syncPhase === "bootstrapping" || syncPhase === "syncing" || syncPhase === "offline" || syncPhase === "error";
  const payload = pair ? pairPayload(pair, instance) : "";
  const pairLink = payload.includes("pair=") ? payload : "";
  const pairHost = hostOrigin(pairLink || payload);
  const pairSecondsLeft = pair && pairDeadline ? Math.max(0, Math.ceil((pairDeadline - nowMs) / 1000)) : 0;
  const pairExpired = Boolean(pair && pairDeadline && pairSecondsLeft <= 0);
  const pairLoopback = Boolean(payload && isLoopbackOrigin(payload));
  const showLoopbackWarning = Boolean(pair && payload && (pair.loopback_only === true || pair.loopback_warning === true || pairLoopback));
  const fetchErrors = [
    ownerFleetSwr.error,
    !workspaces && workspaceRowsSwr.error ? `workspaces: ${workspaceRowsSwr.error}` : "",
    hubLinksSwr.error ? `hub links: ${hubLinksSwr.error}` : "",
    hubDevicesSwr.error ? `paired devices: ${hubDevicesSwr.error}` : "",
    hubLeasesSwr.error ? `leases: ${hubLeasesSwr.error}` : "",
    hostInfoSwr.error ? `host info: ${hostInfoSwr.error}` : "",
  ];
  const errorText = [note, transportNote, ...fetchErrors].filter(Boolean).join(" · ");
  const transportSettled = !hubLinksSwr.isLoading && !hubDevicesSwr.isLoading;
  const visibleTransportDevices = hubDevices.filter((device) => !(hostInfo?.host_id && device.host_id && device.host_id === hostInfo.host_id));
  const guestTransportDevices = visibleTransportDevices.filter((device) => String(device.role || "").toLowerCase() === "ws_member");
  const ownTransportDevices = visibleTransportDevices.filter((device) => String(device.role || "").toLowerCase() !== "ws_member");

  const renderDevice = (device: OwnerDeviceRow) => {
    const revoked = !active(device);
    const key = canonicalMachineKey(device) || device.device_id;
    const name = deviceDisplayName(device);
    const metadataOnly = (device.sync_mode || "full") === "metadata-only";
    const excluded = new Set(device.excluded_workspaces || []);
    const isSelf = device.is_self === true;
    const isHub = device.is_hub === true || device.role === "hub";
    const renaming = renameKey === key;
    const renameBusy = busy === `rename:${key}`;
    const platformText = `${device.platform || ""} ${device.os || ""}`.toLowerCase();
    return (
      <article key={key} data-device-row={device.device_id} data-machine-key={key} data-device-status={device.status || "active"} className="flex flex-col gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {platformText.includes("phone") || platformText.includes("ios") || platformText.includes("android") ? <Smartphone className="h-4 w-4 shrink-0 text-ink-dim" /> : <Laptop className="h-4 w-4 shrink-0 text-ink-dim" />}
          <div className="min-w-0 flex-1">
            {renaming && !revoked ? (
              <form
                className="flex min-w-0 items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveRename(device);
                }}
              >
                <input
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                  autoFocus
                  aria-label={tr("Device name for {name}", { name })}
                  className="min-w-0 flex-1 rounded-md border border-subtle bg-elevated px-2 py-1 text-[12px] text-ink-primary outline-none focus:border-strong"
                />
                <button
                  type="submit"
                  disabled={renameBusy}
                  aria-label={tr("Save device name {name}", { name })}
                  className="inline-flex h-7 items-center rounded-md border border-subtle px-2 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                >
                  {renameBusy ? tr("saving…") : tr("Save")}
                </button>
                <button
                  type="button"
                  onClick={cancelRename}
                  aria-label={tr("Cancel rename {name}", { name })}
                  className="inline-flex h-7 items-center rounded-md px-1.5 text-[10px] text-ink-dim hover:text-ink-primary"
                >
                  {tr("Cancel")}
                </button>
              </form>
            ) : (
              <div className="flex min-w-0 items-center gap-1.5">
                <div className="min-w-0 flex-1 truncate text-[12px] text-ink-primary" data-testid={`device-name-${key}`}>{name}</div>
                {!revoked && (
                  <button
                    type="button"
                    onClick={() => beginRename(device)}
                    aria-label={tr("Rename device {name}", { name })}
                    title={tr("Rename device")}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
          </div>
          {isSelf && <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-primary">{tr("This device")}</span>}
          {isHub && <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-primary">{tr("Hub")}</span>}
          {typeof device.online === "boolean" && (
            <span className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${device.online ? "border-subtle text-ink-primary" : "border-subtle text-ink-dim"}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${device.online ? "bg-accent" : "bg-ink-dim"}`} aria-hidden />
              {tr(device.online ? "Online" : "Offline")}
            </span>
          )}
          {device.os && <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim">{device.os}</span>}
          {revoked && (
            <span className="shrink-0 rounded-md border border-danger px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-danger">
              {tr("revoked")}
            </span>
          )}
          {!revoked && !isSelf && !isHub && (
            <button
              type="button"
              onClick={() => void revoke(device)}
              disabled={busy === device.device_id}
              aria-label={tr("Revoke device {name}", { name })}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-danger px-2 text-[10px] text-danger hover:bg-elevated disabled:opacity-50"
            >
              <ShieldOff className="h-3 w-3" /> {tr("revoke")}
            </button>
          )}
        </div>

        {!revoked && (
          <>
            <label className="flex items-center justify-between gap-3 rounded-md border border-subtle px-2 py-1.5 text-[11px] text-ink-secondary">
              <span>
                <span className="block">{tr("Metadata-only sync")}</span>
                <span className="block text-[10px] text-ink-dim">{tr("Workspace memory and file contents stay off this device.")}</span>
              </span>
              <Switch
                checked={metadataOnly}
                disabled={busy === device.device_id}
                onCheckedChange={(on) => void patchDevice(device, { sync_mode: on ? "metadata-only" : "full" })}
                ariaLabel={tr("Metadata-only sync for {name}", { name })}
              />
            </label>
            {workspaceOptions.length > 0 && (
              <div className="flex flex-col gap-1 rounded-md border border-subtle px-2 py-1.5" data-testid={`device-workspaces-${device.device_id}`}>
                <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("workspaces")}</div>
                {workspaceOptions.map((ws) => {
                  const id = ws.id;
                  const isExcluded = excluded.has(id);
                  return (
                    <label key={id} className="flex min-h-7 items-center justify-between gap-2 text-[11px] text-ink-secondary">
                      <span className="min-w-0 truncate">{ws.label || id}</span>
                      <span className="inline-flex items-center gap-2 text-[10px] text-ink-dim">
                        {tr("Exclude on this device")}
                        <input
                          type="checkbox"
                          checked={isExcluded}
                          disabled={busy === device.device_id}
                          onChange={(e) => toggleWorkspace(device, id, e.target.checked)}
                          aria-label={tr("Exclude {workspace} on {name}", { workspace: ws.label || id, name })}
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
            {tr(deviceBadge(device))}
          </span>
          <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">
            {tr(deviceRoleBadge(device.role))}
          </span>
          <button
            type="button"
            onClick={() => void revokeTransportDevice(device)}
            disabled={busy === key}
            className="shrink-0 rounded-md border border-danger px-2 py-0.5 text-[10px] text-danger hover:bg-elevated disabled:opacity-50"
            aria-label={tr("Revoke transport device {name}", { name: device.label || device.id })}
          >
            {tr("Revoke")}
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
            {tr("lease")} {lease.ws}:{lease.session} {tr("· run")} {lease.run_id || "—"} · {Math.max(0, Math.round(lease.expires_in))}s
          </div>
        ))}
      </article>
    );
  };

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="devices-sync-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold text-ink-primary">{tr("Devices & Sync")}</h3>
          <p className="text-[10px] text-ink-dim">{tr("Machines that sync your private workspaces and memory.")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" onClick={() => void refresh()} aria-label={tr("Refresh devices")} className={surfaceBtnClass}>
            <RefreshCw className="h-3.5 w-3.5" /> {tr("Refresh")}
          </button>
          <button type="button" onClick={() => void mintPair()} disabled={busy === "pair"} data-testid="pair-device-btn" className={surfaceBtnPrimaryClass}>
            <Plus className="h-3.5 w-3.5" /> {tr("Add Device")}
          </button>
          <button type="button" onClick={() => setConnectOpen(true)} data-testid="connect-device-btn" className={surfaceBtnPrimaryClass}>
            <Link2 className="h-3.5 w-3.5" /> {tr("Connect Device")}
          </button>
        </div>
      </div>

      {errorText && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-danger bg-surface/60 px-2.5 py-1.5 text-[11px] text-danger" role="alert">
          <span className="min-w-0 flex-1 break-words">{errorText}</span>
          <button type="button" onClick={() => void refresh()} data-testid="devices-retry-btn" className="rounded-md border border-danger px-2 py-1 text-[10px] text-danger hover:bg-elevated">
            {tr("Retry")}
          </button>
        </div>
      )}
      {loading && <div className="text-[11px] text-ink-dim">{tr("loading devices…")}</div>}

      {syncBannerVisible && (
        <div
          className={`flex flex-col gap-2 rounded-lg border px-3 py-2.5 ${syncPhase === "offline" || syncPhase === "error" ? "border-danger/60 bg-surface/60" : "border-subtle bg-surface/60"}`}
          data-testid="sync-status-banner"
          data-phase={syncPhase}
        >
          <div className="flex min-w-0 items-center gap-2">
            {syncPhase === "offline" || syncPhase === "error" ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-ink-dim" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <div className={`text-[11px] ${syncPhase === "offline" || syncPhase === "error" ? "text-danger" : "text-ink-primary"}`}>
                {syncPhase === "offline" && tr("Sync offline — changes stay local until the hub reconnects.")}
                {syncPhase === "error" && (syncStatus?.user_plane?.error || tr("Sync error — replication needs attention."))}
                {(syncPhase === "bootstrapping" || syncPhase === "syncing") && (
                  syncTotal > 0
                    ? tr("Syncing {done} of {total} workspaces…", { done: Math.min(syncDone, syncTotal), total: syncTotal })
                    : syncPhase === "bootstrapping" ? tr("Bootstrapping workspace sync…") : tr("Syncing workspaces…")
                )}
              </div>
              {syncPhase !== "offline" && syncPhase !== "error" && syncStatus?.user_plane?.pending_ops ? (
                <div className="text-[10px] text-ink-dim">{syncStatus.user_plane.pending_ops} {tr("user-plane ops pending")}</div>
              ) : null}
            </div>
          </div>
          {(syncPhase === "bootstrapping" || syncPhase === "syncing") && syncTotal > 0 && (
            <div className="h-1 overflow-hidden rounded-full bg-hover" aria-hidden>
              <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${Math.round(syncProgressRatio(syncDone, syncTotal) * 100)}%` }} />
            </div>
          )}
        </div>
      )}

      {pair && (
        <div className="flex flex-col gap-2 rounded-lg border border-accent bg-surface/70 p-3" data-testid="owner-device-pair-card" data-expired={pairExpired ? "true" : undefined}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-secondary">{tr("Pair code")}</span>
            <code className="rounded-md border border-subtle px-2 py-1 text-[15px] tracking-[0.2em] text-ink-primary">{pair.code || pair.pair_code || "—"}</code>
            {(pair.code || pair.pair_code) && <CopyButton text={pair.code || pair.pair_code || ""} label={tr("Copy pair code")} borderless />}
            <span className={`text-[10px] ${pairExpired ? "text-danger" : "text-ink-dim"}`} data-testid="owner-device-expiry">
              {pairExpired ? tr("expired") : tr("expires in {seconds}s", { seconds: pairSecondsLeft })}
            </span>
            <button type="button" onClick={() => { setPair(null); setPairDeadline(0); }} className="ml-auto text-[10px] text-ink-dim hover:text-ink-primary">{tr("hide")}</button>
          </div>

          {showLoopbackWarning && (
            <div className="flex flex-col gap-2 rounded-md border border-strong bg-elevated px-3 py-2.5" data-testid="owner-pair-loopback-warning">
              <div className="flex items-center gap-2 text-[11px] font-semibold text-ink-primary">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
                {tr("Local-only pairing link")}
              </div>
              <p className="text-[10px] leading-relaxed text-ink-secondary">
                {tr("This host is bound to localhost only, so another device cannot scan or open this link until Hub mode, a LAN bind, Tailscale, or a public relay URL is enabled. You can still copy the short code for a local connection, or connect this device outward to a reachable hub.")}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => setConnectOpen(true)} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-secondary hover:text-ink-primary">
                  {tr("Connect Device")}
                </button>
                {pairHost && <CopyButton text={pairHost} label={tr("Copy host URL")} borderless />}
              </div>
            </div>
          )}

          {pairHost && (
            <div className="flex items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5">
              <span className="shrink-0 text-[10px] uppercase tracking-wider text-ink-dim">{tr("Host")}</span>
              <code className="min-w-0 flex-1 truncate text-[10px] text-ink-secondary">{pairHost}</code>
              <CopyButton text={pairHost} label={tr("Copy host URL")} borderless />
            </div>
          )}

          <PairQr payload={pairLink || payload} expired={pairExpired} />
          {payload && (
            <div className="flex items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5">
              <div className="min-w-0 flex-1 break-all font-mono text-[10px] text-ink-dim" data-testid="owner-device-qr-payload">{payload}</div>
              <CopyButton text={payload} label={tr("Copy pair link")} borderless />
            </div>
          )}
          {pair.loopback_substituted === true && <p className="text-[10px] text-ink-muted">{tr("Reachable network address selected automatically")}</p>}
          {pairExpired && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger px-2.5 py-2">
              <span className="min-w-0 flex-1 text-[10px] text-danger">{tr("This single-use code expired. Generate a fresh code before pairing.")}</span>
              <button type="button" onClick={() => void mintPair()} disabled={busy === "pair"} data-testid="regenerate-pair-btn" className={surfaceBtnPrimaryClass}>
                {tr("Generate new code")}
              </button>
            </div>
          )}
        </div>
      )}

      <SurfaceSection label={tr("Your devices")} count={activeDevices.length} ariaLabel={tr("Your devices")}>
        {activeDevices.length === 0 ? (
          fleetLoaded && !loading ? (
            <SurfaceEmpty icon={<Laptop className="h-5 w-5" />} title={tr("No active devices")} description={tr("Pair another device to replicate your user plane.")} />
          ) : null
        ) : (
          <div className="flex flex-col gap-2">{activeDevices.map(renderDevice)}</div>
        )}
      </SurfaceSection>

      {revokedDevices.length > 0 && (
        <SurfaceSection label={tr("revoked devices")} count={revokedDevices.length}>
          <div className="flex flex-col gap-2">{revokedDevices.map(renderDevice)}</div>
        </SurfaceSection>
      )}

      <UserSyncPolicySection instance={instance} ownerDevices={machineRows} ownerFleetLoaded={fleetLoaded} localHostLabel={hostInfo?.host_label || ""} />

      {guestTransportDevices.length > 0 && (
        <SurfaceSection label={tr("Workspace guests")} count={guestTransportDevices.length} ariaLabel={tr("Workspace guests")}>
          <div className="flex flex-col gap-2 rounded-lg border border-subtle bg-main/60 p-2" data-testid="transport-guest-devices">
            <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("other users — restricted access")}</div>
            {guestTransportDevices.map(renderTransportDevice)}
          </div>
        </SurfaceSection>
      )}

      <details className="group rounded-lg border border-subtle bg-surface/40" data-testid="connection-diagnostics">
        <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-[11px] text-ink-secondary hover:text-ink-primary">
          <span>
            <span className="block text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("Connection & Diagnostics")}</span>
            <span className="block text-[10px] text-ink-dim">{tr("hub links, transport credentials, raw ids")}</span>
          </span>
          <span className="text-ink-dim transition-transform group-open:rotate-180">⌄</span>
        </summary>
        <div className="flex flex-col gap-2 border-t border-subtle px-3 py-3">
          {hostInfo && (
            <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-2" data-testid="transport-this-host">
              <span className="text-[11px] text-ink-primary">{hostInfo.host_label || hostInfo.host_id || instance.name}</span>
              <span className="ml-2 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">{tr("this relay")}</span>
              <div className="mt-0.5 truncate font-mono text-[10px] text-ink-dim">{hostInfo.host_id || tr("host id unavailable")}</div>
            </div>
          )}

          {machineRows.length > 0 && (
            <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-2" data-testid="canonical-machine-ids">
              <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("canonical machine ids")}</div>
              {machineRows.map((device) => (
                <div key={`ids-${canonicalMachineKey(device) || device.device_id}`} className="mt-1 truncate font-mono text-[10px] text-ink-dim">
                  {deviceDisplayName(device)} {tr("· host")} {device.host_id || "—"} {tr("· device")} {device.device_id}
                  {device.credential_ids?.length ? tr(" · credentials {credentials}", { credentials: device.credential_ids.join(", ") }) : ""}
                </div>
              ))}
            </div>
          )}

          {hubLinks.map((link) => (
            <article key={`hub-link-${link.hub_id}`} data-hub-link-row={link.hub_id} className="flex flex-col gap-1 rounded-lg border border-subtle bg-surface/60 px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">{link.label || link.hub_id}</span>
                <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${linkBadge(link) === "connected" ? "border-accent text-ink-primary" : "border-strong text-ink-muted"}`}>
                  {tr(linkBadge(link))}
                </span>
                <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">{tr("hub")}</span>
                <button
                  type="button"
                  onClick={() => void disconnectLink(link)}
                  disabled={busy === `hub:${link.hub_id}`}
                  className="shrink-0 rounded-md border border-subtle px-2 py-0.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                  aria-label={tr("Disconnect {name}", { name: link.label || link.hub_id })}
                >
                  {tr("Disconnect")}
                </button>
              </div>
              <div className="truncate text-[10px] text-ink-dim">{link.hub_url} {tr("· as")} {link.device_id || "—"}</div>
            </article>
          ))}

          {ownTransportDevices.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("inbound transport credentials")}</div>
              {ownTransportDevices.map(renderTransportDevice)}
            </div>
          )}

          {transportSettled && hubLinks.length === 0 && visibleTransportDevices.length === 0 && (
            <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-2.5 text-[10px] text-ink-dim">
              {tr("No outbound hub links or inbound transport devices are visible on this relay.")}
            </div>
          )}
        </div>
      </details>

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
