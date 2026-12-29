import { useCallback, useMemo, useState } from "react";
import { AlertTriangle, Laptop, Link2, Pencil, RefreshCw, Server, Smartphone, Trash2, Unlink } from "lucide-react";
import type { HubDevice, HubLink, KlankerInstance, WorkspaceRow } from "../types/klanker";
import {
  api,
  MANAGEMENT_REQUEST_TIMEOUT_MS,
  type OwnerDeviceFleet,
  type OwnerDeviceRow,
} from "../services/api";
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
  useSWR,
  writeSWR,
} from "../hooks/useSWR";
import { useSyncStatus } from "../hooks/useSyncStatus";
import { dialogs } from "../services/dialogs";
import { t as tr, useI18n } from "../i18n";

const managementOptions = { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS };

function active(device: OwnerDeviceRow): boolean {
  return (device.status || "active").toLowerCase() !== "revoked";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/** One row per workspace, one column per device. A tick means: kept there. */
function SyncTable({ devices, workspaces, busy, onWorkspace, onContents }: {
  devices: OwnerDeviceRow[];
  workspaces: { id: string; label?: string }[];
  busy: boolean;
  onWorkspace: (device: OwnerDeviceRow, workspace: string, exclude: boolean) => void;
  onContents: (device: OwnerDeviceRow, on: boolean) => void;
}) {
  const cell = (device: OwnerDeviceRow, label: string, on: boolean, set: (on: boolean) => void) => (
    <td key={canonicalMachineKey(device)} className="p-0 text-center">
      <label className="flex min-h-11 cursor-pointer items-center justify-center hover:bg-hover md:min-h-9">
        <input
          type="checkbox"
          className="h-4 w-4 accent-current"
          checked={on}
          disabled={busy}
          onChange={(e) => set(e.target.checked)}
          aria-label={tr("{what} on {name}", { what: label, name: deviceDisplayName(device) })}
        />
      </label>
    </td>
  );
  const contents = tr("Files and memory");
  const head = "sticky left-0 z-10 max-w-40 truncate bg-surface px-3 text-left font-normal text-ink-secondary";
  return (
    <div className="overflow-x-auto rounded-lg border border-subtle bg-surface" data-testid="sync-table">
      <table className="w-full border-collapse text-[11px]">
        <thead>
          <tr className="border-b border-subtle">
            <th className={head} scope="col">{tr("Workspace")}</th>
            {devices.map((device) => (
              <th key={canonicalMachineKey(device)} scope="col" title={deviceDisplayName(device)} className="max-w-28 truncate px-2 py-2 font-normal text-ink-primary">
                {deviceDisplayName(device)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {workspaces.map((ws) => (
            <tr key={ws.id} className="border-b border-subtle last:border-b-0">
              <th className={head} scope="row" title={ws.label || ws.id}>{ws.label || ws.id}</th>
              {devices.map((device) => cell(device, ws.label || ws.id, !(device.excluded_workspaces || []).includes(ws.id), (on) => onWorkspace(device, ws.id, !on)))}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-strong">
            <th className={head} scope="row">{contents}</th>
            {devices.map((device) => cell(device, contents, device.sync_mode !== "metadata-only", (on) => onContents(device, on)))}
          </tr>
        </tfoot>
      </table>
      <p className="sticky left-0 border-t border-subtle px-3 py-2 text-[10px] text-ink-dim">
        {tr("Without files and memory a device gets only the list of chats and workspaces.")}
      </p>
    </div>
  );
}

/** Owner-fleet Devices & Sync settings plus the hub-link/transport credential
 *  visibility that used to live in the legacy ops-remotes drawer. */
export function DevicesSyncTab({
  instance,
  workspaces,
  onChanged,
  onEnableLan,
}: {
  instance: KlankerInstance;
  workspaces?: WorkspaceRow[];
  onChanged?: () => void;
  onEnableLan?: () => Promise<void>;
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
    if (!(await dialogs.confirm(tr("Remove {name}? It gets nothing any more and cannot control anything here.", { name: deviceDisplayName(device) }), { danger: true }))) return;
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

  const disconnectDevice = useCallback(async (device: OwnerDeviceRow) => {
    const targetId = device.is_self ? "self" : (device.host_id || device.device_id);
    const key = `disconnect:${targetId}`;
    if (busy) return;
    const prompt = device.is_self
      ? tr("Disconnect this device from its hub? You can reconnect afterwards.")
      : tr("Disconnect from {name}? You can reconnect afterwards.", { name: deviceDisplayName(device) });
    if (!(await dialogs.confirm(prompt, { danger: true }))) return;
    setBusy(key);
    setNote("");
    try {
      await api.disconnectOwnerDevice(instance, targetId, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      const msg = messageOf(e);
      if (/\b404\b|unknown/i.test(msg)) {
        await refresh();
        onChanged?.();
      } else {
        setNote(msg);
      }
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const makeHub = useCallback(async (device: OwnerDeviceRow) => {
    const targetId = device.is_self ? "self" : (device.host_id || device.device_id);
    const key = `hub-switch:${targetId}`;
    if (busy) return;
    const name = deviceDisplayName(device);
    if (!(await dialogs.confirm(tr("Switch hub to {name}? All devices will sync through it.", { name })))) return;
    setBusy(key);
    setNote("");
    try {
      const res = await api.makeDeviceHub(instance, targetId, undefined, managementOptions);
      if (!res.ok) {
        setNote(res.error || tr("Hub switch failed."));
        return;
      }
      if (res.pending) {
        setNote(tr("Hub switch requested — waiting for {name} to connect.", { name }));
      }
      await refresh();
      onChanged?.();
    } catch (e) {
      setNote(messageOf(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const deleteRevoked = useCallback(async (device: OwnerDeviceRow) => {
    if (busy) return;
    const name = deviceDisplayName(device);
    if (!(await dialogs.confirm(tr("Permanently remove revoked device \"{name}\" from this list?", { name }), { danger: true }))) return;
    setBusy(device.device_id);
    setNote("");
    try {
      await api.deleteOwnerDevice(instance, device.host_id || device.device_id, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      const msg = messageOf(e);
      if (/\b404\b|unknown device/i.test(msg)) {
        await refresh();
        onChanged?.();
      } else {
        setNote(msg);
      }
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const disconnectLink = useCallback(async (link: HubLink) => {
    const key = `hub:${link.hub_id}`;
    if (busy) return;
    if (!(await dialogs.confirm(tr("Disconnect from {name}?", { name: link.label || link.hub_id }), { danger: true }))) return;
    setBusy(key);
    setTransportNote("");
    try {
      await api.disconnectHub(link.hub_id, instance, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      const msg = messageOf(e);
      if (/\b404\b|unknown hub/i.test(msg)) {
        await refresh();
        onChanged?.();
      } else {
        setTransportNote(msg);
      }
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const revokeTransportDevice = useCallback(async (device: HubDevice) => {
    const key = `transport:${device.id}`;
    if (busy) return;
    if (!(await dialogs.confirm(tr("Remove {name}? It gets nothing any more and cannot control anything here.", { name: device.label || device.id }), { danger: true }))) return;
    setBusy(key);
    setTransportNote("");
    try {
      await api.revokeHubDevice(device.id, instance, managementOptions);
      await refresh();
      onChanged?.();
    } catch (e) {
      const msg = messageOf(e);
      if (/\b404\b|unknown/i.test(msg)) {
        await refresh();
        onChanged?.();
      } else {
        setTransportNote(msg);
      }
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
  const opsTotal = Math.max(0, Number(syncStatus?.ops_total || 0));
  const opsDone = Math.max(0, Number(syncStatus?.ops_done || 0));
  const opsPending = Math.max(0, Number(syncStatus?.ops_pending ?? syncStatus?.user_plane?.pending_ops ?? 0));
  const hasSyncTarget = (syncStatus?.total_count || 0) > 0 || (syncStatus?.user_plane?.pending_ops || 0) > 0 || (syncStatus?.ops_pending || 0) > 0;
  // Never-configured single-device setups must stay calm: no red/amber sync
  // alarms, no pending-ops warnings — just a neutral local-only line.
  const localOnly = syncPhase === "local" || (activeDevices.length <= 1 && hubLinks.length === 0);
  const transportError = Boolean((syncStatus?.user_plane?.error || "").trim());
  // A stalled phase without a transport error is a quiet info line, not an alarm.
  const stalledAlert = syncPhase === "stalled" && transportError;
  const syncBannerVisible = localOnly
    ? true
    : syncPhase === "bootstrapping" || syncPhase === "syncing" || syncPhase === "stalled" || syncPhase === "error" || (syncPhase === "offline" && hasSyncTarget);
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
  // Access that belongs to a device of the list is removed there, not here.
  const listedIds = new Set(activeDevices.flatMap((device) => [device.host_id, device.device_id, ...(device.credential_ids || [])]).filter(Boolean));
  const otherAccess = visibleTransportDevices.filter((device) => (
    String(device.role || "").toLowerCase() !== "ws_member" && !listedIds.has(device.id) && !listedIds.has(device.host_id || "")
  ));

  const hasRemoteHubRow = activeDevices.some((d) => !d.is_self && (d.is_hub === true || d.role === "hub"));
  const canManageTopology = activeDevices.length > 1 || hubLinks.length > 0;

  const renderDevice = (device: OwnerDeviceRow) => {
    const revoked = !active(device);
    const key = canonicalMachineKey(device) || device.device_id;
    const name = deviceDisplayName(device);
    const isSelf = device.is_self === true;
    const isHub = device.is_hub === true || device.role === "hub";
    const isServer = device.is_server === true || device.host_kind === "server";
    const renaming = renameKey === key;
    const renameBusy = busy === `rename:${key}`;
    const hubBusy = busy === `hub-switch:${isSelf ? "self" : (device.host_id || device.device_id)}`;
    const disconnectBusy = busy === `disconnect:${isSelf ? "self" : (device.host_id || device.device_id)}`;
    const platformText = `${device.platform || ""} ${device.os || ""}`.toLowerCase();
    const showMakeHub = !revoked && !isHub && canManageTopology;
    const showDisconnect = !revoked && ((isHub && !isSelf) || (isSelf && hubLinks.length > 0 && !hasRemoteHubRow));
    return (
      <article key={key} data-device-row={device.device_id} data-machine-key={key} data-device-status={device.status || "active"} className="border-b border-subtle px-3 py-2 last:border-b-0">
        <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-2">
          {isServer
            ? <Server className="h-4 w-4 shrink-0 text-ink-dim" />
            : platformText.includes("phone") || platformText.includes("ios") || platformText.includes("android")
              ? <Smartphone className="h-4 w-4 shrink-0 text-ink-dim" />
              : <Laptop className="h-4 w-4 shrink-0 text-ink-dim" />}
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
                <div className="min-w-0 truncate text-[12px] text-ink-primary" data-testid={`device-name-${key}`}>{name}</div>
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
          {isServer && <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-secondary">{tr("Server")}</span>}
          {isHub && <span className="shrink-0 rounded-full border border-accent/70 px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-primary">{tr("Hub")}</span>}
          {!revoked && typeof device.online === "boolean" && (
            <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-ink-dim">
              <span className={`h-1.5 w-1.5 rounded-full ${device.online ? "bg-accent" : "border border-ink-dim"}`} aria-hidden />
              {tr(device.online ? "Online" : "Offline")}
            </span>
          )}
          {device.os && <span className="hidden shrink-0 text-[10px] text-ink-dim sm:inline">{device.os}</span>}
          {showMakeHub && (
            <button
              type="button"
              onClick={() => void makeHub(device)}
              disabled={busy !== ""}
              data-testid={`make-hub-${key}`}
              aria-label={tr("Make {name} the hub", { name })}
              className="inline-flex h-7 shrink-0 items-center rounded-md border border-subtle px-2 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
            >
              {hubBusy ? tr("Switching…") : tr("Make hub")}
            </button>
          )}
          {showDisconnect && (
            <button
              type="button"
              onClick={() => void disconnectDevice(device)}
              disabled={busy !== ""}
              data-testid={`disconnect-device-${key}`}
              aria-label={tr("Disconnect {name}", { name })}
              title={tr("Disconnect")}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary hover:border-danger hover:text-danger disabled:opacity-50"
            >
              <Unlink className="h-3 w-3" />
              {disconnectBusy ? tr("Disconnecting…") : tr("Disconnect")}
            </button>
          )}
          {revoked && (
            <span className="shrink-0 rounded-full bg-danger/10 px-2 py-0.5 text-[10px] text-danger/80">
              {tr("revoked")}
            </span>
          )}
          {revoked && (
            <button
              type="button"
              onClick={() => void deleteRevoked(device)}
              disabled={busy === device.device_id}
              data-testid={`delete-revoked-device-${device.device_id}`}
              aria-label={tr("Delete revoked device {name}", { name })}
              title={tr("Delete revoked device")}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-danger px-2 text-[10px] text-danger hover:bg-elevated disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" />
              {tr("Delete")}
            </button>
          )}
          {!revoked && !isSelf && !isHub && (
            <button
              type="button"
              onClick={() => void revoke(device)}
              disabled={busy === device.device_id}
              aria-label={tr("Revoke device {name}", { name })}
              title={tr("Disconnect")}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary hover:border-danger hover:text-danger disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" />
              {tr("Disconnect")}
            </button>
          )}
        </div>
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
          <button type="button" onClick={() => setConnectOpen(true)} data-testid="connect-device-btn" className={surfaceBtnPrimaryClass}>
            <Link2 className="h-3.5 w-3.5" /> {tr("Connect device")}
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

      {syncBannerVisible && localOnly && (
        <div
          className="flex items-center gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2.5"
          data-testid="sync-status-banner"
          data-phase={syncPhase || "local"}
        >
          <div className="min-w-0 flex-1 text-[11px] text-ink-dim">{tr("Local only — pair another device to enable sync")}</div>
        </div>
      )}
      {syncBannerVisible && !localOnly && (
        <div
          className={`flex flex-col gap-2 rounded-lg border px-3 py-2.5 ${syncPhase === "offline" || syncPhase === "error" ? "border-danger/60 bg-surface/60" : stalledAlert ? "border-amber-500/50 bg-surface/60" : "border-subtle bg-surface/60"}`}
          data-testid="sync-status-banner"
          data-phase={syncPhase}
        >
          <div className="flex min-w-0 items-center gap-2">
            {syncPhase === "offline" || syncPhase === "error" ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />
            ) : stalledAlert ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
            ) : syncPhase === "stalled" ? (
              <RefreshCw className="h-3.5 w-3.5 shrink-0 text-ink-dim" aria-hidden />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-ink-dim" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <div className={`text-[11px] ${syncPhase === "offline" || syncPhase === "error" ? "text-danger" : stalledAlert ? "text-amber-500" : syncPhase === "stalled" ? "text-ink-dim" : "text-ink-primary"}`}>
                {syncPhase === "offline" && tr("Not connected. Changes stay here and are sent later.")}
                {syncPhase === "error" && (syncStatus?.user_plane?.error || tr("Sync error — replication needs attention."))}
                {syncPhase === "stalled" && (syncStatus?.user_plane?.error || tr("Sync stalled — waiting for acknowledgement"))}
                {(syncPhase === "bootstrapping" || syncPhase === "syncing") && (
                  syncTotal > 0 && syncDone < syncTotal
                    ? tr("Syncing {done} of {total} workspaces…", { done: Math.min(syncDone, syncTotal), total: syncTotal })
                    : syncTotal > 0 && syncDone >= syncTotal && opsPending > 0
                      ? tr("Syncing user data…")
                      : syncPhase === "bootstrapping" ? tr("Bootstrapping workspace sync…") : tr("Syncing workspaces…")
                )}
              </div>
              {syncPhase !== "offline" && syncPhase !== "error" && syncStatus?.user_plane?.pending_ops ? (
                <div className="text-[10px] text-ink-dim">{syncStatus.user_plane.pending_ops} {tr("user-plane ops pending")}</div>
              ) : null}
            </div>
          </div>
          {(syncPhase === "bootstrapping" || syncPhase === "syncing") && ((syncTotal > 0 && syncDone < syncTotal) || opsTotal > 0) && (
            <div className="h-1 overflow-hidden rounded-full bg-hover" aria-hidden>
              <div
                className="h-full rounded-full bg-accent transition-all"
                style={{
                  width: `${opsTotal > 0
                    ? Math.max(4, Math.min(100, Math.round((opsDone / opsTotal) * 100)))
                    : Math.round(syncProgressRatio(syncDone, syncTotal) * 100)}%`,
                }}
              />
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
          <div className="rounded-lg border border-subtle bg-surface/60">{activeDevices.map(renderDevice)}</div>
        )}
      </SurfaceSection>

      {activeDevices.length > 1 && (
        <SurfaceSection label={tr("What each device gets")}>
          <SyncTable
            devices={activeDevices}
            workspaces={workspaceOptions}
            busy={busy !== ""}
            onWorkspace={toggleWorkspace}
            onContents={(device, on) => void patchDevice(device, { sync_mode: on ? "full" : "metadata-only" })}
          />
        </SurfaceSection>
      )}

      {guestTransportDevices.length > 0 && (
        <SurfaceSection label={tr("Workspace guests")} count={guestTransportDevices.length} ariaLabel={tr("Workspace guests")}>
          <div className="flex flex-col gap-2 rounded-lg border border-subtle bg-main/60 p-2" data-testid="transport-guest-devices">
            <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("other users — restricted access")}</div>
            {guestTransportDevices.map(renderTransportDevice)}
          </div>
        </SurfaceSection>
      )}

      {revokedDevices.length > 0 && (
        <details className="group rounded-lg border border-subtle bg-surface/40" data-testid="revoked-devices">
          <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between px-3 text-[11px] text-ink-dim hover:text-ink-primary">
            {tr("Removed devices")} ({revokedDevices.length}) <span className="transition-transform group-open:rotate-180">⌄</span>
          </summary>
          <div className="border-t border-subtle">{revokedDevices.map(renderDevice)}</div>
        </details>
      )}

      <details className="group rounded-lg border border-subtle bg-surface/40" data-testid="connection-diagnostics">
        <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-[11px] text-ink-secondary hover:text-ink-primary">
          <span>
            <span className="block text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("Connection & Diagnostics")}</span>
            <span className="block text-[10px] text-ink-dim">{tr("Connections and ids, for troubleshooting")}</span>
          </span>
          <span className="text-ink-dim transition-transform group-open:rotate-180">⌄</span>
        </summary>
        <div className="flex flex-col gap-2 border-t border-subtle px-3 py-3">
          {activeDevices.length > 0 && (
            <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-2" data-testid="canonical-machine-ids">
              <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("Ids")}</div>
              {activeDevices.map((device) => (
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

          {otherAccess.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("Other access")}</div>
              {otherAccess.map(renderTransportDevice)}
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
          onClose={() => setConnectOpen(false)}
          onConnected={() => {
            void refresh();
            onChanged?.();
          }}
          onEnableLan={onEnableLan}
        />
      )}
    </div>
  );
}

export default DevicesSyncTab;
