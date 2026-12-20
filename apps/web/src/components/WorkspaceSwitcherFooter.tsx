import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronsUpDown, Cloud, Globe, GripVertical, Home, LayoutGrid, Plus, Settings2, Share2, Users, WifiOff } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge, WsBadgeKind } from "../wsTree";
import { AdaptivePopover, isCoarsePointer } from "./ui/AdaptivePopover";
import { dropEdge } from "../sidebarPrefs";
import {
  loadWorkspaceOrder,
  moveWorkspaceId,
  moveWorkspaceIdByOffset,
  resolveWorkspaceOrder,
  saveWorkspaceOrder,
} from "../lib/workspaceOrder";

const badgeClass = (kind: WsBadgeKind): string => {
  const base = "shrink-0 inline-flex items-center gap-0.5 px-1 py-0.5 text-[9px]";
  if (kind === "hub") return `${base} text-ink-primary`;
  if (kind === "synced") return `${base} text-ink-secondary`;
  if (kind === "offline") return `${base} text-red-400`;
  return `${base} text-ink-dim`;
};

export const SyncBadge: React.FC<{ badge: WsBadge }> = ({ badge }) => {
  if (badge.kind === "local") return null;
  return (
    <span className={badgeClass(badge.kind)} title={badge.tooltip} aria-label={badge.tooltip}>
      {badge.kind === "synced" && <><Cloud className="w-2.5 h-2.5" />{badge.count > 0 && <span className="font-mono">{badge.count}</span>}</>}
      {badge.kind === "hub" && <Globe className="w-2.5 h-2.5" />}
      {badge.kind === "offline" && <WifiOff className="w-2.5 h-2.5" />}
    </span>
  );
};

export interface WorkspaceContextMenuProps {
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onWorkspaceRename?: (ws: string) => void;
  onWorkspaceDelete?: (ws: string) => void;
}

interface WorkspaceSwitcherFooterProps extends WorkspaceContextMenuProps {
  iconMode: boolean;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
}

const WIDTH_VAR = "--klanker-workspace-switcher-width";
const measuredWidthClass = "w-[var(--klanker-workspace-switcher-width,15rem)]";

/** Bottom-pinned Grokbot workspace switcher. Multi-workspace shells show the
 *  active workspace badge; a solo default workspace keeps only quiet settings
 *  and creation chrome. */
export function WorkspaceSwitcherFooter({
  workspaces,
  activeWs,
  badgeOf,
  iconMode,
  onSwitchWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceMenu,
}: WorkspaceSwitcherFooterProps) {
  const [open, setOpen] = useState(false);
  const [savedOrder, setSavedOrder] = useState<string[]>(() => loadWorkspaceOrder() || []);
  const [draggingId, setDraggingId] = useState("");
  const [dropIndicator, setDropIndicator] = useState<{ id: string; edge: "top" | "bottom" } | null>(null);
  const dragRef = useRef<string | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const soloGeneratedLocal = Boolean(
    workspaces.length === 1
    && activeWs
    && workspaces[0]?.id === activeWs.id
    && /^ws_[0-9a-f]{12}$/i.test(activeWs.id)
    && (!activeWs.sync_policy || activeWs.sync_policy === "local")
  );
  const fullChrome = workspaces.length > 1 || Boolean(activeWs && activeWs.id !== "default" && !soloGeneratedLocal);
  const wsLabel = activeWs?.label || activeWs?.id || "workspace";
  const activeBadge = activeWs ? badgeOf(activeWs) : null;
  const orderedWorkspaces = useMemo(() => resolveWorkspaceOrder(workspaces, savedOrder), [workspaces, savedOrder]);
  const orderedIds = useMemo(() => orderedWorkspaces.map((ws) => ws.id), [orderedWorkspaces]);
  const coarse = isCoarsePointer();

  useLayoutEffect(() => {
    if (!open || iconMode || typeof document === "undefined") return;
    const syncWidth = () => {
      const width = footerRef.current?.getBoundingClientRect().width || 0;
      if (width > 0) {
        document.documentElement.style.setProperty(WIDTH_VAR, `${Math.round(width)}px`);
      }
    };
    syncWidth();
    window.addEventListener("resize", syncWidth);
    const observer = typeof ResizeObserver === "function" && footerRef.current ? new ResizeObserver(syncWidth) : null;
    if (observer && footerRef.current) observer.observe(footerRef.current);
    return () => {
      window.removeEventListener("resize", syncWidth);
      observer?.disconnect();
    };
  }, [open, iconMode]);

  const persistOrder = (ids: string[]) => {
    saveWorkspaceOrder(ids);
    setSavedOrder(ids);
  };

  const clearDrag = () => {
    dragRef.current = null;
    setDraggingId("");
    setDropIndicator(null);
  };

  const reorderByKeyboard = (id: string, offset: number) => {
    const next = moveWorkspaceIdByOffset(orderedIds, id, offset);
    if (next.join("\0") !== orderedIds.join("\0")) persistOrder(next);
  };

  const dropLine = (edge: "top" | "bottom") => (
    <span
      aria-hidden
      data-drop-indicator={edge}
      className={`pointer-events-none absolute left-1 right-1 z-10 flex items-center ${edge === "top" ? "-top-px" : "-bottom-px"}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent shadow-[0_0_4px] shadow-accent" />
      <span className="h-0.5 flex-1 rounded-full bg-accent shadow-[0_0_4px] shadow-accent" />
    </span>
  );

  const menu = (
    <>
      <div className="px-2 pt-2 pb-1 text-[10px] uppercase tracking-wider text-ink-dim">workspaces</div>
      <div className="max-h-64 overflow-y-auto pb-1" data-testid="workspace-switcher-list">
        {orderedWorkspaces.map((w) => {
          const label = w.label || w.id;
          const active = activeWs?.id === w.id;
          const badge = badgeOf(w);
          const edge = dropIndicator?.id === w.id ? dropIndicator.edge : null;
          return (
            <button
              key={w.id}
              type="button"
              data-workspace-row="true"
              data-workspace-id={w.id}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onWorkspaceMenu?.(e, w, () => setOpen(false));
              }}
              draggable={!coarse}
              onDragStart={(e) => {
                e.stopPropagation();
                dragRef.current = w.id;
                setDraggingId(w.id);
                try {
                  e.dataTransfer?.setData("text/plain", w.id);
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                } catch { /* jsdom */ }
              }}
              onDragEnd={clearDrag}
              onDragOver={(e) => {
                const dragId = dragRef.current;
                if (!dragId || dragId === w.id) return;
                e.preventDefault();
                e.stopPropagation();
                try {
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                } catch { /* jsdom */ }
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setDropIndicator({ id: w.id, edge: dropEdge(e.clientY, rect) });
              }}
              onDrop={(e) => {
                const dragId = dragRef.current;
                if (!dragId) return;
                e.preventDefault();
                e.stopPropagation();
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                const edge = dropEdge(e.clientY, rect);
                if (dragId !== w.id) persistOrder(moveWorkspaceId(orderedIds, dragId, w.id, edge));
                clearDrag();
              }}
              onKeyDown={(e) => {
                if (!e.altKey) return;
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  e.stopPropagation();
                  reorderByKeyboard(w.id, -1);
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  e.stopPropagation();
                  reorderByKeyboard(w.id, 1);
                }
              }}
              onClick={() => {
                setOpen(false);
                onSwitchWorkspace(w.id);
              }}
              aria-label={`Switch to workspace ${label}`}
              className={`group/ws relative flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong ${active ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"} ${draggingId === w.id ? "opacity-40" : ""}`}
            >
              {edge && dropLine(edge)}
              <span className="inline-flex w-3 shrink-0 justify-center text-ink-dim opacity-0 transition-opacity group-hover/ws:opacity-70 group-focus-within/ws:opacity-70" aria-hidden>
                <GripVertical className="h-3 w-3" />
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {w.is_home && (
                <span className="shrink-0 inline-flex items-center gap-0.5 px-1 py-0.5 text-[9px] text-ink-secondary" title="Home workspace" aria-label="Home workspace" data-testid="workspace-home-badge">
                  <Home className="h-2.5 w-2.5" />Home
                </span>
              )}
              {badge.kind !== "local" && <SyncBadge badge={badge} />}
              <span className="inline-flex w-4 shrink-0 justify-center">{active && <Check className="h-3.5 w-3.5" />}</span>
            </button>
          );
        })}
        {orderedWorkspaces.length === 0 && <div className="px-2 py-3 text-ink-dim">no workspaces yet</div>}
      </div>
      <div className="mt-1 border-t border-subtle py-1">
        <button
          type="button"
          disabled={!activeWs}
          onClick={() => {
            setOpen(false);
            if (activeWs) onWorkspaceSettings(activeWs.id);
          }}
          className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50"
        >
          <Settings2 className="h-3.5 w-3.5" /> Workspace settings
        </button>
        {onWorkspaceShare && (
          <button
            type="button"
            disabled={!activeWs}
            onClick={() => {
              setOpen(false);
              if (activeWs) onWorkspaceShare(activeWs.id);
            }}
            className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50"
          >
            <Share2 className="h-3.5 w-3.5" /> Share / Invite
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onNewWorkspace();
          }}
          className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary"
        >
          <Plus className="h-3.5 w-3.5" /> New workspace
        </button>
        {onJoinWorkspace && (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onJoinWorkspace();
            }}
            className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary"
          >
            <Users className="h-3.5 w-3.5" /> Join shared workspace
          </button>
        )}
      </div>
    </>
  );

  const contextMenu = (e: React.MouseEvent) => {
    if (!activeWs) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!onWorkspaceMenu) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    onWorkspaceMenu(e, activeWs, () => setOpen(false));
  };

  if (iconMode) {
    return (
      <div className="flex w-full shrink-0 justify-center border-t border-subtle p-2" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="start"
          widthClass="w-60"
          trigger={
            <button
              type="button"
              aria-label="Switch workspace"
              title="Switch workspace"
              className="flex h-8 w-8 items-center justify-center rounded-md border border-subtle bg-surface font-mono text-[11px] font-semibold text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
          }
        >
          {menu}
        </AdaptivePopover>
      </div>
    );
  }

  if (!fullChrome) {
    return (
      <div ref={footerRef} className="flex h-10 w-full shrink-0 items-center gap-1 border-t border-subtle px-2" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
        <button
          type="button"
          disabled={!activeWs}
          onClick={() => activeWs && onWorkspaceSettings(activeWs.id)}
          className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left font-mono text-[10px] text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-50"
        >
          Workspace settings
        </button>
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="end"
          widthClass={measuredWidthClass}
          trigger={
            <button
              type="button"
              aria-label="Workspace menu"
              title="Workspace menu"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          }
        >
          {menu}
        </AdaptivePopover>
      </div>
    );
  }

  return (
    <div ref={footerRef} className="flex h-12 w-full shrink-0 items-stretch border-t border-subtle py-1.5" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
      <AdaptivePopover
        open={open}
        onOpenChange={setOpen}
        side="top"
        align="start"
        widthClass={measuredWidthClass}
        trigger={
          <button
            type="button"
            aria-label="Switch workspace"
            title={wsLabel}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong"
          >
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-primary">{wsLabel}</span>
            {activeBadge && activeBadge.kind !== "local" && <SyncBadge badge={activeBadge} />}
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          </button>
        }
      >
        {menu}
      </AdaptivePopover>
    </div>
  );
}
