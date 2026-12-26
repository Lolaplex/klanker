import React from "react";
import { Archive, MessageSquare, Pencil, Puzzle, Rocket, Settings2, Share2, Users } from "lucide-react";
import type { SyncStatus, WorkspaceRow } from "../types/klanker";
import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/mounts";
import type { WsBadge } from "../wsTree";
import { WorkspaceSwitcherFooter } from "./WorkspaceSwitcherFooter";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { useI18n } from "../i18n";

/** Primary navigation surfaces. `herder` is the single user-plane Klanker
 *  stream; voice is deliberately absent because live voice is an overlay,
 *  never a competing surface. */
export type CorePrimaryView = "herder" | "computer-use" | "missions" | "plugins" | "specialists";
export type PrimaryView = CorePrimaryView | `plugin:${string}`;

interface PrimaryRailProps {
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
  /** Workspace-context footer control state, forwarded to the switcher. */
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  syncStatus?: SyncStatus | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onWorkspaceRename?: (ws: string) => void;
  onWorkspaceDelete?: (ws: string) => void;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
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
  onWorkspaceMenu,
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
            aria-label={`${activeMissionCount} active missions`}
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
      className="hidden md:flex shrink-0 flex-col overflow-hidden border-r border-subtle bg-main select-none"
    >
      <div className={`flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2 ${collapsed ? "items-center px-0" : "px-2"}`} role="list">
        {CORE_ENTRIES.map((entry) => renderNavItem({ id: entry.id, label: t(entry.key), icon: entry.icon }))}
        {pluginEntries.map((entry) => renderNavItem({
          id: entry.viewId,
          label: entry.label,
          navEntry: entry,
        }))}
        {renderNavItem({ id: PLUGIN_MANAGER_ENTRY.id, label: t(PLUGIN_MANAGER_ENTRY.key), icon: PLUGIN_MANAGER_ENTRY.icon })}
      </div>
      <div className="mt-auto flex w-full flex-col items-stretch" data-testid="primary-rail-footer">
        <WorkspaceSwitcherFooter
          workspaces={workspaces}
          activeWs={activeWs}
          syncStatus={syncStatus}
          badgeOf={badgeOf}
          iconMode={collapsed}
          onSwitchWorkspace={onSwitchWorkspace}
          onNewWorkspace={onNewWorkspace}
          onJoinWorkspace={onJoinWorkspace}
          onWorkspaceSettings={onWorkspaceSettings}
          onWorkspaceShare={onWorkspaceShare}
          onWorkspaceMenu={openWorkspaceMenu}
        />
      </div>
    </nav>
  );
}
