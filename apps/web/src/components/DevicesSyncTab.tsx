import { useCallback, useEffect, useMemo, useState } from "react";
import { Laptop, RefreshCw, ShieldOff, Smartphone, Plus } from "lucide-react";
import type { KlankerInstance, WorkspaceRow } from "../types/klanker";
import { api, type DevicePairResult, type OwnerDeviceRow } from "../services/api";
import { CopyButton } from "./CopyButton";
import { Switch } from "./ui/Switch";
import { encodeQrMatrix, qrSvgPath } from "../qr";
import { surfaceBtnClass, surfaceBtnPrimaryClass, SurfaceEmpty, SurfaceSection } from "./SurfaceShell";

function active(device: OwnerDeviceRow): boolean {
  return (device.status || "active").toLowerCase() !== "revoked";
}

function pairPayload(pair: DevicePairResult): string {
  const raw = pair.pair_url || pair.url || "";
  if (!raw) return pair.code || pair.pair_code || "";
  if (raw.startsWith("/") && typeof window !== "undefined") return `${window.location.origin}${raw}`;
  return raw;
}

function PairQr({ payload }: { payload: string }) {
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
    <div className="self-start rounded-md bg-white p-2" data-testid="owner-device-pair-qr">
      <svg width="112" height="112" viewBox={`0 0 ${qr.total} ${qr.total}`} role="img" aria-label="Device pairing QR code">
        <rect width={qr.total} height={qr.total} fill="#ffffff" />
        <path d={qr.d} fill="#000000" />
      </svg>
    </div>
  );
}

/** Owner-fleet Devices & Sync settings. All rows are replicas of the same
 *  authenticated user uid; this is not the legacy hub/guest device surface. */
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
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [pair, setPair] = useState<DevicePairResult | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setNote("");
    try {
      const fleet = await api.listOwnerDeviceFleet(instance);
      setUid(fleet.uid);
      setDevices(fleet.devices);
      if (!workspaces) {
        try {
          setWorkspaceRows(await api.listWorkspaces(instance));
        } catch {
          setWorkspaceRows([]);
        }
      }
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [instance, workspaces]);

  useEffect(() => {
    if (workspaces) setWorkspaceRows(workspaces);
  }, [workspaces]);
  useEffect(() => { void refresh(); }, [refresh]);

  const mintPair = useCallback(async () => {
    if (busy) return;
    setBusy("pair");
    setNote("");
    try {
      setPair(await api.pairOwnerDevice(instance, 60));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance]);

  const patchDevice = useCallback(async (device: OwnerDeviceRow, patch: { sync_mode?: string; excluded_workspaces?: string[] }) => {
    if (busy) return;
    setBusy(device.device_id);
    setNote("");
    try {
      await api.patchOwnerDeviceSyncConfig(instance, device.device_id, patch);
      await refresh();
      onChanged?.();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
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
      await api.revokeOwnerDevice(instance, device.device_id);
      await refresh();
      onChanged?.();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }, [busy, instance, refresh, onChanged]);

  const activeDevices = devices.filter(active);
  const revokedDevices = devices.filter((device) => !active(device));
  const payload = pair ? pairPayload(pair) : "";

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

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="devices-sync-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold text-ink-primary">Devices & Sync</h3>
          <p className="text-[10px] text-ink-dim">Connected replicas of your authenticated user{uid ? ` (${uid})` : ""}.</p>
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={() => void refresh()} aria-label="Refresh devices" className={surfaceBtnClass}>
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
          <button type="button" onClick={() => void mintPair()} disabled={busy === "pair"} data-testid="pair-device-btn" className={surfaceBtnPrimaryClass}>
            <Plus className="h-3.5 w-3.5" /> Add Device
          </button>
        </div>
      </div>

      {note && <div className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500" role="alert">{note}</div>}
      {loading && <div className="text-[11px] text-ink-dim">loading devices…</div>}

      {pair && (
        <div className="flex flex-col gap-2 rounded-lg border border-accent bg-surface/70 p-3" data-testid="owner-device-pair-card">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-secondary">Pair code</span>
            <code className="rounded-md border border-subtle px-2 py-1 text-[15px] tracking-[0.2em] text-ink-primary">{pair.code || pair.pair_code || "—"}</code>
            {(pair.code || pair.pair_code) && <CopyButton text={pair.code || pair.pair_code || ""} label="Copy pair code" borderless />}
            {pair.expires_in ? <span className="text-[10px] text-ink-dim">expires in {pair.expires_in}s</span> : null}
            <button type="button" onClick={() => setPair(null)} className="ml-auto text-[10px] text-ink-dim hover:text-ink-primary">hide</button>
          </div>
          <PairQr payload={payload} />
          {payload && <div className="break-all font-mono text-[10px] text-ink-dim" data-testid="owner-device-qr-payload">{payload}</div>}
        </div>
      )}

      <SurfaceSection label={`replicas of ${uid || "authenticated user"}`} count={activeDevices.length}>
        {activeDevices.length === 0 ? (
          <SurfaceEmpty icon={<Laptop className="h-5 w-5" />} title="No active devices" description="Pair another device to replicate your user plane." />
        ) : (
          <div className="flex flex-col gap-2">{activeDevices.map(renderDevice)}</div>
        )}
      </SurfaceSection>

      {revokedDevices.length > 0 && (
        <SurfaceSection label="revoked devices" count={revokedDevices.length}>
          <div className="flex flex-col gap-2">{revokedDevices.map(renderDevice)}</div>
        </SurfaceSection>
      )}
    </div>
  );
}

export default DevicesSyncTab;
