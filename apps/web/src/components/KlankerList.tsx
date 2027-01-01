import React, { useEffect, useRef, useState } from "react";
import { Archive, Search, Settings2, Share2, Trash2, UserPlus, X } from "lucide-react";
import { WorkspaceHosts, WorkspaceRow, type TeamManifest } from "../types/klanker";
import { KlankerMark } from "./KlankerMark";
import { wsSyncBadge } from "../wsTree";
import { personaVisibleLabel } from "../firstPersona";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { WorkspaceSwitcherFooter } from "./WorkspaceSwitcherFooter";
import { PullToRefreshIndicator } from "./PullToRefreshIndicator";
import { usePullToRefresh } from "../hooks/usePullToRefresh";
import { PersonaAvatar } from "./PersonaAvatar";
import type { BlockLook, PersonaPicture } from "../activity/appearance";

export interface SessionRow {
  chatId: string;
  session: string;
  label: string;
  pending: boolean;
  host?: string;
  branch?: string;
  repo?: string;
  wip_unpushed?: boolean;
  last_active?: string;
  last_message?: string;
  last_role?: "user" | "assistant";
  created_at?: string;
  kind?: string;
  ephemeral?: boolean;
  mission?: boolean;
  parent_session?: string;
  channel?: string;
  /** Relay-stamped unified-history origin channel (agents-relay). Wins over
   *  the legacy `channel` field when both are present. */
  origin_channel?: string;
  /** Team persona id for a team chat. */
  team?: string;
  /** Agent the chat belongs to. */
  persona?: string;
}

export interface PersonaRow {
  id: string;
  name?: string;
  role?: string;
  unread?: number;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
  team?: TeamManifest;
}

export interface SessionFocusTarget {
  nonce: number;
  ws: string;
  persona: string;
  id: string;
}

export interface SidebarAttentionRow {
  ws: string;
  personaId: string;
  personaName: string;
  chatId: string;
  session: string;
  label: string;
  state: "waiting-for-user" | "running";
}

/** One live/pinned background mission row in the sidebar's Active Missions
 *  section. Fed from /v1/workspaces/<ws>/jobs plus active A2A threads. */
export interface ActiveMissionRow {
  id: string;
  title: string;
  status: "running" | "waiting" | "done" | string;
  ws?: string;
  pinned?: boolean;
}

interface KlankerListProps {
  workspaces: WorkspaceRow[];
  wsHostsOf: (ws: string) => WorkspaceHosts | undefined;
  personasOf: (ws: string) => PersonaRow[] | undefined;
  sessionRowsOf: (ws: string, persona: string) => SessionRow[] | undefined;
  sessionsLoadingByPersona?: Record<string, boolean>;
  selWs: string;
  selPersona: string;
  openChatId: string | null;
  width: number;
  collapsed: boolean;
  onResize: (width: number) => void;
  onToggleCollapse: () => void;
  onExpandWs: (ws: string) => void;
  onExpandPersona: (ws: string, persona: string) => void;
  onSelectChat: (ws: string, persona: string, chatId: string) => void;
  onSelectPersona?: (ws: string, persona: string) => void;
  onNewChat: (ws: string, persona: string) => void;
  onDeleteChat: (ws: string, persona: string, row: SessionRow) => void;
  onRenameChat?: (ws: string, persona: string, row: SessionRow, title: string) => void;
  onPrefetchSession?: (ws: string, persona: string, session: string) => void;
  onForkChat?: (ws: string, persona: string, row: SessionRow) => void;
  onExportChat?: (ws: string, persona: string, row: SessionRow, format: "md" | "json") => void;
  onCopyChat?: (ws: string, persona: string, row: SessionRow, format: "md" | "json") => void;
  onCopySessionId?: (ws: string, persona: string, row: SessionRow) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onDeleteWorkspace: (ws: string) => void;
  onDeleteWorkspacePermanently?: (ws: string) => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onNewPersona: (ws: string) => void;
  onDeletePersona: (ws: string, persona: string) => void;
  onEditPersona?: (ws: string, persona: string) => void;
  onSelectWorkspace?: (ws: string) => void;
  onOpenPalette?: () => void;
  focusSession?: SessionFocusTarget | null;
  emptyNote?: string;
  loading?: boolean;
  onRefresh?: () => void | Promise<void>;
  offlineCached?: boolean;
  sessionActivity?: (row: { workspace: string; personaId: string; personaName: string; session: string }) => React.ReactNode;
  personaAvatar?: (row: {
    workspace: string;
    personaId: string;
    personaName: string;
    session: string;
    size: number;
    appearance?: BlockLook;
    avatar?: PersonaPicture | null;
  }) => React.ReactNode;
  sessionUnread?: (ws: string, persona: string, row: SessionRow) => boolean;
  openSessionKey?: string;
  attentionRows?: SidebarAttentionRow[];
  /** HERDER-UI-FINAL: display name of the one primary Herder Klanker. */
  herderName?: string;
  /** Live/pinned background mission rows for the Active Missions section. */
  activeMissions?: ActiveMissionRow[];
  /** 1-click archive of a done/pinned mission row. */
  onArchiveMission?: (id: string) => void;
  /** Escape Hatch: open the worker's direct view / Mission Control. */
  onOpenMission?: (mission: ActiveMissionRow) => void;
  /** Clicking the Herder entry returns to the primary Herder main stream. */
  onSelectHerder?: () => void;
  /** Power-user multi-klanker switcher entries. Hidden entirely when <= 1. */
  userKlankers?: { id: string; name: string }[];
}

const QUIET_LOOK: BlockLook = { seed: 1, hue: 0, eye: 1 };

const MISSION_STATUS_STYLE: Record<string, string> = {
  running: "border-accent text-accent",
  waiting: "border-amber-500 text-amber-500",
  done: "border-strong text-ink-muted",
};

/** Sidebar: one Herder entry, the Active Missions lane, and the workspace
 *  switcher. Old sessions stay 1-click reachable through the Ctrl/⌘K
 *  Omnisearch palette — the persona tree and chat dump are gone for good. */
const KlankerListBase: React.FC<KlankerListProps> = (props) => {
  const {
    workspaces, wsHostsOf, personasOf, selWs, selPersona,
    width, collapsed, onResize, onToggleCollapse, onExpandWs,
    onSelectPersona,
    onNewWorkspace, onJoinWorkspace, onDeleteWorkspace, onDeleteWorkspacePermanently, onWorkspaceSettings, onWorkspaceShare, onNewPersona,
    onSelectWorkspace, onOpenPalette, emptyNote, loading = false,
    onRefresh,
    offlineCached = false,
    herderName,
    activeMissions = [],
    onArchiveMission,
    onOpenMission,
    onSelectHerder,
    userKlankers = [],
  } = props;
  const [isDragging, setIsDragging] = useState(false);
  const resizing = useRef(false);
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window === "undefined" || window.innerWidth >= 768);
  const sidebarPull = usePullToRefresh(() => onRefresh?.(), { enabled: !desktopViewport && Boolean(onRefresh) });
  const { openMenu } = useContextMenu();

  const activeWs = workspaces.find((w) => w.id === selWs) ?? workspaces[0] ?? null;

  useEffect(() => {
    const syncViewport = () => setDesktopViewport(window.innerWidth >= 768);
    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, []);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!resizing.current) return;
      onResize(Math.max(208, Math.min(420, e.clientX)));
    };
    const up = () => {
      resizing.current = false;
      setIsDragging(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [onResize]);

  const widthClasses = collapsed
    ? "md:w-[52px] md:min-w-[52px] md:max-w-[52px]"
    : "md:w-[var(--sidebar-width)] md:min-w-[208px] md:max-w-[min(420px,30vw)]";
  const iconMode = collapsed && desktopViewport;

  const workspaceMenuItems = (w: WorkspaceRow): ContextMenuItem[] => [
    { id: "new-persona", label: "New Agent", icon: <UserPlus className="h-3.5 w-3.5" />, onSelect: () => onNewPersona(w.id) },
    { id: "workspace-settings", label: "Workspace settings", icon: <Settings2 className="h-3.5 w-3.5" />, onSelect: () => onWorkspaceSettings(w.id) },
    { id: "share-invite", label: "Share / Invite", icon: <Share2 className="h-3.5 w-3.5" />, disabled: !onWorkspaceShare, onSelect: () => onWorkspaceShare?.(w.id) },
    { id: "workspace-separator", separator: true },
    {
      id: "archive-workspace",
      label: w.is_home ? "Archive workspace (move Home first)" : "Archive workspace",
      icon: <Archive className="h-3.5 w-3.5" />,
      disabled: !!w.is_home,
      onSelect: () => onDeleteWorkspace(w.id),
    },
    {
      id: "delete-workspace",
      label: w.is_home ? "Delete permanently (move Home first)" : "Delete permanently",
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: !!w.is_home,
      onSelect: () => (onDeleteWorkspacePermanently ?? onDeleteWorkspace)(w.id),
    },
  ];

  const primaryPersona = activeWs ? personasOf(activeWs.id)?.[0] : undefined;
  const displayHerderName =
    herderName ||
    (primaryPersona ? personaVisibleLabel(primaryPersona) : "") ||
    "Klanker";
  const runningCount = activeMissions.filter((m) => m.status === "running" || m.status === "waiting").length;

  const selectHerder = () => {
    if (onSelectHerder) {
      onSelectHerder();
      return;
    }
    if (activeWs && primaryPersona && onSelectPersona) onSelectPersona(activeWs.id, primaryPersona.id);
  };

  const herderAvatar = (size: number) => (
    <PersonaAvatar state="idle" look={primaryPersona?.appearance ?? QUIET_LOOK} size={size} slot="sidebar" />
  );

  const renderMissionRow = (mission: ActiveMissionRow) => {
    const statusStyle = MISSION_STATUS_STYLE[(mission.status || "").toLowerCase()] || "border-strong text-ink-muted";
    const archivable = mission.status === "done" || mission.pinned;
    return (
      <div
        key={mission.id}
        data-mission-row={mission.id}
        data-mission-status={mission.status}
        className="group/mission mx-1.5 flex items-center rounded-md transition-colors hover:bg-hover"
      >
        <button
          type="button"
          onClick={() => onOpenMission?.(mission)}
          title={mission.title}
          className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary"
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${mission.status === "running" ? "bg-accent" : mission.status === "waiting" ? "bg-amber-500" : "bg-ink-dim"}`} />
          <span className="min-w-0 flex-1 truncate">{mission.title}</span>
          {mission.ws && <span className="shrink-0 rounded-full border border-subtle px-1 text-[8px] text-ink-dim">{mission.ws}</span>}
          <span className={`shrink-0 rounded-full border px-1.5 text-[8px] uppercase leading-3 ${statusStyle}`}>{mission.status}</span>
        </button>
        {archivable && onArchiveMission && (
          <button
            type="button"
            aria-label={`Archive mission ${mission.title}`}
            title="Archive mission"
            onClick={() => onArchiveMission(mission.id)}
            className="mr-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-dim transition-opacity hover:bg-hover hover:text-ink-primary md:opacity-0 md:group-hover/mission:opacity-100"
          >
            <Archive className="h-3 w-3" />
          </button>
        )}
      </div>
    );
  };

  return (
    <aside
      data-testid={collapsed ? "sidebar-collapsed" : "klanker-sidebar"}
      data-collapsed={collapsed ? "true" : "false"}
      aria-label="Workspace navigation"
      style={{
        "--sidebar-width": `${width}px`,
        transition: isDragging ? "none" : "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
      } as React.CSSProperties}
      className={`sidebar-shell-motion relative h-full w-[80vw] max-w-72 ${widthClasses} shrink-0 flex flex-col border-r border-subtle bg-main select-none overflow-hidden`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        onPointerDown={(e) => {
          resizing.current = true;
          setIsDragging(true);
          e.preventDefault();
        }}
        className={`absolute -right-1 top-0 z-20 hidden h-full w-2 cursor-col-resize md:block hover:bg-strong ${collapsed ? "md:hidden" : ""}`}
      />

      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-11 shrink-0 items-center border-b border-subtle" data-testid="sidebar-logo-bar">
          <button
            type="button"
            onClick={onToggleCollapse}
            title={desktopViewport ? (iconMode ? "Expand sidebar (Ctrl/⌘ B)" : "Collapse sidebar (Ctrl/⌘ B)") : "Close navigation"}
            aria-label={desktopViewport ? (iconMode ? "Expand sidebar" : "Collapse sidebar") : "Close navigation"}
            className="flex h-11 min-w-0 flex-1 items-center outline-none transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong md:w-full"
          >
            <span className="flex h-11 w-[52px] shrink-0 items-center justify-center">
              <KlankerMark size={26} className="shrink-0" />
            </span>
          </button>
          {!desktopViewport ? (
            <button
              type="button"
              onClick={onToggleCollapse}
              title="Close navigation"
              aria-label="Close navigation"
              className="flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        <div className="shrink-0 border-b border-subtle px-2 py-1.5">
          <button
            type="button"
            onClick={() => onOpenPalette?.()}
            title="Search (⌘K)"
            aria-label="Search"
            data-testid="sidebar-search-trigger"
            className={`sidebar-action-surface flex h-11 items-center gap-2 rounded-md border border-subtle bg-elevated px-3 font-mono text-[11px] text-ink-dim transition-colors hover:border-strong hover:text-ink-primary md:h-8 ${iconMode ? "w-9 justify-center px-0" : "w-full"}`}
          >
            <Search className="h-3.5 w-3.5 shrink-0" />
            {!iconMode && <span className="min-w-0 flex-1 truncate text-left">Search (⌘K)</span>}
          </button>
        </div>

        {iconMode ? (
          <div className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto overscroll-y-contain py-2">
            <button
              type="button"
              onClick={selectHerder}
              title={displayHerderName}
              aria-label={`Herder ${displayHerderName}`}
              data-testid="herder-home-entry"
              className="relative flex h-10 w-10 items-center justify-center rounded-lg transition-colors hover:bg-hover"
            >
              {herderAvatar(32)}
              {runningCount > 0 && <span className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-accent" title={`${runningCount} active`} />}
            </button>
          </div>
        ) : (
          <div ref={sidebarPull.ref} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain" data-sidebar-scroll="true" {...sidebarPull.bind}>
            <PullToRefreshIndicator distance={sidebarPull.distance} armed={sidebarPull.armed} refreshing={sidebarPull.refreshing} />
            {offlineCached && (
              <div className="mx-1.5 mb-1 mt-1 shrink-0 rounded-md border border-amber-500/50 px-2 py-1 font-mono text-[9px] uppercase tracking-wider text-amber-500" data-testid="sidebar-offline-cached">
                OFFLINE · CACHED
              </div>
            )}

            {!activeWs && loading && (
              <div className="px-3 py-2" data-testid="sidebar-loading">
                <p className="font-mono text-[11px] text-ink-dim">starting Klanker…</p>
                <div className="mt-2 flex flex-col gap-1.5">
                  <div className="h-6 animate-pulse rounded-md bg-surface" />
                  <div className="h-6 animate-pulse rounded-md bg-surface" />
                </div>
              </div>
            )}
            {!activeWs && !loading && <p className={`px-3 py-2 font-mono text-[11px] ${emptyNote ? "text-red-400" : "text-ink-dim"}`}>{emptyNote || "no workspaces yet — create one."}</p>}

            {activeWs && (
              <>
                {/* Section 1 — Dein Klanker: the one fixed Herder entry. */}
                <div className="shrink-0 pt-1.5">
                  <div className="mx-1.5 flex items-center rounded-lg transition-colors hover:bg-hover">
                    <button
                      type="button"
                      onClick={selectHerder}
                      title={displayHerderName}
                      data-testid="herder-home-entry"
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left md:min-h-9"
                    >
                      <span className="relative shrink-0">
                        {herderAvatar(24)}
                        {runningCount > 0 && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-accent" title={`${runningCount} active`} data-active-worker-dot="true" />}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium text-ink-primary">
                        {displayHerderName}
                      </span>
                      {runningCount > 0 && (
                        <span className="min-w-4 shrink-0 rounded-full bg-accent px-1 text-center font-mono text-[9px] text-accent-ink" title="active missions" data-active-count-badge="true">
                          {runningCount} active
                        </span>
                      )}
                    </button>
                  </div>
                  {userKlankers.length > 1 && (
                    <div className="mx-1.5 mt-0.5 flex flex-col gap-px" data-testid="herder-switcher">
                      {userKlankers.map((k) => (
                        <button
                          key={k.id}
                          type="button"
                          onClick={() => activeWs && onSelectPersona?.(activeWs.id, k.id)}
                          className={`rounded-md px-2 py-1 text-left font-mono text-[10px] transition-colors hover:bg-hover ${selPersona === k.id ? "text-ink-primary" : "text-ink-dim"}`}
                        >
                          {k.name || k.id}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 2 — Active Missions: running/waiting/pinned jobs. */}
                <div className="mt-2 flex min-h-0 flex-1 flex-col" data-testid="active-missions-section">
                  <div className="shrink-0 px-3 pb-1 font-mono text-[9px] uppercase tracking-wider text-ink-dim">Active Missions</div>
                  {activeMissions.length === 0 ? (
                    <p className="px-3 py-1 font-mono text-[10px] text-ink-dim" data-testid="missions-empty">No active missions</p>
                  ) : (
                    <div className="flex flex-col gap-px pb-1">{activeMissions.map(renderMissionRow)}</div>
                  )}
                  <div className="min-h-8 flex-1" data-sidebar-emptyspace="true" aria-hidden />
                </div>
              </>
            )}
          </div>
        )}

        <WorkspaceSwitcherFooter
          workspaces={workspaces}
          activeWs={activeWs}
          badgeOf={(w) => wsSyncBadge(w, wsHostsOf(w.id))}
          iconMode={iconMode}
          onSwitchWorkspace={(ws) => {
            onSelectWorkspace?.(ws);
            onExpandWs(ws);
          }}
          onNewWorkspace={onNewWorkspace}
          onJoinWorkspace={onJoinWorkspace}
          onWorkspaceSettings={onWorkspaceSettings}
          onWorkspaceShare={onWorkspaceShare}
          onWorkspaceMenu={(e, w) => openMenu(e, workspaceMenuItems(w))}
        />
      </div>
    </aside>
  );
};

export const KlankerList = React.memo(KlankerListBase);
