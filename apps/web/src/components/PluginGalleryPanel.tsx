import type { RibbonEntry } from "../plugins/host";
import type { LoadedPlugin } from "../plugins/types";
import { RibbonGlyph, orderedRibbonEntries, ribbonAssetBase } from "../plugins/mounts";

interface PluginGalleryPanelProps {
  entries: RibbonEntry[];
  order: string[];
  plugins: LoadedPlugin[];
  activeKeys?: ReadonlySet<string>;
  onAction: (entry: RibbonEntry) => void;
  /** Mobile More-surface escape hatches for primary modalities outside the
   *  four bottom tabs. */
  onOpenSurface?: (view: "computer-use" | "specialists") => void;
}

/** MAIN-3 Plugins surface — the plugin list that used to squat in the
 *  right-edge ribbon, now an on-demand panel behind the primary rail.
 *  Same entries, same actions (`tab:`/`overlay:`), same ordering. */
export function PluginGalleryPanel({ entries, order, plugins, activeKeys, onAction, onOpenSurface }: PluginGalleryPanelProps) {
  const ordered = orderedRibbonEntries(entries, order);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="plugin-gallery">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 py-6">
        <header>
          <h1 className="text-sm font-semibold text-ink-primary">Plugins</h1>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-dim">
            Workspace apps and plugin surfaces. Tabs open next to the chat stream;
            overlays float above it.
          </p>
        </header>
        {onOpenSurface ? (
          <div className="grid grid-cols-2 gap-1.5 md:hidden" data-testid="plugin-gallery-more-surfaces">
            <button
              type="button"
              data-testid="plugin-gallery-open-computer-use"
              onClick={() => onOpenSurface("computer-use")}
              className="min-h-11 rounded-lg border border-subtle bg-surface px-3 py-2 text-left text-[12px] font-medium text-ink-primary hover:border-strong hover:bg-hover"
            >
              Computer Use
              <span className="block text-[10px] font-normal text-ink-dim">screen · eyes · hands</span>
            </button>
            <button
              type="button"
              data-testid="plugin-gallery-open-specialists"
              onClick={() => onOpenSurface("specialists")}
              className="min-h-11 rounded-lg border border-subtle bg-surface px-3 py-2 text-left text-[12px] font-medium text-ink-primary hover:border-strong hover:bg-hover"
            >
              Specialists
              <span className="block text-[10px] font-normal text-ink-dim">background swarm</span>
            </button>
          </div>
        ) : null}
        {ordered.length === 0 ? (
          <div className="rounded-lg border border-subtle bg-surface px-3 py-3 text-[12px] text-ink-dim" data-testid="plugin-gallery-empty">
            No plugins installed for this workspace yet.
          </div>
        ) : (
          <ul className="flex flex-col gap-1.5" data-testid="plugin-gallery-list">
            {ordered.map((entry) => {
              const active = activeKeys?.has(entry.key);
              const isOverlay = entry.action.startsWith("overlay:");
              return (
                <li key={entry.key}>
                  <button
                    type="button"
                    data-testid={`plugin-gallery-${entry.key}`}
                    aria-pressed={active}
                    onClick={() => onAction(entry)}
                    className={`flex min-h-11 w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${
                      active
                        ? "border-strong bg-surface-active"
                        : "border-subtle bg-surface hover:border-strong hover:bg-hover"
                    }`}
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-main text-ink-secondary">
                      <RibbonGlyph icon={entry.icon} assetBase={ribbonAssetBase(entry, plugins)} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] font-medium text-ink-primary">{entry.label}</span>
                      <span className="block truncate text-[10px] text-ink-dim">{entry.pluginId} · {isOverlay ? "overlay" : "tab"}</span>
                    </span>
                    {active ? <span className="shrink-0 text-[9px] uppercase tracking-wider text-accent">open</span> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

export default PluginGalleryPanel;
