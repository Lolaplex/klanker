import { AbiError, api, pluginFilesBase, type AbiStreamFrame } from "../services/api";
import type { KlankerInstance } from "../types/klanker";
import { activeLang, t } from "../i18n";
import { createBridge, type PluginBridge } from "./bridge";
import {
  renderKind,
  validateManifest,
  type LoadedPlugin,
  type PluginRow,
} from "./types";

/** One mounted plugin surface: AbortController + LIFO disposer stack. Every
 *  registration (DOM node, stylesheet, listener, stream, RPC) returns a
 *  disposer owned here — teardown is atomic and total (doc §4). */
export class PluginScope {
  private disposers: Array<() => void> = [];
  private disposed = false;

  add(dispose: () => void): () => void {
    if (this.disposed) {
      dispose();
      return () => {};
    }
    this.disposers.push(dispose);
    return dispose;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposers.splice(0).reverse()) {
      try { d(); } catch { /* a throwing disposer must not strand the rest */ }
    }
  }
}

export interface RibbonEntry {
  /** `pluginId:contributionId` — unique across a workspace. */
  key: string;
  pluginId: string;
  contributionId: string;
  label: string;
  icon?: { kind: "symbol" | "svg" | "image"; value: string };
  action: string; // "tab:<id>" | "overlay:<id>" | custom contribution action
}

export interface NavEntry extends RibbonEntry {
  /** Stable primary-navigation route id. The `plugin:` namespace prevents
   *  collisions with fixed core surfaces (chat/overview/plugins). */
  viewId: `plugin:${string}`;
}

export function navEntryViewId(key: string): `plugin:${string}` {
  return `plugin:${key}`;
}

export interface TabEntry {
  key: string;
  pluginId: string;
  tabId: string;
  title: string;
  retainWhenHidden: boolean;
}

export interface OverlayEntry {
  key: string;
  pluginId: string;
  overlayId: string;
  title: string;
  draggable: boolean;
  defaultAnchor?: string;
}

/** Resolve a manifest asset path to a fetchable URL. Workspace plugins serve
 *  through the graft's jailed mount `/plugins/<id>@<ws>/dist/*`;
 *  first-party builtins ship inside the web bundle at `/builtin/<id>/`. */
export function pluginAssetUrl(plugin: LoadedPlugin, rel: string, inst: KlankerInstance, workspaceId: string): string {
  // entry paths are manifest-relative ("./dist/index.js"); the wire mount is
  // /plugins/<id>/dist/<in-dist path> — drop a leading dist/ segment so the
  // two don't double up.
  const clean = rel.replace(/^\.\//, "").replace(/^\/+/, "").replace(/^dist\//, "");
  if (plugin.origin === "first-party") return `/builtin/${plugin.row.id}/${clean}`;
  return `${pluginFilesBase(inst)}/plugins/${plugin.row.id}@${encodeURIComponent(workspaceId)}/dist/${clean}`;
}

export class PluginHost {
  private inst: KlankerInstance;
  private workspaceId: string;

  constructor(inst: KlankerInstance, workspaceId: string) {
    this.inst = inst;
    this.workspaceId = workspaceId;
  }

  /** Load the workspace plugin table: installed rows from `plugin.list`,
   *  manifests for the enabled ones via `plugin.get`, plus first-party
   *  builtins. Fails soft per plugin — one bad manifest can't kill the host. */
  async load(builtins: LoadedPlugin[] = []): Promise<LoadedPlugin[]> {
    const loaded: LoadedPlugin[] = [...builtins.filter((p) => p.row.enabled)];
    let rows: PluginRow[] = [];
    try {
      const res = await api.abiCall<{ plugins?: PluginRow[] }>(
        this.inst, "plugin.list", {}, { workspace_id: this.workspaceId }
      );
      rows = res?.plugins ?? [];
    } catch {
      return loaded; // serve unreachable or pre-abi relay → builtins only
    }
    for (const row of rows) {
      if (!row.enabled) continue;
      try {
        const res = await api.abiCall<{ plugin?: PluginRow; manifest?: unknown }>(
          this.inst, "plugin.get", { plugin_id: row.id }, { workspace_id: this.workspaceId }
        );
        loaded.push({ row, manifest: validateManifest(res?.manifest), origin: "workspace" });
      } catch { /* unloadable plugin — skip, honest absence */ }
    }
    return loaded;
  }

  /** Obsidian-ribbon entries: every sidebarItems contribution, plus one
   *  auto-entry per tab/overlay unless the plugin opts out via
   *  `contributions.sidebarDefault === false` (doc §3 ribbon rule). */
  ribbonEntries(plugins: LoadedPlugin[]): RibbonEntry[] {
    const out: RibbonEntry[] = [];
    for (const p of plugins) {
      const c = p.manifest.contributions ?? {};
      const icon = p.manifest.icon;
      const name = p.manifest.name || p.manifest.id;
      for (const item of c.sidebarItems ?? []) {
        out.push({
          key: `${p.manifest.id}:${item.id}`,
          pluginId: p.manifest.id,
          contributionId: item.id,
          label: item.tooltip || item.id,
          icon: item.icon || icon,
          action: item.action || `tab:${item.id}`,
        });
      }
      if (c.sidebarDefault !== false) {
        for (const tab of c.tabs ?? []) {
          out.push({
            key: `${p.manifest.id}:${tab.id}`,
            pluginId: p.manifest.id,
            contributionId: tab.id,
            label: tab.title || name,
            icon: icon ?? (tab.icon ? { kind: "symbol", value: tab.icon } : undefined),
            action: `tab:${tab.id}`,
          });
        }
        for (const ov of c.overlays ?? []) {
          out.push({
            key: `${p.manifest.id}:${ov.id}`,
            pluginId: p.manifest.id,
            contributionId: ov.id,
            label: ov.title || name,
            icon,
            action: `overlay:${ov.id}`,
          });
        }
      }
    }
    return out;
  }

  /** Primary-navigation contribution registry. This is deliberately derived
   *  from the same contribution rows as the gallery inventory — one action,
   *  one icon, one label — then narrowed to actions the shell can actually
   *  navigate to. Pinned entries feed both desktop rail and mobile bottom
   *  bar; unpinned entries remain available in the Plugins page. */
  navEntries(plugins: LoadedPlugin[]): NavEntry[] {
    return this.ribbonEntries(plugins)
      .filter((entry) => entry.action.startsWith("tab:") || entry.action.startsWith("overlay:"))
      .map((entry) => ({ ...entry, viewId: navEntryViewId(entry.key) }));
  }

  tabs(plugins: LoadedPlugin[]): TabEntry[] {
    const out: TabEntry[] = [];
    for (const p of plugins) {
      for (const tab of p.manifest.contributions?.tabs ?? []) {
        out.push({
          key: `${p.manifest.id}:${tab.id}`,
          pluginId: p.manifest.id,
          tabId: tab.id,
          title: tab.title || p.manifest.name || p.manifest.id,
          retainWhenHidden: tab.retainWhenHidden === true,
        });
      }
    }
    return out;
  }

  overlays(plugins: LoadedPlugin[]): OverlayEntry[] {
    const out: OverlayEntry[] = [];
    for (const p of plugins) {
      for (const ov of p.manifest.contributions?.overlays ?? []) {
        out.push({
          key: `${p.manifest.id}:${ov.id}`,
          pluginId: p.manifest.id,
          overlayId: ov.id,
          title: ov.title || p.manifest.name || p.manifest.id,
          draggable: ov.draggable !== false,
          defaultAnchor: ov.defaultAnchor,
        });
      }
    }
    return out;
  }

  /** Mount a plugin's render surface into `el` — tier dispatch per abi/v1
   *  §3.4. Returns the owning PluginScope; caller disposes on unmount. */
  mountSurface(
    plugin: LoadedPlugin,
    el: HTMLElement,
    opts: { contribution?: string } = {}
  ): PluginScope {
    const scope = new PluginScope();
    const kind = renderKind(plugin.manifest);
    const bridge = createBridge({ inst: this.inst, workspaceId: this.workspaceId, pluginId: plugin.manifest.id });

    if (kind === "css-only") {
      // Tier 0: stylesheet only — theme/background surfaces, no JS.
      const href = plugin.manifest.entry
        ? pluginAssetUrl(plugin, plugin.manifest.entry, this.inst, this.workspaceId)
        : "";
      if (href) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = href;
        link.dataset.plugin = plugin.manifest.id;
        el.appendChild(link);
        scope.add(() => link.remove());
      }
      return scope;
    }

    if (kind === "iframe-mcp") {
      // L2: opaque null origin, never allow-same-origin (abi/v1 §3.4).
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.className = "h-full w-full border-0";
      const src = plugin.manifest.entry
        ? pluginAssetUrl(plugin, plugin.manifest.entry, this.inst, this.workspaceId)
        : "about:blank";
      // An empty or failed page is white. Show the window once it is there, and
      // say what is wrong instead of showing the server's error page.
      iframe.style.visibility = "hidden";
      iframe.addEventListener("load", () => { iframe.style.visibility = ""; });
      iframe.src = src;
      el.appendChild(iframe);
      let mounted = true;
      scope.add(() => { mounted = false; iframe.remove(); });
      void fetch(src, { cache: "no-cache" }).then((res) => {
        if (res.ok || !mounted) return;
        iframe.remove();
        el.dataset.pluginError = t("Its files are not available here ({status}).", { status: String(res.status) });
      }).catch(() => { /* another origin does not let us look; the window itself still loads */ });
      // Scoped ui-state streaming, gated on the manifest's state:synced-store
      // need. The stream is lazy — it opens on the first synced.list — and
      // rows are filtered to this plugin's scope before anything crosses the
      // iframe boundary: another plugin's keys never leak through.
      type SyncedRow = { rev: number; value: unknown };
      let syncedRows: Record<string, SyncedRow> | null = null;
      let streamUnsub: (() => void) | null = null;
      let baselinePromise: Promise<void> | null = null;
      let baselineResolve: (() => void) | null = null;
      const hasSyncedNeed = () => (plugin.manifest.needs ?? []).includes("state:synced-store");
      const postToIframe = (payload: unknown) => iframe.contentWindow?.postMessage(payload, "*");

      const onStreamFrame = (frame: AbiStreamFrame) => {
        if (frame.topic !== "ui-state") return;
        if (frame.event === "baseline") {
          const data = frame.data as Record<string, Record<string, Record<string, SyncedRow>>> | undefined;
          syncedRows = { ...(data?.[this.workspaceId]?.[plugin.manifest.id] ?? {}) };
          baselineResolve?.();
          postToIframe({ event: "synced.baseline", rows: syncedRows });
          return;
        }
        if (frame.event !== "delta") return;
        const payload = frame.payload as {
          workspace_id?: string; storage_class?: string; scope?: string;
          key?: unknown; rev?: unknown; value?: unknown; entries?: unknown;
        } | undefined;
        if (!payload || payload.workspace_id !== this.workspaceId || payload.storage_class !== "synced-store") return;
        if (!syncedRows) syncedRows = {};
        if (Array.isArray(payload.entries)) {
          const out: Array<{ key: string; rev: number; value: unknown; deleted: boolean }> = [];
          for (const e of payload.entries as Array<Record<string, unknown>>) {
            if (!e || e.scope !== plugin.manifest.id || typeof e.key !== "string") continue;
            const rev = Number(e.rev ?? 0);
            const value = e.value ?? null;
            if (e.deleted === true) delete syncedRows[e.key];
            else syncedRows[e.key] = { rev, value };
            out.push({ key: e.key, rev, value, deleted: e.deleted === true });
          }
          if (out.length) postToIframe({ event: "synced.delta", entries: out });
        } else if (payload.scope === plugin.manifest.id && typeof payload.key === "string") {
          const rev = Number(payload.rev ?? 0);
          const value = payload.value ?? null;
          syncedRows[payload.key] = { rev, value };
          postToIframe({ event: "synced.delta", entries: [{ key: payload.key, rev, value, deleted: false }] });
        }
      };

      const ensureSyncedStream = (): Promise<void> => {
        if (!hasSyncedNeed()) {
          return Promise.reject(new Error(`plugin ${plugin.manifest.id} does not declare need state:synced-store`));
        }
        if (!streamUnsub) {
          const unsub = bridge.stream.subscribe(["ui-state"], onStreamFrame);
          streamUnsub = unsub;
          scope.add(() => {
            if (streamUnsub === unsub) streamUnsub = null;
            unsub();
          });
        }
        if (!baselinePromise) {
          baselinePromise = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              // The stream exited (or never delivered) before a baseline —
              // reset so a later call re-arms instead of awaiting a dead stream.
              baselinePromise = null;
              baselineResolve = null;
              reject(new Error("ui-state baseline did not arrive within 4000ms"));
            }, 4000);
            baselineResolve = () => { clearTimeout(timer); resolve(); };
          });
        }
        return baselinePromise;
      };

      // AppBridge JSON-RPC over postMessage — minimal ui/initialize handshake
      // plus state.* proxying; the plugin side speaks plain bridge calls.
      const onMessage = (ev: MessageEvent) => {
        if (ev.source !== iframe.contentWindow) return;
        const msg = ev.data as { id?: string; method?: string; params?: Record<string, unknown> };
        if (!msg || typeof msg.id !== "string" || typeof msg.method !== "string") return;
        const respond = (result: unknown, error?: unknown) =>
          iframe.contentWindow?.postMessage({
            id: msg.id,
            result,
            error: error === undefined ? undefined
              : error instanceof AbiError
                ? { code: error.code, message: error.message, details: error.details }
                : error instanceof Error ? error.message : String(error),
          }, "*");
        if (msg.method === "synced.list") {
          void (async () => {
            if (!hasSyncedNeed()) {
              throw new Error(`plugin ${plugin.manifest.id} does not declare need state:synced-store`);
            }
            await ensureSyncedStream();
            const prefix = typeof msg.params?.prefix === "string" ? msg.params.prefix : "";
            const rows = syncedRows ?? {};
            const filtered = Object.fromEntries(Object.entries(rows).filter(([k]) => k.startsWith(prefix)));
            return { rows: filtered };
          })().then(
            (r) => respond(r),
            (e) => respond(undefined, e)
          );
          return;
        }
        void bridgeRpc(bridge, msg.method, msg.params ?? {}).then(
          (r) => respond(r),
          (e) => respond(undefined, e)
        );
      };
      window.addEventListener("message", onMessage);
      scope.add(() => window.removeEventListener("message", onMessage));
      return scope;
    }

    // shadow-wc: native ESM module registering a custom element; the element
    // receives setBridge/setConfig/setInitialState if it declares them.
    const entry = plugin.manifest.entry;
    const tag = plugin.manifest.element;
    if (!entry || !tag) {
      el.dataset.pluginError = `shadow-wc plugin ${plugin.manifest.id} requires entry + element`;
      return scope;
    }
    const url = pluginAssetUrl(plugin, entry, this.inst, this.workspaceId);
    void import(/* @vite-ignore */ url).then(() => {
      if (el.isConnected === false) return;
      const node = document.createElement(tag) as HTMLElement & {
        setBridge?: (b: PluginBridge) => void;
        setConfig?: (c: Record<string, unknown>) => void;
        setInitialState?: (s: unknown) => void;
      };
      node.setBridge?.(bridge);
      node.dataset.plugin = plugin.manifest.id;
      node.dataset.contribution = opts.contribution || "";
      el.appendChild(node);
      scope.add(() => node.remove());
    }).catch((e) => {
      el.dataset.pluginError = e instanceof Error ? e.message : String(e);
    });
    return scope;
  }
}

/** Language and colours of the app, so a window can look like a part of it. */
function uiContext(): { lang: string; theme: string; colors: Record<string, string> } {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const names = ["bg-main", "bg-surface", "bg-hover", "border-subtle", "border-strong", "ink-primary", "ink-secondary", "ink-dim", "accent", "accent-ink", "danger"];
  return {
    lang: activeLang(),
    theme: root.dataset.theme === "light" ? "light" : "dark",
    colors: Object.fromEntries(names.map((name) => [name, `rgb(${style.getPropertyValue(`--${name}-rgb`).trim()})`])),
  };
}

/** postMessage JSON-RPC surface for iframe plugins — same methods as the
 *  shadow-wc bridge, namespaced `state.get`/`stream.subscribe` style. */
async function bridgeRpc(bridge: PluginBridge, method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "ui.context": return uiContext();
    case "state.get": return bridge.state.get(String(params.key ?? ""));
    case "state.set": return bridge.state.set(String(params.key ?? ""), params.value, params.expectedRev as number | undefined);
    case "synced.get": return bridge.synced.get(String(params.key ?? ""));
    case "synced.set": return bridge.synced.set(String(params.key ?? ""), params.value, params.expectedRev as number | undefined);
    case "jobs.call": return bridge.jobs.call(String(params.verb ?? ""), (params.params ?? {}) as Record<string, unknown>);
    case "capability.invoke": return bridge.capability.invoke(String(params.capability_id ?? ""), (params.params ?? {}) as Record<string, unknown>);
    default: throw new Error(`unknown bridge method: ${method}`);
  }
}
