import React from "react";
import { Bot, Monitor, Puzzle, Rocket, Users } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";
import { WorkspaceSwitcherFooter } from "./WorkspaceSwitcherFooter";
import { MainClientAvatar } from "./MainClientAvatar";

/** MAIN-3B primary navigation surfaces. `herder` is the single user-plane
 *  Main-Klanker stream; voice is deliberately absent because live voice is
 *  an overlay, never a competing surface. */
export type PrimaryView = "herder" | "computer-use" | "missions" | "plugins" | "specialists";

interface PrimaryRailProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  /** Singular Main-Klanker identity shown above every specialist surface. */
  mainClientName: string;
  mainClientAvatar?: string;
  onCustomizeMainClient: () => void;
  /** Live background work shown as the Main-Klanker status dot. */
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
  { id: "herder", label: "Chat", icon: Bot },
  { id: "missions", label: "Missions", icon: Rocket },
  { id: "specialists", label: "Specialists", icon: Users },
  { id: "plugins", label: "Plugins", icon: Puzzle },
  { id: "computer-use", label: "Computer Use", icon: Monitor },
];

/** Unified desktop primary rail. It is the only left navigation chrome:
 *  no legacy tree, no drawer, no equal-rank persona switcher. */
export function PrimaryRail({
  active,
  onSelect,
  mainClientName,
  mainClientAvatar,
  onCustomizeMainClient,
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
      className="hidden md:flex w-40 shrink-0 flex-col border-r border-subtle bg-main py-2"
    >
      <button
        type="button"
        data-testid="main-client-rail-identity"
        onClick={onCustomizeMainClient}
        className="mx-2 mb-2 flex min-w-0 items-center gap-2 rounded-lg border border-subtle bg-surface px-2 py-2 text-left transition-colors hover:border-strong hover:bg-hover"
        title="Customize Main Klanker"
      >
        <span className="relative shrink-0">
          <MainClientAvatar avatar={mainClientAvatar} size={32} />
          {herderActive ? (
            <span aria-label="background work active" data-testid="herder-active-dot" className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-accent" />
          ) : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] font-semibold text-ink-primary" data-testid="main-client-rail-name">{mainClientName}</span>
          <span className="block truncate text-[9px] uppercase tracking-wider text-ink-dim">Main Klanker</span>
        </span>
      </button>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2" role="list">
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
              className={`relative flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                isActive
                  ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                  : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{entry.label}</span>
              {entry.id === "missions" && activeMissionCount > 0 ? (
                <span
                  aria-label={`${activeMissionCount} active missions`}
                  data-testid="missions-active-count"
                  className="min-w-4 rounded-full bg-accent px-1 text-center text-[9px] font-semibold leading-4 text-accent-ink"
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
