import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../services/api";
import type { KlankerInstance } from "../types/klanker";
import { builtinPluginsForMode } from "./builtin";
import { PluginHost } from "./host";
import type { LoadedPlugin } from "./types";

const LS_RIBBON_ORDER = "klanker.plugins.ribbonOrder";
const LS_PINNED_PLUGINS = "klanker.plugins.pinned";
const LS_OVERLAY_POS = "klanker.plugins.overlayPos";

/** Developer chrome gate. Probe and other shell diagnostics stay available
 *  for tests/operators who explicitly opt in, never in normal user chrome. */
export function klankerDebugMode(): boolean {
  try {
    return localStorage.getItem("klanker.debug") === "1";
  } catch {
    return false;
  }
}

export function loadRibbonOrder(instId: string, ws: string): string[] {
  try {
    const raw = localStorage.getItem(`${LS_RIBBON_ORDER}.${instId}.${ws}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}

export function saveRibbonOrder(instId: string, ws: string, order: string[]): void {
  try { localStorage.setItem(`${LS_RIBBON_ORDER}.${instId}.${ws}`, JSON.stringify(order)); } catch {}
}

/** Pinned navigation contribution keys (`pluginId:contributionId`). Their
 *  display order deliberately remains the shared ribbon order — pinning is a
 *  set, `saveRibbonOrder` is the single ordering write path. */
export function loadPinnedPlugins(instId: string, ws: string): string[] {
  try {
    const raw = localStorage.getItem(`${LS_PINNED_PLUGINS}.${instId}.${ws}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const key of parsed) {
      if (typeof key === "string" && key && !out.includes(key)) out.push(key);
    }
    return out;
  } catch { return []; }
}

export function savePinnedPlugins(instId: string, ws: string, keys: string[]): void {
  const deduped: string[] = [];
  for (const key of keys) {
    if (typeof key === "string" && key && !deduped.includes(key)) deduped.push(key);
  }
  try { localStorage.setItem(`${LS_PINNED_PLUGINS}.${instId}.${ws}`, JSON.stringify(deduped)); } catch {}
}

export function loadOverlayPos(instId: string, ws: string): Record<string, { x: number; y: number }> {
  try {
    const raw = localStorage.getItem(`${LS_OVERLAY_POS}.${instId}.${ws}`);
    const parsed = raw ? (JSON.parse(raw) as Record<string, { x: number; y: number }>) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}

export function saveOverlayPos(instId: string, ws: string, pos: Record<string, { x: number; y: number }>): void {
  try { localStorage.setItem(`${LS_OVERLAY_POS}.${instId}.${ws}`, JSON.stringify(pos)); } catch {}
}

/** A plugin that did not change stays the same object, so its open window is
 *  not loaded again when the table is. */
export function keepUnchanged(prev: LoadedPlugin[], next: LoadedPlugin[]): LoadedPlugin[] {
  return next.map((row) => prev.find((old) => old.row.id === row.row.id && JSON.stringify(old) === JSON.stringify(row)) ?? row);
}

/** Loads the workspace plugin table (builtins + ws-installed enabled rows)
 *  and keeps it fresh off the `plugin` stream topic. Exposes the host plus
 *  contribution views for the shell to mount. */
export function usePlugins(inst: KlankerInstance | null, workspaceId: string) {
  const [plugins, setPlugins] = useState<LoadedPlugin[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const hostRef = useRef<PluginHost | null>(null);

  const host = useMemo(() => {
    if (!inst || !workspaceId) return null;
    hostRef.current = new PluginHost(inst, workspaceId);
    return hostRef.current;
  }, [inst, workspaceId]);

  const debugMode = klankerDebugMode();
  const builtinPlugins = useMemo(() => builtinPluginsForMode(debugMode), [debugMode]);

  useEffect(() => {
    if (!host) { setPlugins([]); return; }
    let cancelled = false;
    void host.load(builtinPlugins).then((rows) => {
      if (!cancelled) setPlugins((prev) => keepUnchanged(prev, rows));
    });
    return () => { cancelled = true; };
  }, [host, reloadTick, builtinPlugins]);

  // Hot reload off the plugin stream topic — install/enable/disable deltas
  // repull the table (baseline replace, never a client-side patch attempt).
  useEffect(() => {
    if (!inst || !workspaceId) return;
    const ctrl = new AbortController();
    void api
      .abiStream(inst, ["plugin"], () => setReloadTick((n) => n + 1), { signal: ctrl.signal })
      .catch(() => {});
    return () => ctrl.abort();
  }, [inst, workspaceId]);

  const contributions = useMemo(() => {
    if (!host) return { ribbon: [], nav: [], tabs: [], overlays: [] };
    return {
      ribbon: host.ribbonEntries(plugins),
      nav: host.navEntries(plugins),
      tabs: host.tabs(plugins),
      overlays: host.overlays(plugins),
    };
  }, [host, plugins]);

  return { host, plugins, ...contributions };
}
