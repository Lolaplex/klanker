import React, { Suspense } from "react";
import { Archive, FolderKanban, MessageSquare, Pencil, Plus, Puzzle, Rocket, Search, Settings2, Share2, Users } from "lucide-react";
import type { SyncStatus, WorkspaceRow } from "../types/klanker";
import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/mounts";
import type { WsBadge } from "../wsTree";
import { SyncProgressPill, syncProgressActive } from "./WorkspaceSwitcherMenu";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { useI18n } from "../i18n";
import type { ShellMode } from "../shellMode";
import type { SessionRow } from "./KlankerList";
import type { ChatState } from "../chatState";

const ChatSidebarView = React.lazy(() =>
  import("./ChatSidebarView").then((mod) => ({ default: mod.ChatSidebarView })),
);
const OrchestratorTopicsList = React.lazy(() =>
  import("./OrchestratorTopicsList").then((mod) => ({ default: mod.OrchestratorTopicsList })),
);

/** Primary navigation surfaces. `herder` is the single user-plane Klanker
 *  stream; voice is deliberately absent because live voice is an overlay,
 *  never a competing surface. */
export type CorePrimaryView = "herder" | "chats" | "computer-use" | "missions" | "plugins" | "specialists" | "workspaces";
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
  /** Active/blocked mission count badge on the rail entry. */
  activeMissionCount?: number;
  /** Pinned plugin contribution entries, already filtered/ordered by the shell. */
  pluginEntries?: NavEntry[];
  shellMode?: ShellMode;
  onChangeShellMode?: (mode: ShellMode) => void;
  sessions?: SessionRow[];
  activeSession?: string;
  onSelectSession?: (row: SessionRow) => void;
  onNewChat?: () => void;
  onRenameSession?: (row: SessionRow, title: string) => void;
  onDeleteSession?: (row: SessionRow) => void;
  topicMissions?: { mission_id: string; title: string; status: string; primary_session?: string; active?: boolean; running_jobs?: number; workspace?: string; workspace_label?: string; running?: boolean }[];
  onOpenTopicMission?: (missionId: string, primarySession?: string) => void;
  onTopicAction?: (action: "rename" | "done" | "archive", topic: { mission_id: string; title: string; workspace?: string }) => void;
  /** Workspace-context footer control state, forwarded to the switcher. */
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  syncStatus?: SyncStatus | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  /** Search over chats, topics, workspaces and commands. */
  onOpenSearch?: () => void;
  onOpenSyncSettings?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onWorkspaceRename?: (ws: string) => void;
  onWorkspaceDelete?: (ws: string) => void;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
  sessionsByWorkspace?: Record<string, SessionRow[]>;
  onExpandWorkspace?: (wsId: string) => void;
  onSelectWorkspaceSession?: (wsId: string, row: SessionRow) => void;
  onNewChatInWorkspace?: (wsId: string) => void;
  stateOf?: (wsId: string, row: SessionRow) => ChatState;
  workspaceStateOf?: (wsId: string) => ChatState;
}

export const CORE_ENTRIES: { id: CorePrimaryView; key: "navChat" | "navMissions" | "navSpecialists"; icon: typeof MessageSquare }[] = [
  { id: "herder", key: "navChat", icon: MessageSquare },
  { id: "missions", key: "navMissions", icon: Rocket },
  { id: "specialists", key: "navSpecialists", icon: Users },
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

/** Classic collapsible Klanker sidebar with the MAIN-3 navigation content.
 *  Identity and collapse live in the topbar shell slot above this rail; the
 *  rail starts directly with Chat so no duplicate header row consumes space. */
export function PrimaryRail({
  active,
  onSelect,
  collapsed,
  activeMissionCount = 0,
  pluginEntries = [],
  shellMode,
  onChangeShellMode,
  sessions = [],
  activeSession,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onDeleteSession,
  topicMissions = [],
  onOpenTopicMission,
  onTopicAction,
  workspaces,
  activeWs,
  syncStatus,
  badgeOf,
  onSwitchWorkspace,
  onNewWorkspace,
  onOpenSearch,
  onOpenSyncSettings,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceRename,
  onWorkspaceDelete,
  onWorkspaceMenu,
  sessionsByWorkspace,
  onExpandWorkspace,
  onSelectWorkspaceSession,
  onNewChatInWorkspace,
  stateOf,
  workspaceStateOf,
}: PrimaryRailProps) {
  const { t } = useI18n();
  const { openMenu } = useContextMenu();
  const width = collapsed ? 52 : 224;
  const effectiveMode: ShellMode = shellMode ?? (onChangeShellMode ? "chat" : "orchestrator");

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
      id: "delete-leave-workspace",
      label: w.is_home ? t("wsDeleteLeaveHome") : t("wsDeleteLeave"),
      icon: <Archive className="h-3.5 w-3.5" />,
      danger: true,
      disabled: !!w.is_home || !onWorkspaceDelete,
      onSelect: () => onWorkspaceDelete?.(w.id),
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
        {id === "missions" && activeMissionCount > 0 ? (
          <span
            aria-label={t("{count} topics with news", { count: activeMissionCount })}
            data-testid="missions-active-count"
            className={collapsed
              ? "absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-accent px-1 text-center text-[9px] font-semibold leading-4 text-accent-ink"
              : "min-w-4 rounded-full bg-accent px-1 text-center text-[9px] font-semibold leading-4 text-accent-ink"}
          >
            {activeMissionCount}
          </span>
        ) : null}
      </button>
    );
  };

  const renderModeAction = ({ id, label, icon: Icon, onClick, disabled = false }: {
    id: string;
    label: string;
    icon: typeof MessageSquare;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button
      key={id}
      type="button"
      role="listitem"
      aria-label={label}
      title={label}
      data-testid={id}
      disabled={disabled}
      onClick={onClick}
      className="flex h-10 w-10 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary disabled:opacity-40"
    >
      <Icon className="h-4 w-4 shrink-0" />
    </button>
  );

  const modeButton = (mode: ShellMode, label: string) => {
    const activeMode = effectiveMode === mode;
    return (
      <button
        key={mode}
        type="button"
        role="tab"
        aria-selected={activeMode}
        data-testid={`shell-mode-${mode}`}
        onClick={() => onChangeShellMode?.(mode)}
        className={`rounded-md px-2 py-1 transition-colors ${
          activeMode
            ? "bg-elevated text-ink-primary font-medium shadow-sm"
            : "text-ink-dim hover:text-ink-primary"
        }`}
      >
        {label}
      </button>
    );
  };

  const collapsedModeTarget: ShellMode = effectiveMode === "chat" ? "orchestrator" : "chat";
  const CollapsedModeIcon = collapsedModeTarget === "chat" ? MessageSquare : Rocket;
  const modeHeader = onChangeShellMode ? (
    <div className="border-b border-subtle px-2 py-2" data-testid="shell-mode-header">
      {collapsed ? (
        <div className="flex justify-center">
          <button
            type="button"
            aria-label={t("Switch mode: Chat / Orchestrator")}
            title={t("Switch mode: Chat / Orchestrator")}
            data-testid="shell-mode-collapsed-toggle"
            onClick={() => onChangeShellMode(collapsedModeTarget)}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary"
          >
            <CollapsedModeIcon className="h-4 w-4" />
          </button>
        </div>
      ) : (
        <div
          role="tablist"
          aria-label={t("Interface mode")}
          data-testid="shell-mode-switch"
          className="grid grid-cols-2 rounded-lg border border-subtle bg-surface p-0.5 text-[11px]"
        >
          {modeButton("chat", t("Chat"))}
          {modeButton("orchestrator", t("Orchestrator"))}
        </div>
      )}
    </div>
  ) : null;

  const orchestratorEntries = (
    <>
      {CORE_ENTRIES.map((entry) => (
        <React.Fragment key={entry.id}>
          {renderNavItem({
            id: entry.id,
            label: entry.id === "herder" && onChangeShellMode ? t("Orchestrator") : t(entry.key),
            icon: entry.icon,
          })}
          {entry.id === "missions" && !collapsed && onOpenTopicMission ? (
            <div className="ml-3 border-l border-subtle pl-2" data-testid="orchestrator-topics-slot">
              <Suspense fallback={null}>
                <OrchestratorTopicsList
                  missions={topicMissions}
                  activeSession={activeSession}
                  onOpenTopicMission={onOpenTopicMission}
                  onTopicAction={onTopicAction}
                />
              </Suspense>
            </div>
          ) : null}
        </React.Fragment>
      ))}
      {renderNavItem({ id: "workspaces", label: t("Workspaces"), icon: FolderKanban })}
      {pluginEntries.map((entry) => renderNavItem({
        id: entry.viewId,
        label: t(entry.label),
        navEntry: entry,
      }))}
      {renderNavItem({ id: PLUGIN_MANAGER_ENTRY.id, label: t(PLUGIN_MANAGER_ENTRY.key), icon: PLUGIN_MANAGER_ENTRY.icon })}
    </>
  );

  const chatEntries = collapsed ? (
    <>
      {renderModeAction({
        id: "primary-rail-new-chat",
        label: t("New chat"),
        icon: Plus,
        onClick: onNewChat,
        disabled: !onNewChat,
      })}
      {renderNavItem({ id: "herder", label: t("navChat"), icon: MessageSquare })}
    </>
  ) : (
    <Suspense fallback={null}>
      <ChatSidebarView
        sessions={sessions}
        activeSession={activeSession}
        onSelectSession={(row) => onSelectSession?.(row)}
        onNewChat={() => onNewChat?.()}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
        workspaces={workspaces}
        activeWsId={activeWs?.id}
        sessionsByWorkspace={sessionsByWorkspace}
        badgeOf={badgeOf}
        onSwitchWorkspace={onSwitchWorkspace}
        onExpandWorkspace={onExpandWorkspace}
        onSelectWorkspaceSession={onSelectWorkspaceSession}
        onNewChatInWorkspace={onNewChatInWorkspace}
        onWorkspaceSettings={onWorkspaceSettings}
        onWorkspaceMenu={(e, w) => openWorkspaceMenu(e, w)}
        stateOf={stateOf}
        workspaceStateOf={workspaceStateOf}
      />
    </Suspense>
  );

  return (
    <nav
      aria-label="Primary"
      data-testid="primary-rail"
      data-collapsed={collapsed ? "true" : "false"}
      data-shell-mode={effectiveMode}
      style={{
        width,
        minWidth: width,
        maxWidth: width,
        transition: "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
      }}
      className="hidden md:flex shrink-0 flex-col overflow-hidden border-r border-subtle bg-main select-none"
    >
      {modeHeader}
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
      <div className={`flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2 ${collapsed ? "items-center px-0" : "px-2"}`} role="list">
        {effectiveMode === "chat" ? chatEntries : orchestratorEntries}
      </div>
      {syncProgressActive(syncStatus) || effectiveMode === "chat" ? (
        <div className={`flex shrink-0 flex-col gap-1 border-t border-subtle py-2 ${collapsed ? "items-center" : "px-2"}`} data-testid="rail-workspace-actions">
          {syncProgressActive(syncStatus) ? (
            <SyncProgressPill syncStatus={syncStatus} onClick={onOpenSyncSettings} />
          ) : null}
          {effectiveMode === "chat" ? (
            <button
              type="button"
              aria-label={t("Add workspace")}
              title={t("Add workspace")}
              data-testid="rail-new-workspace"
              onClick={onNewWorkspace}
              className={`flex items-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary ${collapsed ? "h-10 w-10 justify-center" : "w-full gap-2 px-2 py-1.5 text-left"}`}
            >
              <Plus className="h-4 w-4 shrink-0" />
              {collapsed ? null : <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{t("Workspace")}</span>}
            </button>
          ) : null}
        </div>
      ) : null}
      {effectiveMode === "chat" ? (
        <div className={`flex shrink-0 flex-col gap-1 border-t border-subtle py-2 ${collapsed ? "items-center" : "px-2"}`} data-testid="chat-mode-plugins-slot">
          {pluginEntries.map((entry) => renderNavItem({ id: entry.viewId, label: t(entry.label), navEntry: entry }))}
          {renderNavItem({ id: PLUGIN_MANAGER_ENTRY.id, label: t(PLUGIN_MANAGER_ENTRY.key), icon: PLUGIN_MANAGER_ENTRY.icon })}
        </div>
      ) : null}
    </nav>
  );
}
