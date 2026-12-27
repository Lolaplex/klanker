import { useEffect, useRef, useSyncExternalStore } from "react";

export type ConnectionState = "online" | "device_offline" | "relay_starting" | "relay_unreachable";

export interface ConnectionStatusLike {
  state?: string;
  detail?: string;
}

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : value instanceof Error ? value.message.toLowerCase() : "";

export function isRelayStartingError(message: unknown): boolean {
  const text = lower(message);
  return text.includes("backend_starting")
    || text.includes("starting:true")
    || text.includes("starting: true")
    || text.includes("serve warming")
    || /\b503\b/.test(text) && text.includes("starting");
}

export function isNetworkReachabilityError(message: unknown): boolean {
  const text = lower(message);
  return text.includes("failed to fetch")
    || text.includes("fetch failed")
    || text.includes("networkerror")
    || text.includes("network error")
    || text.includes("load failed")
    || text.includes("err_connection")
    || text.includes("unreachable")
    || text.includes("timed out")
    || text.includes("timeout");
}

/** Honest four-way connection model. Unknown/booting health is deliberately
 *  online-quiet; only measured reachability failures or warming states show. */
export function resolveConnectionState(input: {
  deviceOnline: boolean;
  status?: ConnectionStatusLike | null;
  error?: unknown;
}): ConnectionState {
  if (!input.deviceOnline) return "device_offline";
  const state = lower(input.status?.state);
  const detail = lower(input.status?.detail);
  if (state === "starting" || state === "warming" || isRelayStartingError(input.error)) return "relay_starting";
  if (isNetworkReachabilityError(input.error) || isNetworkReachabilityError(detail)) return "relay_unreachable";
  if (state === "lost" || state === "stopped" || state === "not_found" || state === "port_busy") return "relay_unreachable";
  return "online";
}

export function deviceOnlineNow(): boolean {
  try {
    return typeof navigator === "undefined" || navigator.onLine !== false;
  } catch {
    return true;
  }
}

export function subscribeDeviceOnline(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}

/** Browser online/offline source plus a reconnect edge callback. The initial
 *  online paint never counts as a reconnect; offline → online does. */
export function useReconnectRefresh(onReconnect: () => void): boolean {
  const online = useSyncExternalStore(subscribeDeviceOnline, deviceOnlineNow, () => true);
  const callbackRef = useRef(onReconnect);
  callbackRef.current = onReconnect;
  const wasOffline = useRef(!online);
  useEffect(() => {
    if (!online) {
      wasOffline.current = true;
      return;
    }
    if (!wasOffline.current) return;
    wasOffline.current = false;
    callbackRef.current();
  }, [online]);
  return online;
}

export const OFFLINE_META_KEY = "klanker_offline_meta_v1";

export interface OfflineWorkspaceMeta {
  id: string;
  label?: string;
}

export interface OfflineKlankerMeta {
  id: string;
  name?: string;
}

export interface OfflineMetadataV1 {
  v: 1;
  workspaces: OfflineWorkspaceMeta[];
  klankers: Record<string, OfflineKlankerMeta[]>;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const cleanText = (value: unknown, max = 160): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

/** Whitelist projection. Keys are picked one by one so secrets, workdirs,
 *  message previews, tokens, and future workspace fields cannot leak into the
 *  offline cache even when the caller passes a wider row. */
export function sanitizeOfflineMetadata(
  workspaces: Array<{ id?: unknown; label?: unknown }>,
  klankersByWorkspace: Record<string, Array<{ id?: unknown; name?: unknown }> | undefined>,
): OfflineMetadataV1 {
  const wsRows: OfflineWorkspaceMeta[] = [];
  const seen = new Set<string>();
  for (const row of workspaces.slice(0, 50)) {
    const id = cleanText(row?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = cleanText(row?.label, 120);
    wsRows.push(label ? { id, label } : { id });
  }
  const klankers: Record<string, OfflineKlankerMeta[]> = {};
  for (const ws of seen) {
    const rows = (klankersByWorkspace[ws] || []).slice(0, 100)
      .map((row) => {
        const id = cleanText(row?.id);
        const name = cleanText(row?.name, 120);
        return id ? (name ? { id, name } : { id }) : null;
      })
      .filter((row): row is OfflineKlankerMeta => Boolean(row));
    if (rows.length) klankers[ws] = rows;
  }
  return { v: 1, workspaces: wsRows, klankers };
}

function storageOrNull(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function writeOfflineMetadata(
  workspaces: Array<{ id?: unknown; label?: unknown }>,
  klankersByWorkspace: Record<string, Array<{ id?: unknown; name?: unknown }> | undefined>,
  storage?: StorageLike,
): OfflineMetadataV1 {
  const meta = sanitizeOfflineMetadata(workspaces, klankersByWorkspace);
  const target = storageOrNull(storage);
  if (!target) return meta;
  try {
    if (meta.workspaces.length) target.setItem(OFFLINE_META_KEY, JSON.stringify(meta));
    else target.removeItem(OFFLINE_META_KEY);
  } catch {}
  return meta;
}

export function readOfflineMetadata(storage?: StorageLike): OfflineMetadataV1 | null {
  const target = storageOrNull(storage);
  if (!target) return null;
  try {
    const parsed = JSON.parse(target.getItem(OFFLINE_META_KEY) || "null") as {
      v?: unknown;
      workspaces?: Array<{ id?: unknown; label?: unknown }>;
      klankers?: Record<string, Array<{ id?: unknown; name?: unknown }> | undefined>;
    } | null;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.workspaces)) return null;
    const meta = sanitizeOfflineMetadata(parsed.workspaces, parsed.klankers || {});
    return meta.workspaces.length ? meta : null;
  } catch {
    return null;
  }
}

export const AUTO_RESTART_AFTER_MS = 30_000;

/** Restart a broken local host once by itself, never while a turn runs. If it
 *  does not recover, the banner with the manual button stays. */
export function useAutoRestart(input: {
  broken: boolean;
  busy: boolean;
  restart: () => Promise<unknown> | unknown;
  afterMs?: number;
}): void {
  const { broken, busy, afterMs = AUTO_RESTART_AFTER_MS } = input;
  const tried = useRef(false);
  const restart = useRef(input.restart);
  restart.current = input.restart;
  useEffect(() => {
    if (!broken) {
      tried.current = false;
      return;
    }
    if (busy || tried.current) return;
    const timer = window.setTimeout(() => {
      tried.current = true;
      void restart.current();
    }, afterMs);
    return () => window.clearTimeout(timer);
  }, [broken, busy, afterMs]);
}
