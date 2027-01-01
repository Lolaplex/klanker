import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight, Pin, Puzzle } from "lucide-react";
import type { RibbonEntry } from "../plugins/host";
import type { LoadedPlugin } from "../plugins/types";
import type { KlankerInstance } from "../types/klanker";
import { WORKSHOP_TAB_KEY } from "../plugins/builtinWorkshop";
import { PluginQuestion, PluginSwitch, usePluginSwitches, type SwitchablePlugin } from "./pluginSwitches";
import { RibbonGlyph, orderedRibbonEntries, ribbonAssetBase } from "../plugins/mounts";
import { SurfaceShell, SurfaceSection, SurfaceEmpty, surfaceBtnClass, surfaceInputClass } from "./SurfaceShell";
import { MOBILE_BAR_PLUGINS } from "./MobileTabBar";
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
  /** Mobile escape hatch for primary modalities outside the bottom tabs. */
  onOpenSurface?: (view: "computer-use") => void;
  /** Where the switches of the plugins act. */
  inst?: KlankerInstance | null;
  workspaceId?: string;
}

/** The plugins page: the workshop on top, then every plugin once, whether it
 *  is on, off or only offered. Rows that are on open what they bring and use
 *  the shared ribbon order; the workshop is not part of that list. */
export function PluginGalleryPanel({ entries, order, plugins, activeKeys, pinnedKeys, onAction, onTogglePin, onReorder, onOpenSurface, inst, workspaceId }: PluginGalleryPanelProps) {
  useI18n();
  const [query, setQuery] = useState("");
  const [arranging, setArranging] = useState(false);
  const switches = usePluginSwitches(inst, workspaceId);
  const workshop = entries.find((entry) => entry.key === WORKSHOP_TAB_KEY);
  const ordered = useMemo(
    () => orderedRibbonEntries(entries, order).filter((entry) => entry.key !== WORKSHOP_TAB_KEY),
    [entries, order],
  );
  const q = query.trim().toLowerCase();
  const visible = ordered.filter((entry) => `${tr(entry.label)} ${entry.label} ${entry.pluginId}`.toLowerCase().includes(q));
  const pinnedOrderedCount = ordered.filter((entry) => pinnedKeys?.has(entry.key)).length;
  const shown = new Set(ordered.map((entry) => entry.pluginId));
  const matchesQuery = (row: SwitchablePlugin) => `${tr(row.name || row.id)} ${row.id}`.toLowerCase().includes(q);
  // On, but without a window of its own.
  const addedRest = switches.rows.filter((row) => !shown.has(row.id) && row.enabled && matchesQuery(row));
  // Off or only offered: the pool to add from.
  const pool = switches.rows.filter((row) => !shown.has(row.id) && !row.enabled && matchesQuery(row));
  const addedCount = visible.length + addedRest.length;
  const showPool = pool.length > 0 || switches.loading || Boolean(switches.error) || addedCount === 0 || (q.length > 0 && addedCount === 0);
  const renderRow = (row: SwitchablePlugin) => (
    <li key={row.id} data-testid={`plugin-row-${row.id}`} className="rounded-lg border border-subtle bg-surface/60 px-2 py-2">
      <div className="flex min-h-9 items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-3 px-1">
          <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-main ${row.enabled ? "text-ink-secondary" : "text-ink-dim"}`}>
            <RibbonGlyph icon={row.icon ? { kind: "symbol", value: row.icon } : undefined} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12px] font-medium text-ink-primary">{tr(row.name || row.id)}</span>
            <span className="block truncate font-mono text-[10px] text-ink-dim">{origin(row)}</span>
          </span>
        </span>
        <PluginSwitch row={row} switches={switches} />
      </div>
      <PluginQuestion row={row} switches={switches} />
    </li>
  );
  const origin = (row?: SwitchablePlugin) => tr(row?.waiting ? "Needs your OK on this computer" : !row || row.packaged ? "Comes with Klanker" : "Self-made");
  const mine = switches.exchange.mine.filter((row) => `${tr(row.name || row.id)} ${row.id}`.toLowerCase().includes(q));

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="plugin-gallery">
      <SurfaceShell
        title={tr("Plugins")}
        hideTitle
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
        {workshop ? (
          <button
            type="button"
            data-testid="plugin-gallery-workshop"
            onClick={() => onAction(workshop)}
            className="flex w-full items-center gap-3 rounded-lg border border-strong bg-surface-raised px-4 py-4 text-left transition-colors hover:border-accent hover:bg-hover"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-ink">
              <RibbonGlyph icon={workshop.icon} className="h-5 w-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-semibold text-ink-primary">{tr("Workbench")}</span>
              <span className="block text-[11px] text-ink-secondary">{tr("Build your own apps and extensions for Klanker")}</span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-ink-dim" />
          </button>
        ) : null}
        <SurfaceSection
          label={tr("Added")}
          count={addedCount}
          action={onReorder && visible.length > 0 ? (
            <button type="button" aria-pressed={arranging} data-testid="plugin-gallery-arrange" onClick={() => setArranging((on) => !on)} className={`${surfaceBtnClass} md:hidden`}>
              <ArrowUpDown className="h-3.5 w-3.5" />
              {tr(arranging ? "Done" : "Arrange")}
            </button>
          ) : null}
        >
          {addedCount === 0 ? (
            <SurfaceEmpty
              icon={<Puzzle className="h-5 w-5" />}
              title={tr(q ? "No matching plugins" : "No plugins added yet")}
              description={tr(q ? "Try a different search term." : "Add one from the pool below.")}
              testId="plugin-gallery-empty"
            />
          ) : (
            <div data-testid="plugin-gallery-added">
              <ul className="flex flex-col gap-1.5" data-testid="plugin-gallery-list">
                {visible.map((entry, index) => {
                  // A plugin with several entries has one switch, at the first.
                  const row = visible.findIndex((other) => other.pluginId === entry.pluginId) === index
                    ? switches.rows.find((candidate) => candidate.id === entry.pluginId)
                    : undefined;
                  const owner = switches.rows.find((candidate) => candidate.id === entry.pluginId);
                  const label = tr(entry.label);
                  const active = activeKeys?.has(entry.key);
                  const pinned = pinnedKeys?.has(entry.key) === true;
                  const isOverlay = entry.action.startsWith("overlay:");
                  const orderIndex = ordered.findIndex((candidate) => candidate.key === entry.key);
                  const canMoveUp = orderIndex > 0;
                  const canMoveDown = orderIndex >= 0 && orderIndex < ordered.length - 1;
                  return (
                    <li key={entry.key} className={`rounded-lg border px-2 py-2 transition-colors ${
                      active
                        ? "border-strong bg-hover/60"
                        : "border-subtle bg-surface/60 hover:border-strong hover:bg-hover/60"
                    }`}>
                      <div className="flex min-h-9 w-full items-center gap-2">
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
                            <span className="block truncate text-[12px] font-medium text-ink-primary">{label}</span>
                            <span className="block truncate font-mono text-[10px] text-ink-dim">
                              {origin(owner)}{isOverlay ? ` · ${tr("overlay")}` : ""}
                            </span>
                          </span>
                          {active ? (
                            <span className="shrink-0 rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-accent">{tr("open")}</span>
                          ) : null}
                        </button>
                        {onReorder ? (
                          <span role="group" className={`${arranging ? "flex" : "hidden md:flex"} shrink-0 items-center gap-1`} aria-label={tr("{label} navigation controls", { label })}>
                            <button
                              type="button"
                              data-testid={`plugin-move-up-${entry.key}`}
                              aria-label={tr("Move {label} up", { label })}
                              disabled={!canMoveUp}
                              onClick={() => onReorder(entry.key, -1)}
                              className="flex h-7 w-7 max-md:h-10 max-md:w-10 items-center justify-center rounded-md border border-subtle text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              data-testid={`plugin-move-down-${entry.key}`}
                              aria-label={tr("Move {label} down", { label })}
                              disabled={!canMoveDown}
                              onClick={() => onReorder(entry.key, 1)}
                              className="flex h-7 w-7 max-md:h-10 max-md:w-10 items-center justify-center rounded-md border border-subtle text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                          </span>
                        ) : null}
                        {onTogglePin ? (
                          <button
                            type="button"
                            data-testid={`plugin-pin-${entry.key}`}
                            aria-label={tr(pinned ? "Remove {label} from the bar" : "Show {label} in the bar", { label })}
                            title={tr(pinned ? "Remove from bar" : "Show in bar")}
                            aria-pressed={pinned}
                            onClick={() => onTogglePin(entry, pinned)}
                            className={`${arranging ? "max-md:hidden " : ""}inline-flex h-8 w-8 max-md:h-10 max-md:w-10 shrink-0 items-center justify-center rounded-md border transition-colors ${
                              pinned
                                ? "border-strong bg-surface-active text-accent"
                                : "border-subtle text-ink-dim hover:bg-hover hover:text-ink-primary"
                            }`}
                          >
                            <Pin className="h-3.5 w-3.5" fill={pinned ? "currentColor" : "none"} />
                          </button>
                        ) : null}
                        {row ? (
                          <span className={`${arranging ? "hidden md:flex" : "flex"} shrink-0 items-center gap-1`}>
                            <PluginSwitch row={row} switches={switches} />
                          </span>
                        ) : null}
                      </div>
                      {row ? <PluginQuestion row={row} switches={switches} /> : null}
                    </li>
                  );
                })}
                {addedRest.map(renderRow)}
              </ul>
              {pinnedOrderedCount > MOBILE_BAR_PLUGINS ? (
                <p className="text-[11px] text-ink-dim md:hidden" data-testid="plugin-bar-limit">
                  {tr("The bar on the phone shows the first two. Arrange changes the order.")}
                </p>
              ) : null}
            </div>
          )}
        </SurfaceSection>
        {showPool ? (
          <SurfaceSection label={tr("Plugin pool")} count={pool.length}>
            <div data-testid="plugin-gallery-pool">
              {switches.loading && pool.length === 0 ? (
                <p data-testid="plugin-pool-loading" className="px-1 py-2 text-[11px] text-ink-dim">{tr("Loading plugins…")}</p>
              ) : switches.error && pool.length === 0 ? (
                <div role="alert" data-testid="plugin-pool-error" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-surface/60 px-3 py-2 text-[11px] text-danger">
                  <span className="font-medium">{tr("Could not load plugins.")}</span>
                  <button type="button" data-testid="plugin-pool-retry" onClick={switches.reload} className={surfaceBtnClass}>{tr("Retry")}</button>
                  <details className="w-full text-[10px] text-ink-dim"><summary className="cursor-pointer select-none">{tr("Details")}</summary><p className="mt-1 break-words font-mono">{switches.error}</p></details>
                </div>
              ) : pool.length === 0 ? (
                <div data-testid="plugin-pool-empty" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2 text-[11px] text-ink-dim">
                  <span>{tr(q ? "No matching plugins in pool." : "No plugins available right now.")}</span>
                  {!q ? <button type="button" data-testid="plugin-pool-retry" onClick={switches.reload} className={surfaceBtnClass}>{tr("Retry")}</button> : null}
                </div>
              ) : (
                <ul className="flex flex-col gap-1.5" data-testid="plugin-gallery-pool-list">{pool.map(renderRow)}</ul>
              )}
            </div>
          </SurfaceSection>
        ) : null}
        {switches.error && pool.length > 0 ? <p role="alert" className="text-[11px] text-danger">{switches.error}</p> : null}
        {mine.length ? (
          <SurfaceSection label={tr("Yours, for all here")} count={mine.length}>
            <p className="mb-2 text-[11px] text-ink-secondary">{tr("Only you see these. Add one and everybody in this workspace can use it. What you saved in it stays with you.")}</p>
            <ul className="flex flex-col gap-1.5" data-testid="plugin-gallery-mine">
              {mine.map((row) => (
                <li key={row.id} className="flex min-h-9 items-center gap-3 rounded-lg border border-subtle bg-surface/60 px-3 py-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-main text-ink-secondary">
                    <RibbonGlyph icon={row.icon ? { kind: "symbol", value: row.icon } : undefined} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-primary">{tr(row.name || row.id)}</span>
                  <button type="button" data-testid={`plugin-share-${row.id}`} disabled={switches.busy === row.id} onClick={() => switches.share(row.id, "workspace")} className={surfaceBtnClass}>
                    {tr(row.changed ? "Update here" : "Add here")}
                  </button>
                </li>
              ))}
            </ul>
          </SurfaceSection>
        ) : null}
      </SurfaceShell>
    </div>
  );
}

export default PluginGalleryPanel;
