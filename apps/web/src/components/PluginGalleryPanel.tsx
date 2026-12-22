import { useEffect, useMemo, useState } from "react";
import { Puzzle } from "lucide-react";
import type { RibbonEntry } from "../plugins/host";
import type { LoadedPlugin } from "../plugins/types";
import { RibbonGlyph, orderedRibbonEntries, ribbonAssetBase } from "../plugins/mounts";
import { SurfaceShell, SurfaceSection, SurfaceEmpty, surfaceInputClass } from "./SurfaceShell";

interface PluginGalleryPanelProps {
  entries: RibbonEntry[];
  order: string[];
  plugins: LoadedPlugin[];
  activeKeys?: ReadonlySet<string>;
  onAction: (entry: RibbonEntry) => void;
  /** Mobile More-surface escape hatch for primary modalities outside the
   *  four bottom tabs. */
  onOpenSurface?: (view: "computer-use") => void;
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
export function PluginGalleryPanel({ entries, order, plugins, activeKeys, onAction, onOpenSurface }: PluginGalleryPanelProps) {
  const [query, setQuery] = useState("");
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const surfaceTitle = isDesktop ? "Plugins" : "More";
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
        subtitle="workspace apps and plugin surfaces — tabs open next to the chat stream, overlays float above it"
        ariaLabel={surfaceTitle}
        toolbar={
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="search plugins…"
            aria-label="Search plugins"
            data-testid="plugin-gallery-search"
            className={surfaceInputClass}
          />
        }
      >
        {onOpenSurface ? (
          <div className="md:hidden" data-testid="plugin-gallery-mobile-home">
            <SurfaceSection label="Surfaces" count={1}>
              <div className="grid grid-cols-1 gap-1.5" data-testid="plugin-gallery-more-surfaces">
                <button
                  type="button"
                  data-testid="plugin-gallery-open-computer-use"
                  onClick={() => onOpenSurface("computer-use")}
                  className="min-h-11 rounded-lg border border-subtle bg-surface/60 px-3 py-2 text-left text-[12px] font-medium text-ink-primary transition-colors hover:border-strong hover:bg-hover/60"
                >
                  Computer Use
                  <span className="block text-[10px] font-normal text-ink-dim">screen · eyes · hands</span>
                </button>
              </div>
            </SurfaceSection>
          </div>
        ) : null}
        <SurfaceSection label="Installed plugins" count={visible.length}>
          {visible.length === 0 ? (
            <SurfaceEmpty
              icon={<Puzzle className="h-5 w-5" />}
              title={ordered.length === 0 ? "No plugins installed" : "No matching plugins"}
              description={ordered.length === 0 ? "No plugins installed for this workspace yet." : "Try a different search term."}
              testId="plugin-gallery-empty"
            />
          ) : (
            <ul className="flex flex-col gap-1.5" data-testid="plugin-gallery-list">
              {visible.map((entry) => {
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
                          ? "border-strong bg-hover/60"
                          : "border-subtle bg-surface/60 hover:border-strong hover:bg-hover/60"
                      }`}
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-main text-ink-secondary">
                        <RibbonGlyph icon={entry.icon} assetBase={ribbonAssetBase(entry, plugins)} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12px] font-medium text-ink-primary">{entry.label}</span>
                        <span className="block truncate font-mono text-[10px] text-ink-dim">{entry.pluginId} · {isOverlay ? "overlay" : "tab"}</span>
                      </span>
                      {active ? (
                        <span className="shrink-0 rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-accent">open</span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </SurfaceSection>
      </SurfaceShell>
    </div>
  );
}

export default PluginGalleryPanel;
