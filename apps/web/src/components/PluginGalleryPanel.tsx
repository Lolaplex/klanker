import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Pin, PinOff, Puzzle } from "lucide-react";
import type { RibbonEntry } from "../plugins/host";
import type { LoadedPlugin } from "../plugins/types";
import { RibbonGlyph, orderedRibbonEntries, ribbonAssetBase } from "../plugins/mounts";
import { SurfaceShell, SurfaceSection, SurfaceEmpty, surfaceInputClass } from "./SurfaceShell";
import { t as tr, useI18n } from "../i18n";

interface PluginGalleryPanelProps {
  entries: RibbonEntry[];
  order: string[];
  plugins: LoadedPlugin[];
  activeKeys?: ReadonlySet<string>;
  /** Pinned contribution keys exposed in primary navigation. */
  pinnedKeys?: ReadonlySet<string>;
  onAction: (entry: RibbonEntry) => void;
  /** Pin/unpin a contribution. The shell owns persistence; the panel only
   *  emits intent so tests can exercise the control without localStorage. */
  onTogglePin?: (entry: RibbonEntry, pinned: boolean) => void;
  /** Reorder in the shared ribbon/navigation ordering (`-1` up, `1` down). */
  onReorder?: (key: string, direction: -1 | 1) => void;
  /** Mobile More-surface escape hatch for primary modalities outside the
   *  four bottom tabs. */
  onOpenSurface?: (view: "computer-use") => void;
  /** What the workspace brings itself, with its switches. */
  children?: ReactNode;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);

  return matches;
}

/** MAIN-3 Plugins surface — the plugin list that used to squat in the
 *  right-edge ribbon, now an on-demand panel behind the primary rail.
 *  Same entries, same actions (`tab:`/`overlay:`), same ordering. */
export function PluginGalleryPanel({ entries, order, plugins, activeKeys, pinnedKeys, onAction, onTogglePin, onReorder, onOpenSurface, children }: PluginGalleryPanelProps) {
  useI18n();
  const [query, setQuery] = useState("");
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const surfaceTitle = tr(isDesktop ? "Plugins" : "More");
  const ordered = useMemo(() => orderedRibbonEntries(entries, order), [entries, order]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ordered;
    return ordered.filter((entry) => `${entry.label} ${entry.pluginId}`.toLowerCase().includes(q));
  }, [ordered, query]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="plugin-gallery">
      <SurfaceShell
        title={surfaceTitle}
        subtitle={tr("workspace apps and plugin surfaces — pin favorites into navigation, open overlays above the stream")}
        ariaLabel={surfaceTitle}
        toolbar={
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr("search plugins…")}
            aria-label={tr("Search plugins")}
            data-testid="plugin-gallery-search"
            className={surfaceInputClass}
          />
        }
      >
        {onOpenSurface ? (
          <div className="md:hidden" data-testid="plugin-gallery-mobile-home">
            <SurfaceSection label={tr("Surfaces")} count={1}>
              <div className="grid grid-cols-1 gap-1.5" data-testid="plugin-gallery-more-surfaces">
                <button
                  type="button"
                  data-testid="plugin-gallery-open-computer-use"
                  onClick={() => onOpenSurface("computer-use")}
                  className="min-h-11 rounded-lg border border-subtle bg-surface/60 px-3 py-2 text-left text-[12px] font-medium text-ink-primary transition-colors hover:border-strong hover:bg-hover/60"
                >
                  {tr("Computer Use")}
                  <span className="block text-[10px] font-normal text-ink-dim">{tr("screen · eyes · hands")}</span>
                </button>
              </div>
            </SurfaceSection>
          </div>
        ) : null}
        <SurfaceSection label={tr("Installed plugins")} count={visible.length}>
          {visible.length === 0 ? (
            <SurfaceEmpty
              icon={<Puzzle className="h-5 w-5" />}
              title={tr(ordered.length === 0 ? "No plugins installed" : "No matching plugins")}
              description={tr(ordered.length === 0 ? "No plugins installed for this workspace yet." : "Try a different search term.")}
              testId="plugin-gallery-empty"
            />
          ) : (
            <ul className="flex flex-col gap-1.5" data-testid="plugin-gallery-list">
              {visible.map((entry) => {
                const active = activeKeys?.has(entry.key);
                const pinned = pinnedKeys?.has(entry.key) === true;
                const isOverlay = entry.action.startsWith("overlay:");
                const orderIndex = ordered.findIndex((candidate) => candidate.key === entry.key);
                const canMoveUp = orderIndex > 0;
                const canMoveDown = orderIndex >= 0 && orderIndex < ordered.length - 1;
                return (
                  <li key={entry.key}>
                    <div className={`flex min-h-11 w-full items-center gap-2 rounded-lg border px-2 py-2 transition-colors ${
                      active
                        ? "border-strong bg-hover/60"
                        : "border-subtle bg-surface/60 hover:border-strong hover:bg-hover/60"
                    }`}>
                      <button
                        type="button"
                        data-testid={`plugin-gallery-${entry.key}`}
                        aria-pressed={active}
                        onClick={() => onAction(entry)}
                        className="flex min-w-0 flex-1 items-center gap-3 rounded-md px-1 py-0.5 text-left"
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-main text-ink-secondary">
                          <RibbonGlyph icon={entry.icon} assetBase={ribbonAssetBase(entry, plugins)} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[12px] font-medium text-ink-primary">{entry.label}</span>
                          <span className="block truncate font-mono text-[10px] text-ink-dim">
                            {entry.pluginId} · {tr(isOverlay ? "overlay" : "tab")}{pinned ? ` · ${tr("pinned")}` : ""}
                          </span>
                        </span>
                        {active ? (
                          <span className="shrink-0 rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-accent">{tr("open")}</span>
                        ) : null}
                      </button>
                      {onTogglePin || onReorder ? (
                        <span role="group" className="flex shrink-0 items-center gap-1" aria-label={tr("{label} navigation controls", { label: entry.label })}>
                          {onReorder ? (
                            <>
                              <button
                                type="button"
                                data-testid={`plugin-move-up-${entry.key}`}
                                aria-label={tr("Move {label} up", { label: entry.label })}
                                disabled={!canMoveUp}
                                onClick={() => onReorder(entry.key, -1)}
                                className="flex h-7 w-7 max-md:h-10 max-md:w-10 items-center justify-center rounded-md border border-subtle text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                data-testid={`plugin-move-down-${entry.key}`}
                                aria-label={tr("Move {label} down", { label: entry.label })}
                                disabled={!canMoveDown}
                                onClick={() => onReorder(entry.key, 1)}
                                className="flex h-7 w-7 max-md:h-10 max-md:w-10 items-center justify-center rounded-md border border-subtle text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            </>
                          ) : null}
                          {onTogglePin ? (
                            <button
                              type="button"
                              data-testid={`plugin-pin-${entry.key}`}
                              aria-label={tr(pinned ? "Unpin {label} from navigation" : "Pin {label} to navigation", { label: entry.label })}
                              aria-pressed={pinned}
                              onClick={() => onTogglePin(entry, pinned)}
                              className={`flex h-7 max-md:h-10 items-center justify-center gap-1 rounded-md border px-1.5 transition-colors ${
                                pinned
                                  ? "border-strong bg-surface-active text-accent"
                                  : "border-subtle text-ink-dim hover:bg-hover hover:text-ink-primary"
                              }`}
                            >
                              {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                              <span className="text-[9px] font-medium uppercase tracking-wider">{tr(pinned ? "Unpin" : "Pin")}</span>
                            </button>
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </SurfaceSection>
        {children}
      </SurfaceShell>
    </div>
  );
}

export default PluginGalleryPanel;
