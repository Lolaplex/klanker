import { useEffect, useRef, useState } from "react";
import {
  Activity, BookOpen, Calendar, Globe, LayoutGrid, Map as MapIcon,
  Monitor, PenTool, Puzzle, Terminal, Mic, X,
} from "lucide-react";
import type { PluginHost, OverlayEntry, RibbonEntry, TabEntry } from "./host";
import { nativeTabMount } from "./nativeMounts";
import type { LoadedPlugin, PluginIcon } from "./types";

const SYMBOL_ICONS: Record<string, typeof Activity> = {
  activity: Activity, "book-open": BookOpen, calendar: Calendar, globe: Globe,
  "layout-grid": LayoutGrid, map: MapIcon, monitor: Monitor, "pen-tool": PenTool,
  terminal: Terminal, mic: Mic,
};

export function RibbonGlyph({ icon, assetBase }: { icon?: PluginIcon; assetBase?: string }) {
  if (icon?.kind === "image" && assetBase) {
    return <img src={`${assetBase}/${icon.value.replace(/^\.\//, "")}`} alt="" className="h-4 w-4" />;
  }
  if (icon?.kind === "svg" && assetBase) {
    return <img src={`${assetBase}/${icon.value.replace(/^\.\//, "")}`} alt="" className="h-4 w-4" />;
  }
  const Cmp = (icon?.kind === "symbol" && SYMBOL_ICONS[icon.value]) || Puzzle;
  return <Cmp className="h-4 w-4" />;
}

export function orderedRibbonEntries(entries: RibbonEntry[], order: string[]): RibbonEntry[] {
  const byKey = new Map(entries.map((e) => [e.key, e]));
  return [
    ...order.map((k) => byKey.get(k)).filter((e): e is RibbonEntry => Boolean(e)),
    ...entries.filter((e) => !order.includes(e.key)),
  ];
}

export function ribbonAssetBase(entry: RibbonEntry, plugins: LoadedPlugin[]): string | undefined {
  const plugin = plugins.find((p) => p.manifest.id === entry.pluginId);
  return plugin?.origin === "first-party" ? `/builtin/${entry.pluginId}` : undefined;
}

const EMPTY_ACTIVE_RIBBON_KEYS: ReadonlySet<string> = new Set();

/** Right-edge ribbon — Obsidian-style icon strip for every plugin surface.
 *  Click dispatches the entry's action (`tab:`/`overlay:`); drag reorders,
 *  order persists in `ui-state` (host-persisted by the caller). */
export function PluginRibbon({
  entries,
  order,
  plugins,
  activeKeys = EMPTY_ACTIVE_RIBBON_KEYS,
  onAction,
  onReorder,
}: {
  entries: RibbonEntry[];
  order: string[];
  plugins: LoadedPlugin[];
  activeKeys?: ReadonlySet<string>;
  onAction: (entry: RibbonEntry) => void;
  onReorder: (order: string[]) => void;
}) {
  const ordered = orderedRibbonEntries(entries, order);
  const dragKey = useRef<string | null>(null);
  if (!ordered.length) return null;
  return (
    <div
      className="hidden md:flex w-11 shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-l border-subtle bg-surface-raised/60 py-2"
      data-testid="plugin-ribbon"
    >
      {ordered.map((e) => {
        const assetBase = ribbonAssetBase(e, plugins);
        const active = activeKeys.has(e.key);
        return (
          <button
            key={e.key}
            type="button"
            draggable
            title={e.label}
            data-ribbon-key={e.key}
            onClick={() => onAction(e)}
            onDragStart={() => { dragKey.current = e.key; }}
            onDragOver={(ev) => ev.preventDefault()}
            onDrop={() => {
              const from = dragKey.current;
              dragKey.current = null;
              if (!from || from === e.key) return;
              const next = ordered.map((x) => x.key).filter((k) => k !== from);
              next.splice(next.indexOf(e.key) + 1, 0, from);
              onReorder(next);
            }}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
              active
                ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
            }`}
          >
            <RibbonGlyph icon={e.icon} assetBase={assetBase} />
          </button>
        );
      })}
    </div>
  );
}

/** VSCode-style center tab strip: the fixed Chat tab plus open plugin
 *  tabs (workshop included — it is a plugin tab like any other). Only
 *  rendered while at least one plugin tab exists. */
export function PluginTabStrip({
  openTabs,
  activePluginKey,
  onSelect,
  onClose,
}: {
  openTabs: TabEntry[];
  activePluginKey: string | null;
  onSelect: (view: "chat" | string) => void;
  onClose: (key: string) => void;
}) {
  if (!openTabs.length) return null;
  const tabCls = (active: boolean) =>
    `flex h-8 items-center gap-1.5 border-r border-subtle px-3 font-mono text-[11px] transition-colors ${
      active ? "bg-surface text-ink-primary" : "text-ink-dim hover:bg-surface-hover hover:text-ink-secondary"
    }`;
  return (
    <div className="flex h-8 shrink-0 items-stretch overflow-x-auto border-b border-subtle bg-surface-raised" data-testid="plugin-tabstrip">
      <button type="button" className={tabCls(!activePluginKey)} onClick={() => onSelect("chat")}>Chat</button>
      {openTabs.map((t) => (
        <div key={t.key} className={`${tabCls(activePluginKey === t.key)} group`} role="button" tabIndex={0}
          onClick={() => onSelect(t.key)} onKeyDown={(ev) => ev.key === "Enter" && onSelect(t.key)}>
          <span className="truncate">{t.title}</span>
          <button
            type="button"
            aria-label={`Close ${t.title}`}
            onClick={(ev) => { ev.stopPropagation(); onClose(t.key); }}
            className="rounded p-0.5 opacity-0 transition-opacity hover:bg-surface-active group-hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Mounts one plugin tab's render surface; owns the PluginScope lifetime.
 *  Tabs registered as native mounts render their React factory with the
 *  shell-supplied prop bundle — otherwise the host mounts the manifest's
 *  render surface (shadow-wc module, stylesheet, or sandboxed iframe). */
export function PluginTabSurface({
  host,
  plugin,
  tabKey,
  nativeProps,
}: {
  host: PluginHost;
  plugin: LoadedPlugin;
  tabKey: string;
  nativeProps?: Record<string, unknown>;
}) {
  const native = nativeTabMount(tabKey);
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || native) return;
    let scope;
    try {
      scope = host.mountSurface(plugin, el, { contribution: tabKey });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const watch = window.setInterval(() => {
      if (el.dataset.pluginError) {
        setError(el.dataset.pluginError);
        window.clearInterval(watch);
      }
    }, 500);
    return () => {
      window.clearInterval(watch);
      scope?.dispose();
    };
  }, [host, plugin, tabKey, native]);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-plugin-tab={tabKey}>
      {error ? (
        <div className="m-3 rounded-md border border-amber-500/45 bg-surface px-3 py-2 font-mono text-[11px] text-amber-500">
          plugin {plugin.manifest.id} failed to mount: {error}
        </div>
      ) : null}
      {native ? (
        <div className="flex min-h-0 flex-1 flex-col" data-native-mount={tabKey}>
          {native(nativeProps ?? {})}
        </div>
      ) : (
        <div ref={ref} className="min-h-0 flex-1" />
      )}
    </div>
  );
}

/** Floating plugin overlay window — draggable, bounds persisted by caller. */
export function PluginOverlayWindow({
  host,
  plugin,
  entry,
  pos,
  onMove,
  onClose,
}: {
  host: PluginHost;
  plugin: LoadedPlugin;
  entry: OverlayEntry;
  pos: { x: number; y: number };
  onMove: (x: number, y: number) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scope = host.mountSurface(plugin, el, { contribution: entry.key });
    return () => scope.dispose();
  }, [host, plugin, entry.key]);
  return (
    <div
      className="absolute z-40 flex h-64 w-80 flex-col overflow-hidden rounded-lg border border-strong bg-surface shadow-2xl"
      style={{ left: pos.x, top: pos.y }}
      data-plugin-overlay={entry.key}
    >
      <div
        className={`flex h-8 shrink-0 items-center justify-between border-b border-subtle bg-surface-raised px-2 ${entry.draggable ? "cursor-move" : ""}`}
        onPointerDown={(ev) => {
          if (!entry.draggable) return;
          const r = (ev.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
          drag.current = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
          (ev.target as HTMLElement).setPointerCapture(ev.pointerId);
        }}
        onPointerMove={(ev) => {
          if (!drag.current) return;
          onMove(Math.max(0, ev.clientX - drag.current.dx), Math.max(0, ev.clientY - drag.current.dy));
        }}
        onPointerUp={() => { drag.current = null; }}
      >
        <span className="truncate font-mono text-[11px] text-ink-secondary">{entry.title}</span>
        <button type="button" aria-label={`Close ${entry.title}`} onClick={onClose}
          className="rounded p-1 text-ink-dim hover:bg-surface-hover hover:text-ink-primary">
          <X className="h-3 w-3" />
        </button>
      </div>
      <div ref={ref} className="min-h-0 flex-1" />
    </div>
  );
}
