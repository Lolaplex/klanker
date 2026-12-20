import React from "react";
import { Archive, MessageSquare, Puzzle, Rocket, Settings2, Share2, Users } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";
import { WorkspaceSwitcherFooter } from "./WorkspaceSwitcherFooter";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";

/** Primary navigation surfaces. `herder` is the single user-plane Klanker
 *  stream; voice is deliberately absent because live voice is an overlay,
 *  never a competing surface. */
export type PrimaryView = "herder" | "computer-use" | "missions" | "plugins" | "specialists";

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
  /** Live background work shown as the Klanker status dot. */
  herderActive?: boolean;
  /** Active/blocked mission count badge on the rail entry. */
  activeMissionCount?: number;
  /** Workspace-context footer control state, forwarded to the switcher. */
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
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
}

const ENTRIES: { id: PrimaryView; label: string; icon: typeof MessageSquare }[] = [
  { id: "herder", label: "Chat", icon: MessageSquare },
  { id: "missions", label: "Missions", icon: Rocket },
  { id: "specialists", label: "Specialists", icon: Users },
  { id: "plugins", label: "Plugins", icon: Puzzle },
];

type PrimaryEntry = (typeof ENTRIES)[number];

/** Classic collapsible Klanker sidebar with the MAIN-3 navigation content.
 *  Identity and collapse live in the topbar shell slot above this rail; the
 *  rail starts directly with Chat so no duplicate header row consumes space. */
export function PrimaryRail({
  active,
  onSelect,
  collapsed,
  activeMissionCount = 0,
  workspaces,
  activeWs,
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
  const { openMenu } = useContextMenu();
  const width = collapsed ? 52 : 224;

  const workspaceMenuItems = (w: WorkspaceRow): ContextMenuItem[] => [
    {
      id: "rename-workspace",
      label: "Rename",
      onSelect: () => (onWorkspaceRename ? onWorkspaceRename(w.id) : onWorkspaceSettings(w.id)),
    },
    {
      id: "workspace-settings",
      label: "Workspace settings",
      icon: <Settings2 className="h-3 w-3" />,
      onSelect: () => onWorkspaceSettings(w.id),
    },
    {
      id: "share-invite",
      label: "Share / Invite",
      icon: <Share2 className="h-3 w-3" />,
      disabled: !onWorkspaceShare,
      onSelect: () => onWorkspaceShare?.(w.id),
    },
    { id: "workspace-danger-separator", separator: true },
    {
      id: "delete-leave-workspace",
      label: w.is_home ? "Delete / Leave (move Home first)" : "Delete / Leave",
      icon: <Archive className="h-3 w-3" />,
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

  const openEntryMenu = (event: React.MouseEvent, entry: PrimaryEntry) => {
    openMenu(event, [
      {
        id: `open-${entry.id}`,
        label: `Open ${entry.label}`,
        icon: <entry.icon className="h-3 w-3" />,
        onSelect: () => onSelect(entry.id),
      },
    ]);
  };

  const suppressEmptySpaceMenu = (event: React.MouseEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("button") || target.closest("[data-testid='workspace-switcher-footer']")) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <nav
      aria-label="Primary"
      data-testid="primary-rail"
      data-collapsed={collapsed ? "true" : "false"}
      onContextMenu={suppressEmptySpaceMenu}
      style={{
        width,
        minWidth: width,
        maxWidth: width,
        transition: "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
      }}
      className="hidden md:flex shrink-0 flex-col overflow-hidden border-r border-subtle bg-main select-none"
    >
      <div className={`flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2 ${collapsed ? "items-center px-0" : "px-2"}`} role="list">
        {ENTRIES.map((entry) => {
          const Icon = entry.icon;
          const isActive = active === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              role="listitem"
              aria-label={entry.label}
              aria-current={isActive ? "page" : undefined}
              title={entry.label}
              data-testid={`primary-rail-${entry.id}`}
              onClick={() => onSelect(entry.id)}
              onContextMenu={(event) => openEntryMenu(event, entry)}
              className={`relative flex min-h-9 items-center rounded-lg transition-colors ${collapsed ? "h-10 w-10 justify-center" : "w-full gap-2 px-2 text-left"} ${
                isActive
                  ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                  : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {!collapsed ? <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{entry.label}</span> : null}
              {entry.id === "missions" && activeMissionCount > 0 ? (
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
        })}
      </div>
      <div className="mt-auto flex w-full flex-col items-stretch" data-testid="primary-rail-footer">
        <WorkspaceSwitcherFooter
          workspaces={workspaces}
          activeWs={activeWs}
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
