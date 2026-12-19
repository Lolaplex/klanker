import React from "react";
import { Bot, Menu, Mic, Monitor, Puzzle, Rocket, Users } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";
import { WorkspaceSwitcherFooter } from "./WorkspaceSwitcherFooter";

/** MAIN-3 primary navigation surfaces. `herder` is the default main-client
 *  stream; the remaining ids are the slim rail's icon entries. */
export type PrimaryView = "herder" | "voice" | "computer-use" | "missions" | "plugins" | "specialists";

interface PrimaryRailProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  /** Open the on-demand secondary navigation drawer (sessions/workspaces). */
  onOpenDrawer: () => void;
  /** Live background work shown as the Herder status dot. */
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
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow) => void;
}

const ENTRIES: { id: PrimaryView; label: string; icon: typeof Bot }[] = [
  { id: "herder", label: "Main client / Herder", icon: Bot },
  { id: "voice", label: "Voice", icon: Mic },
  { id: "computer-use", label: "Computer Use", icon: Monitor },
  { id: "missions", label: "Missions", icon: Rocket },
  { id: "plugins", label: "Plugins", icon: Puzzle },
  { id: "specialists", label: "Specialists", icon: Users },
];

/** MAIN-3 slim primary rail — the only always-on left chrome. 56px of icon
 *  entries plus a footer workspace-context control; everything else (session
 *  tree, plugin list) lives behind the on-demand drawer or the rail surfaces.
 *  Hidden on mobile, where the bottom tab bar takes over. */
export function PrimaryRail({
  active,
  onSelect,
  onOpenDrawer,
  herderActive = false,
  activeMissionCount = 0,
  workspaces,
  activeWs,
  badgeOf,
  onSwitchWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceMenu,
}: PrimaryRailProps) {
  return (
    <nav
      aria-label="Primary"
      data-testid="primary-rail"
      className="hidden md:flex w-14 shrink-0 flex-col items-center border-r border-subtle bg-main py-2"
    >
      <button
        type="button"
        aria-label="Open navigation drawer"
        title="Navigation — sessions, workspaces, missions"
        data-testid="primary-rail-nav"
        onClick={onOpenDrawer}
        className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary"
      >
        <Menu className="h-4 w-4" />
      </button>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-y-auto" role="list">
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
              className={`relative flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                isActive
                  ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                  : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
              }`}
            >
              <Icon className="h-4 w-4" />
              {entry.id === "herder" && herderActive ? (
                <span
                  aria-label="background work active"
                  data-testid="herder-active-dot"
                  className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-accent"
                />
              ) : null}
              {entry.id === "missions" && activeMissionCount > 0 ? (
                <span
                  aria-label={`${activeMissionCount} active missions`}
                  data-testid="missions-active-count"
                  className="absolute -right-1 -top-1 min-w-4 rounded-full bg-accent px-1 text-center text-[9px] font-semibold leading-4 text-accent-ink"
                >
                  {activeMissionCount}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="mt-2 flex w-full flex-col items-center" data-testid="primary-rail-footer">
        <WorkspaceSwitcherFooter
          workspaces={workspaces}
          activeWs={activeWs}
          badgeOf={badgeOf}
          iconMode
          onSwitchWorkspace={onSwitchWorkspace}
          onNewWorkspace={onNewWorkspace}
          onJoinWorkspace={onJoinWorkspace}
          onWorkspaceSettings={onWorkspaceSettings}
          onWorkspaceShare={onWorkspaceShare}
          onWorkspaceMenu={onWorkspaceMenu}
        />
      </div>
    </nav>
  );
}
