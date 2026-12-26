import React, { useEffect, useMemo, useState } from "react";
import { AlertCircle, Check, GripVertical, Home, Lock, Pencil, Plus, RefreshCw, Settings2, Share2, Trash2, Users, WifiOff } from "lucide-react";
import type { SyncStatus, WorkspaceRow } from "../types/klanker";
import type { WsBadge, WsBadgeKind } from "../wsTree";
import { isCoarsePointer } from "./ui/AdaptivePopover";
import { dropEdge } from "../sidebarPrefs";
import {
  loadWorkspaceOrder,
  moveWorkspaceId,
  moveWorkspaceIdByOffset,
  resolveWorkspaceOrder,
  saveWorkspaceOrder,
} from "../lib/workspaceOrder";
import { t as tr, useI18n } from "../i18n";

const badgeClass = (kind: WsBadgeKind): string => {
  const base = "shrink-0 inline-flex items-center gap-0.5 px-1 py-0.5 text-[9px]";
  if (kind === "offline") return `${base} text-red-400`;
  if (kind === "stalled") return `${base} text-amber-400`;
  if (kind === "shared") return `${base} text-ink-secondary`;
  return `${base} text-ink-dim`;
};

export const SyncBadge: React.FC<{ badge: WsBadge }> = ({ badge }) => {
  useI18n();
  if (badge.kind === "none") return null;
  return (
    <span className={badgeClass(badge.kind)} title={badge.tooltip} aria-label={badge.tooltip} data-sync-badge={badge.kind}>
      {badge.kind === "syncing" && <RefreshCw className="h-2.5 w-2.5 animate-spin" />}
      {badge.kind === "stalled" && <AlertCircle className="h-2.5 w-2.5" />}
      {badge.kind === "shared" && <><Users className="h-2.5 w-2.5" />{badge.count > 1 && <span className="font-mono">{badge.count}</span>}</>}
      {badge.kind === "local" && <Lock className="h-2.5 w-2.5" />}
      {badge.kind === "offline" && <WifiOff className="h-2.5 w-2.5" />}
    </span>
  );
};

export function syncProgressActive(syncStatus: SyncStatus | null | undefined): boolean {
  if (!syncStatus) return false;
  if (syncStatus.phase === "error") return true;
  if (syncStatus.phase === "stalled") return true;
  if (syncStatus.phase === "waiting") return false;
  const total = Math.max(0, Number(syncStatus.total_count || 0));
  const synced = Math.max(0, Number(syncStatus.synced_count || 0));
  const pending = Math.max(0, Number(syncStatus.user_plane?.pending_ops || 0));
  if (syncStatus.phase === "offline") return total > 0 && synced < total;
  if (syncStatus.phase === "bootstrapping") {
    if (total > 0 && synced >= total) return false;
    return Boolean(syncStatus.hub_connected) && (total === 0 || synced < total);
  }
  if (syncStatus.phase === "syncing") {
    return (total > 0 && synced < total) || (Boolean(syncStatus.hub_connected) && pending > 0);
  }
  return false;
}

export function syncProgressLabel(syncStatus: SyncStatus | null | undefined): string {
  if (!syncStatus) return "";
  if (syncStatus.phase === "error") return tr("Sync issue");
  if (syncStatus.phase === "stalled") return tr("Sync stalled");
  if (syncStatus.phase === "offline") return tr("Sync offline");
  const total = Math.max(0, Number(syncStatus.total_count || 0));
  const synced = Math.max(0, Number(syncStatus.synced_count || 0));
  if (total > 0 && synced < total) return tr("Sync {synced}/{total}", { synced, total });
  return tr("Sync…");
}

export const SyncProgressPill: React.FC<{ syncStatus: SyncStatus | null | undefined; className?: string; onClick?: () => void }> = ({ syncStatus, className = "", onClick }) => {
  useI18n();
  if (!syncProgressActive(syncStatus)) return null;
  const label = syncProgressLabel(syncStatus);
  const phase = syncStatus?.phase;
  const workspaceErrDetail = Object.values(syncStatus?.workspaces ?? {}).map((workspace) => workspace?.error).find(Boolean);
  const errDetail = syncStatus?.user_plane?.error || workspaceErrDetail;
  const tone = phase === "error"
    ? "text-red-400 border-red-400/40"
    : phase === "stalled"
      ? "text-amber-400 border-amber-400/40"
      : phase === "offline"
        ? "text-amber-400/90"
        : "text-ink-dim";
  const title = errDetail ? `${label} — ${errDetail}` : label;
  const baseClass = `inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-full border border-subtle bg-surface px-1.5 py-0.5 text-[9px] ${tone} ${className}`;
  const inner = (
    <>
      {(phase === "error" || phase === "stalled") && <AlertCircle className="h-2.5 w-2.5 shrink-0" />}
      {phase === "offline" && <WifiOff className="h-2.5 w-2.5 shrink-0" />}
      {phase !== "error" && phase !== "offline" && phase !== "stalled" && (
        (phase === "syncing" || phase === "bootstrapping") && Number(syncStatus?.ops_total || 0) > 0 ? (
          <span className="h-1 w-7 overflow-hidden rounded-full bg-hover shrink-0" data-testid="sync-pill-progress-bar" aria-hidden>
            <span
              className="block h-full rounded-full bg-accent transition-all"
              style={{ width: `${Math.max(6, Math.min(100, Math.round((Number(syncStatus?.ops_done || 0) / Number(syncStatus?.ops_total || 1)) * 100)))}%` }}
            />
          </span>
        ) : (
          <RefreshCw className="h-2.5 w-2.5 shrink-0 animate-spin" />
        )
      )}
      <span className="font-mono truncate whitespace-nowrap">{label}</span>
    </>
  );
  if (onClick) {
    return (
      <span
        role="button"
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            onClick();
          }
        }}
        className={`${baseClass} cursor-pointer hover:border-strong transition-colors`}
        data-testid="sync-progress-pill"
        aria-label={label}
        title={title}
      >
        {inner}
      </span>
    );
  }
  return (
    <span
      className={baseClass}
      data-testid="sync-progress-pill"
      aria-label={label}
      title={title}
    >
      {inner}
    </span>
  );
};

export interface WorkspaceContextMenuProps {
  workspaces: WorkspaceRow[];
  /** Fleet-wide calm-sync projection; optional for older shell consumers. */
  syncStatus?: SyncStatus | null;
  activeWs: WorkspaceRow | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onWorkspaceRename?: (ws: string) => void;
  onWorkspaceDelete?: (ws: string) => void;
  onOpenSync?: () => void;
}

export interface WorkspaceSwitcherMenuProps extends WorkspaceContextMenuProps {
  onClose?: () => void;
  /** Bottom-sheet presentation gets 44px rows; desktop popovers stay dense. */
  touch?: boolean;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
  showSyncPill?: boolean;
}

const WORKSPACE_ORDER_EVENT = "klanker:workspace-order-changed";

function useSavedWorkspaceOrder(): [string[], (ids: string[]) => void] {
  const [savedOrder, setSavedOrder] = useState<string[]>(() => loadWorkspaceOrder() || []);

  useEffect(() => {
    const sync = () => setSavedOrder(loadWorkspaceOrder() || []);
    window.addEventListener("storage", sync);
    window.addEventListener(WORKSPACE_ORDER_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(WORKSPACE_ORDER_EVENT, sync);
    };
  }, []);

  const persistOrder = (ids: string[]) => {
    saveWorkspaceOrder(ids);
    setSavedOrder(ids);
    window.dispatchEvent(new Event(WORKSPACE_ORDER_EVENT));
  };

  return [savedOrder, persistOrder];
}

/** Shared workspace switcher content. The shell decides whether this sits in
 *  an AdaptivePopover (desktop) or a BottomSheet (mobile); ordering, labels,
 *  badges and workspace actions have exactly this one implementation. */
export function WorkspaceSwitcherMenu({
  workspaces,
  activeWs,
  syncStatus,
  badgeOf,
  onSwitchWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceRename,
  onWorkspaceDelete,
  onOpenSync,
  onWorkspaceMenu,
  onClose,
  touch = false,
  showSyncPill = true,
}: WorkspaceSwitcherMenuProps) {
  useI18n();
  const [savedOrder, persistOrder] = useSavedWorkspaceOrder();
  const [draggingId, setDraggingId] = useState("");
  const [dropIndicator, setDropIndicator] = useState<{ id: string; edge: "top" | "bottom" } | null>(null);
  const dragRef = React.useRef<string | null>(null);
  const orderedWorkspaces = useMemo(() => resolveWorkspaceOrder(workspaces, savedOrder), [workspaces, savedOrder]);
  const orderedIds = useMemo(() => orderedWorkspaces.map((ws) => ws.id), [orderedWorkspaces]);
  const coarse = isCoarsePointer();
  const close = () => onClose?.();
  const rowMinHeight = touch ? "min-h-[44px]" : "min-h-9";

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

  return (
    <>
      <div className="flex items-center justify-between gap-2 px-3 pt-2 pb-1">
        <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("workspaces")}</div>
        {showSyncPill && (
          <SyncProgressPill
            syncStatus={syncStatus}
            onClick={onOpenSync ? () => {
              close();
              onOpenSync();
            } : undefined}
          />
        )}
      </div>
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
              data-active={active ? "true" : undefined}
              aria-current={active ? "true" : undefined}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onWorkspaceMenu?.(e, w, close);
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
                onSwitchWorkspace(w.id);
              }}
              aria-label={tr("Switch to workspace {label}", { label })}
              className={`group/ws relative flex ${rowMinHeight} w-full items-center gap-2 pl-3.5 pr-2.5 py-1.5 text-left font-mono text-[11px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong ${active ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"} ${draggingId === w.id ? "opacity-40" : ""}`}
            >
              {edge && dropLine(edge)}
              <span className="pointer-events-none absolute left-0.5 top-1/2 inline-flex -translate-y-1/2 text-ink-dim opacity-0 transition-opacity group-hover/ws:opacity-60 group-focus-within/ws:opacity-60" aria-hidden>
                <GripVertical className="h-2.5 w-2.5" />
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {w.is_home && (
                <span className="shrink-0 inline-flex items-center gap-0.5 px-1 py-0.5 text-[9px] text-ink-secondary" title={tr("Home workspace")} aria-label={tr("Home workspace")} data-testid="workspace-home-badge">
                  <Home className="h-2.5 w-2.5" />{tr("Home")}
                </span>
              )}
              <SyncBadge badge={badge} />
              <span className="inline-flex w-4 shrink-0 justify-center">{active && <Check className="h-3.5 w-3.5" />}</span>
            </button>
          );
        })}
        {orderedWorkspaces.length === 0 && <div className="px-3 py-3 text-ink-dim">{tr("no workspaces yet")}</div>}
      </div>
      <div className="mt-1 border-t border-subtle py-1">
        <button
          type="button"
          disabled={!activeWs}
          onClick={() => {
            close();
            if (activeWs) onWorkspaceSettings(activeWs.id);
          }}
          className={`flex ${rowMinHeight} w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50`}
        >
          <Settings2 className="h-3.5 w-3.5" /> {tr("Workspace settings")}
        </button>
        {onWorkspaceShare && (
          <button
            type="button"
            disabled={!activeWs}
            onClick={() => {
              close();
              if (activeWs) onWorkspaceShare(activeWs.id);
            }}
            className={`flex ${rowMinHeight} w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50`}
          >
            <Share2 className="h-3.5 w-3.5" /> {tr("Share / Invite")}
          </button>
        )}
        {touch && activeWs && onWorkspaceRename && (
          <button
            type="button"
            data-testid="mobile-ws-rename"
            onClick={() => {
              close();
              onWorkspaceRename(activeWs.id);
            }}
            className={`flex ${rowMinHeight} w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary`}
          >
            <Pencil className="h-3.5 w-3.5 shrink-0" /> {tr("Rename workspace")}
          </button>
        )}
        {touch && activeWs && onWorkspaceDelete && (
          <button
            type="button"
            data-testid="mobile-ws-delete"
            disabled={Boolean(activeWs.is_home)}
            onClick={() => {
              close();
              onWorkspaceDelete(activeWs.id);
            }}
            className={`flex ${rowMinHeight} w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover disabled:opacity-50 ${activeWs.is_home ? "text-ink-secondary" : "text-red-400"}`}
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0" /> {activeWs.is_home ? tr("Delete / Leave (move Home first)") : tr("Delete / Leave")}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            close();
            onNewWorkspace();
          }}
          className={`flex ${rowMinHeight} w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary`}
        >
          <Plus className="h-3.5 w-3.5" /> {tr("New workspace")}
        </button>
        {onJoinWorkspace && (
          <button
            type="button"
            onClick={() => {
              close();
              onJoinWorkspace();
            }}
            className={`flex ${rowMinHeight} w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary`}
          >
            <Users className="h-3.5 w-3.5" /> {tr("Join shared workspace")}
          </button>
        )}
      </div>
    </>
  );
}
