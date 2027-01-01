import React, { Suspense } from "react";
import type { ChatSidebarViewProps } from "./ChatSidebarView";
import { Archive, FolderPlus, LayoutGrid, MessageSquare, Pencil, Plus, Puzzle, Search, Settings2, Share2, Trash2 } from "lucide-react";
import type { SyncStatus, WorkspaceHosts, WorkspaceRow } from "../types/klanker";
import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/ribbonGlyph";
import type { WsBadge, WsSyncDiagnostic } from "../wsTree";
import { SyncProgressPill, syncProgressActive } from "./WorkspaceSwitcherMenu";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { useI18n } from "../i18n";
import type { SessionRow } from "./KlankerList";
import type { ChatState } from "../chatState";

const ChatSidebarView = React.lazy(() =>
  import("./ChatSidebarView").then((mod) => ({ default: mod.ChatSidebarView })),
);

/** Primary navigation surfaces. `overview` is the single Klanker surface;
 *  `chats` is the phone's chat-list page, not desktop chrome. */
export type CorePrimaryView = "overview" | "chats" | "computer-use" | "plugins";
export type PrimaryView = CorePrimaryView | `plugin:${string}`;

export interface PrimaryRailProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  /** Singular Klanker identity shown in the topbar shell slot. Kept in this
   *  prop contract for older rail consumers while the rail itself renders
   *  navigation only. */
  mainClientName: string;
  mainClientAvatar?: string;
  /** Activity-driven animated sprite supplied by the shell. */
  mainClientMark?: (size: number, slot: "sidebar") => React.ReactNode;
  onCustomizeMainClient: () => void;
  /** Pinned plugin contribution entries, already filtered/ordered by the shell. */
  pluginEntries?: NavEntry[];
  sessions?: SessionRow[];
  activeSession?: string;
  onSelectSession?: (row: SessionRow) => void;
  onNewChat?: () => void;
  onRenameSession?: (row: SessionRow, title: string, wsId?: string) => void;
  onArchiveSession?: (row: SessionRow, wsId?: string) => void;
  onDeleteSession?: (row: SessionRow, wsId?: string) => void;
  /** Workspace-context footer control state, forwarded to the switcher. */
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  syncStatus?: SyncStatus | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  wsHostsOf?: (wsId: string) => WorkspaceHosts | null | undefined;
  syncDiagnosticOf?: (ws: WorkspaceRow) => WsSyncDiagnostic;
  onOpenWorkspaceSection?: (wsId: string, section: "sharing" | "jobs") => void;
  onRetryWorkspaceSync?: (wsId: string) => Promise<void>;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  /** Open a workspace deck inside the overview. */
  onOpenWorkspaceOverview?: (ws: string) => void;
  /** Search over chats, workspaces and commands. */
  onOpenSearch?: () => void;
  onOpenSyncSettings?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onWorkspaceRename?: (ws: string) => void;
  onWorkspaceDelete?: (ws: string) => void;
  onWorkspaceDeletePermanently?: (ws: string) => void;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
  sessionsByWorkspace?: Record<string, SessionRow[]>;
  onExpandWorkspace?: (wsId: string) => void;
  onSelectWorkspaceSession?: (wsId: string, row: SessionRow) => void;
  onNewChatInWorkspace?: (wsId: string) => void;
  onNewTeamInWorkspace?: (wsId: string) => void;
  personasByWorkspace?: ChatSidebarViewProps["personasByWorkspace"];
  stateOf?: (wsId: string, row: SessionRow) => ChatState;
  workspaceStateOf?: (wsId: string) => ChatState;
}

export const CORE_ENTRIES: { id: CorePrimaryView; key: "navOverview"; icon: typeof MessageSquare }[] = [
  { id: "overview", key: "navOverview", icon: LayoutGrid },
];

export const PLUGIN_MANAGER_ENTRY: { id: CorePrimaryView; key: "navPlugins"; icon: typeof MessageSquare } = {
  id: "plugins",
  key: "navPlugins",
  icon: Puzzle,
};

const SEARCH_SHORTCUT = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || "") ? "⌘K" : "Ctrl K";

export function navEntryAssetBase(entry: Pick<NavEntry, "pluginId">): string | undefined {
  return entry.pluginId.startsWith("builtin.") ? `/builtin/${entry.pluginId}` : undefined;
}

function WorkspaceStateMark({ state }: { state: ChatState }) {
  if (state === "working") {
    return (
      <span
        role="img"
        aria-label="Working"
        className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 animate-spin rounded-full border border-transparent border-t-white motion-reduce:animate-none"
      />
    );
  }
  if (state === "needs_you") {
    return <span role="img" aria-label="Needs you" className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-400" />;
  }
  if (state === "done") {
    return <span role="img" aria-label="Done, not read yet" className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-green-400" />;
  }
  return null;
}

/** Classic collapsible Klanker sidebar. The top row opens the overview; the
 *  chat tree stays below it in expanded mode, while the folded rail keeps
 *  search, new chat and two-letter workspace signs. */
export function PrimaryRail({
  active,
  onSelect,
  collapsed,
  pluginEntries = [],
  sessions = [],
  activeSession,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
  workspaces,
  activeWs,
  syncStatus,
  badgeOf,
  wsHostsOf,
  syncDiagnosticOf,
  onOpenWorkspaceSection,
  onRetryWorkspaceSync,
  onSwitchWorkspace,
  onNewWorkspace,
  onOpenWorkspaceOverview,
  onOpenSearch,
  onOpenSyncSettings,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceRename,
  onWorkspaceDelete,
  onWorkspaceDeletePermanently,
  onWorkspaceMenu,
  sessionsByWorkspace,
  onExpandWorkspace,
  onSelectWorkspaceSession,
  onNewChatInWorkspace,
  onNewTeamInWorkspace,
  personasByWorkspace,
  stateOf,
  workspaceStateOf,
}: PrimaryRailProps) {
  const { t } = useI18n();
  const { openMenu } = useContextMenu();
  const width = collapsed ? 52 : 224;

  const workspaceMenuItems = (w: WorkspaceRow): ContextMenuItem[] => [
    {
      id: "rename-workspace",
      label: t("wsRename"),
      icon: <Pencil className="h-3.5 w-3.5" />,
      onSelect: () => (onWorkspaceRename ? onWorkspaceRename(w.id) : onWorkspaceSettings(w.id)),
    },
    {
      id: "workspace-settings",
      label: t("wsSettings"),
      icon: <Settings2 className="h-3.5 w-3.5" />,
      onSelect: () => onWorkspaceSettings(w.id),
    },
    {
      id: "share-invite",
      label: t("wsShareInvite"),
      icon: <Share2 className="h-3.5 w-3.5" />,
      disabled: !onWorkspaceShare,
      onSelect: () => onWorkspaceShare?.(w.id),
    },
    { id: "workspace-danger-separator", separator: true },
    {
      id: "archive-workspace",
      label: w.is_home ? t("Archive workspace (move Home first)") : t("Archive workspace"),
      icon: <Archive className="h-3.5 w-3.5" />,
      disabled: !!w.is_home || !onWorkspaceDelete,
      onSelect: () => onWorkspaceDelete?.(w.id),
    },
    {
      id: "delete-workspace",
      label: w.is_home ? t("Delete permanently (move Home first)") : t("Delete permanently"),
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: !!w.is_home || !(onWorkspaceDeletePermanently || onWorkspaceDelete),
      onSelect: () => (onWorkspaceDeletePermanently ?? onWorkspaceDelete)?.(w.id),
    },
  ];

  const openWorkspaceMenu = (event: React.MouseEvent, w: WorkspaceRow, closeSwitcher?: () => void) => {
    if (onWorkspaceMenu) {
      onWorkspaceMenu(event, w, closeSwitcher);
      return;
    }
    const items = workspaceMenuItems(w).map((item) => {
      if (!item.onSelect || !closeSwitcher) return item;
      const select = item.onSelect;
      return {
        ...item,
        onSelect: () => {
          select();
          closeSwitcher();
        },
      };
    });
    openMenu(event, items);
  };

  const renderNavItem = ({ id, label, icon, navEntry }: {
    id: PrimaryView;
    label: string;
    icon?: typeof MessageSquare;
    navEntry?: NavEntry;
  }) => {
    const Icon = icon;
    const isActive = active === id;
    const view = navEntry?.viewId ?? id;
    return (
      <button
        key={navEntry?.key ?? id}
        type="button"
        role="listitem"
        aria-label={label}
        aria-current={isActive ? "page" : undefined}
        title={label}
        data-testid={navEntry ? `primary-rail-plugin-${navEntry.key}` : `primary-rail-${id}`}
        data-nav-key={navEntry?.key}
        onClick={() => onSelect(view)}
        onContextMenu={(event) => event.preventDefault()}
        className={`relative flex min-h-9 items-center rounded-lg transition-colors ${collapsed ? "h-10 w-10 justify-center" : "w-full gap-2 px-2 text-left"} ${
          isActive
            ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
            : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
        }`}
      >
        {navEntry ? (
          <RibbonGlyph icon={navEntry.icon} className="h-4 w-4 shrink-0" assetBase={navEntryAssetBase(navEntry)} />
        ) : Icon ? (
          <Icon className="h-4 w-4 shrink-0" />
        ) : null}
        {!collapsed ? <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{label}</span> : null}
      </button>
    );
  };

  const overviewRow = renderNavItem({ id: "overview", label: t("navOverview"), icon: LayoutGrid });

  const collapsedWorkspaceChip = (w: WorkspaceRow) => {
    const label = w.label || w.id;
    const letters = label.replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 2).toUpperCase() || label.slice(0, 2).toUpperCase();
    const state = workspaceStateOf?.(w.id) || "idle";
    return (
      <button
        key={w.id}
        type="button"
        role="listitem"
        aria-label={label}
        title={label}
        data-testid={`rail-ws-chip-${w.id}`}
        onClick={() => (onOpenWorkspaceOverview ? onOpenWorkspaceOverview(w.id) : onSwitchWorkspace(w.id))}
        className={`relative flex h-10 w-10 items-center justify-center rounded-lg text-[10px] font-semibold transition-colors ${
          activeWs?.id === w.id
            ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
            : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
        }`}
      >
        <span className="relative inline-flex">
          {letters}
          <WorkspaceStateMark state={state} />
        </span>
      </button>
    );
  };

  const addWorkspace = (
    <button
      type="button"
      aria-label={t("Add workspace")}
      title={t("Add workspace")}
      data-testid="rail-new-workspace"
      onClick={onNewWorkspace}
      className={`flex items-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary ${collapsed ? "h-10 w-10 justify-center" : "w-full gap-2 px-2 py-1.5 text-left"}`}
    >
      <FolderPlus className="h-4 w-4 shrink-0" />
      {collapsed ? null : <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{t("Add workspace")}</span>}
    </button>
  );

  const chatTree = collapsed ? (
    <>
      <button
        type="button"
        role="listitem"
        aria-label={t("New chat")}
        title={t("New chat")}
        data-testid="primary-rail-new-chat"
        disabled={!onNewChat}
        onClick={onNewChat}
        className="flex h-10 w-10 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary disabled:opacity-40"
      >
        <Plus className="h-4 w-4 shrink-0" />
      </button>
      {workspaces.map(collapsedWorkspaceChip)}
      {addWorkspace}
    </>
  ) : (
    <Suspense fallback={null}>
      <ChatSidebarView
        sessions={sessions}
        activeSession={activeSession}
        onSelectSession={(row) => onSelectSession?.(row)}
        onNewChat={() => onNewChat?.()}
        onRenameSession={onRenameSession}
        onArchiveSession={onArchiveSession}
        onDeleteSession={onDeleteSession}
        workspaces={workspaces}
        activeWsId={activeWs?.id}
        sessionsByWorkspace={sessionsByWorkspace}
        badgeOf={badgeOf}
        wsHostsOf={wsHostsOf}
        syncStatus={syncStatus}
        syncDiagnosticOf={syncDiagnosticOf}
        onOpenWorkspaceSection={onOpenWorkspaceSection}
        onRetryWorkspaceSync={onRetryWorkspaceSync}
        onSwitchWorkspace={onSwitchWorkspace}
        onExpandWorkspace={onExpandWorkspace}
        onSelectWorkspaceSession={onSelectWorkspaceSession}
        onNewChatInWorkspace={onNewChatInWorkspace}
        onNewTeamInWorkspace={onNewTeamInWorkspace}
        personasByWorkspace={personasByWorkspace}
        onWorkspaceSettings={onWorkspaceSettings}
        onWorkspaceMenu={(e, w) => openWorkspaceMenu(e, w)}
        stateOf={stateOf}
        workspaceStateOf={workspaceStateOf}
        listFooter={addWorkspace}
      />
    </Suspense>
  );

  return (
    <nav
      aria-label="Primary"
      data-testid="primary-rail"
      data-collapsed={collapsed ? "true" : "false"}
      style={{
        width,
        minWidth: width,
        maxWidth: width,
        transition: "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
      }}
      className="hidden md:flex shrink-0 flex-col overflow-hidden border-r border-subtle bg-main select-none motion-reduce:transition-none"
    >
      <div className={`border-b border-subtle px-2 py-2 ${collapsed ? "flex justify-center" : ""}`} data-testid="overview-nav-header">
        {overviewRow}
      </div>
      {onOpenSearch ? (
        <div className={`shrink-0 pt-2 ${collapsed ? "flex justify-center" : "px-2"}`}>
          <button
            type="button"
            aria-label={t("Search and commands")}
            title={`${t("Search and commands")} (${SEARCH_SHORTCUT})`}
            data-testid="rail-search"
            onClick={onOpenSearch}
            className={collapsed
              ? "flex h-10 w-10 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary"
              : "flex min-h-9 w-full items-center gap-2 rounded-lg border border-subtle bg-surface px-2 text-left text-[11px] text-ink-dim transition-colors hover:border-strong hover:text-ink-primary"}
          >
            <Search className="h-4 w-4 shrink-0" />
            {collapsed ? null : (
              <>
                <span className="min-w-0 flex-1 truncate">{t("Search")}</span>
                <kbd className="shrink-0 text-[10px] text-ink-dim">{SEARCH_SHORTCUT}</kbd>
              </>
            )}
          </button>
        </div>
      ) : null}
      <div className={`flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pt-2 pb-1 ${collapsed ? "items-center px-0" : "px-2"}`} role="list">
        {chatTree}
      </div>
      {syncProgressActive(syncStatus) ? (
        <div className={`flex shrink-0 flex-col gap-1 py-2 ${collapsed ? "items-center" : "px-2"}`} data-testid="rail-workspace-actions">
          <SyncProgressPill syncStatus={syncStatus} onClick={onOpenSyncSettings} />
        </div>
      ) : null}
      <div className={`flex shrink-0 flex-col gap-1 border-t border-subtle py-2 ${collapsed ? "items-center" : "px-2"}`} data-testid="rail-secondary-entries">
        {pluginEntries.map((entry) => renderNavItem({ id: entry.viewId, label: t(entry.label), navEntry: entry }))}
        {renderNavItem({ id: PLUGIN_MANAGER_ENTRY.id, label: t(PLUGIN_MANAGER_ENTRY.key), icon: PLUGIN_MANAGER_ENTRY.icon })}
      </div>
    </nav>
  );
}
