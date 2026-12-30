import React from "react";
import { FolderPlus, Search, Settings2, UserPlus } from "lucide-react";
import { ChatSidebarView } from "./ChatSidebarView";
import { SurfaceShell } from "./SurfaceShell";
import { t as tr, useI18n } from "../i18n";
import type { SessionRow } from "./KlankerList";
import type { TeamManifest, WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";

export interface ChatsPageProps {
  onOpenSearch?: () => void;
  workspaces: WorkspaceRow[];
  activeWsId: string;
  sessions: SessionRow[];
  sessionsByWorkspace?: Record<string, SessionRow[]>;
  activeSession?: string;
  badgeOf?: (ws: WorkspaceRow) => WsBadge;
  onSelectSession: (row: SessionRow) => void;
  onSelectWorkspaceSession?: (wsId: string, row: SessionRow) => void;
  onNewChat: () => void;
  onNewChatInWorkspace?: (wsId: string) => void;
  onNewTeamInWorkspace?: (wsId: string) => void;
  personasByWorkspace?: Record<string, { id: string; team?: TeamManifest }[]>;
  onSwitchWorkspace: (wsId: string) => void;
  onExpandWorkspace?: (wsId: string) => void;
  onWorkspaceSettings?: (wsId: string) => void;
  onNewWorkspace?: () => void;
  onJoinWorkspace?: () => void;
}

/** The chats of all workspaces as a page of the mobile footer. */
export function ChatsPage({
  onOpenSearch,
  workspaces,
  activeWsId,
  sessions,
  sessionsByWorkspace,
  activeSession,
  badgeOf,
  onSelectSession,
  onSelectWorkspaceSession,
  onNewChat,
  onNewChatInWorkspace,
  onNewTeamInWorkspace,
  personasByWorkspace,
  onSwitchWorkspace,
  onExpandWorkspace,
  onWorkspaceSettings,
  onNewWorkspace,
  onJoinWorkspace,
}: ChatsPageProps) {
  useI18n();
  const footerButton = (
    testid: string,
    label: string,
    icon: React.ReactNode,
    onClick: () => void,
  ) => (
    <button
      key={testid}
      type="button"
      data-testid={testid}
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-[12px] font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );

  return (
    <div data-testid="chats-page" className="flex min-h-0 flex-1 flex-col">
      <SurfaceShell title={tr("Chats")} ariaLabel={tr("Chats")}>
        {onOpenSearch ? (
          <div className="shrink-0 px-2 pb-1">
            {footerButton("chats-page-search", tr("Search"), <Search className="h-4 w-4 shrink-0" />, onOpenSearch)}
          </div>
        ) : null}
        <div className="min-h-0 px-2" data-testid="chats-page-list">
          <ChatSidebarView
            sessions={sessions}
            activeSession={activeSession}
            workspaces={workspaces}
            activeWsId={activeWsId}
            sessionsByWorkspace={sessionsByWorkspace}
            badgeOf={badgeOf}
            onSelectSession={onSelectSession}
            onSelectWorkspaceSession={onSelectWorkspaceSession}
            onNewChat={onNewChat}
            onNewChatInWorkspace={onNewChatInWorkspace}
            onNewTeamInWorkspace={onNewTeamInWorkspace}
            personasByWorkspace={personasByWorkspace}
            onWorkspaceSettings={onWorkspaceSettings}
            onSwitchWorkspace={onSwitchWorkspace}
            onExpandWorkspace={onExpandWorkspace}
          />
        </div>
        {onNewWorkspace || onJoinWorkspace || onWorkspaceSettings ? (
          <div className="shrink-0 border-t border-subtle px-2 pt-1" data-testid="chats-page-footer">
            {onNewWorkspace
              ? footerButton(
                  "chats-page-new-workspace",
                  tr("New workspace"),
                  <FolderPlus className="h-4 w-4 shrink-0" />,
                  onNewWorkspace,
                )
              : null}
            {onJoinWorkspace
              ? footerButton(
                  "chats-page-join-workspace",
                  tr("Join workspace"),
                  <UserPlus className="h-4 w-4 shrink-0" />,
                  onJoinWorkspace,
                )
              : null}
            {onWorkspaceSettings
              ? footerButton(
                  "chats-page-workspace-settings",
                  tr("wsSettings"),
                  <Settings2 className="h-4 w-4 shrink-0" />,
                  () => onWorkspaceSettings(activeWsId),
                )
              : null}
          </div>
        ) : null}
      </SurfaceShell>
    </div>
  );
}
