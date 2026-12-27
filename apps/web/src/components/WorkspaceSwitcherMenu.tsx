import React from "react";
import { AlertCircle, Lock, RefreshCw, Users, WifiOff } from "lucide-react";
import type { SyncStatus, WorkspaceRow } from "../types/klanker";
import type { WsBadge, WsBadgeKind } from "../wsTree";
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
  // Only an honest active transfer earns the pill. local/synced/waiting/
  // offline/stalled-with-nothing-moving stay calm — never a noisy spinner.
  if (syncStatus.phase === "syncing" || syncStatus.phase === "bootstrapping") {
    const total = Math.max(0, Number(syncStatus.total_count || 0));
    const synced = Math.max(0, Number(syncStatus.synced_count || 0));
    if (total > 0) return synced < total || Number(syncStatus.ops_total ?? 0) > 0;
    return syncStatus.phase === "bootstrapping" || Number(syncStatus.ops_total ?? 0) > 0;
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

const WorkspaceSwitcherMenuContent = React.lazy(async () => {
  const mod = await import("./WorkspaceSwitcherMenuContent");
  return { default: mod.WorkspaceSwitcherMenu };
});

export function WorkspaceSwitcherMenu(props: WorkspaceSwitcherMenuProps) {
  return (
    <React.Suspense fallback={null}>
      <WorkspaceSwitcherMenuContent {...props} />
    </React.Suspense>
  );
}
