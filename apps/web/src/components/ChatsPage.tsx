import React from "react";
import { FolderPlus, Search } from "lucide-react";
import { ChatSidebarView } from "./ChatSidebarView";
import { SurfaceShell } from "./SurfaceShell";
import { t as tr, useI18n } from "../i18n";
import type { SessionRow } from "./KlankerList";
import type { SyncStatus, TeamManifest, WorkspaceHosts, WorkspaceRow } from "../types/klanker";
import type { WsBadge, WsSyncDiagnostic } from "../wsTree";

export interface ChatsPageProps {
  onOpenSearch?: () => void;
  workspaces: WorkspaceRow[];
  activeWsId: string;
  sessions: SessionRow[];
  sessionsByWorkspace?: Record<string, SessionRow[]>;
  activeSession?: string;
  badgeOf?: (ws: WorkspaceRow) => WsBadge;
  wsHostsOf?: (wsId: string) => WorkspaceHosts | null | undefined;
  syncStatus?: SyncStatus | null;
  syncDiagnosticOf?: (ws: WorkspaceRow) => WsSyncDiagnostic;
  onOpenWorkspaceSection?: (wsId: string, section: "sharing" | "jobs") => void;
  onRetryWorkspaceSync?: (wsId: string) => Promise<void>;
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
  onRenameSession?: (row: SessionRow, title: string, wsId?: string) => void;
  onArchiveSession?: (row: SessionRow, wsId?: string) => void;
  onDeleteSession?: (row: SessionRow, wsId?: string) => void;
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
  wsHostsOf,
  syncStatus,
  syncDiagnosticOf,
  onOpenWorkspaceSection,
  onRetryWorkspaceSync,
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
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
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
      <SurfaceShell title={tr("Chats")} ariaLabel={tr("Chats")} hideTitle>
        {onOpenSearch ? (
          <div className="shrink-0 px-2 pb-1">
            {footerButton("chats-page-search", tr("Search and commands"), <Search className="h-4 w-4 shrink-0" />, onOpenSearch)}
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
            wsHostsOf={wsHostsOf}
            syncStatus={syncStatus}
            syncDiagnosticOf={syncDiagnosticOf}
            onOpenWorkspaceSection={onOpenWorkspaceSection}
            onRetryWorkspaceSync={onRetryWorkspaceSync}
            onSelectSession={onSelectSession}
            onSelectWorkspaceSession={onSelectWorkspaceSession}
            onNewChat={onNewChat}
            onNewChatInWorkspace={onNewChatInWorkspace}
            onNewTeamInWorkspace={onNewTeamInWorkspace}
            personasByWorkspace={personasByWorkspace}
            onWorkspaceSettings={onWorkspaceSettings}
            onSwitchWorkspace={onSwitchWorkspace}
            onExpandWorkspace={onExpandWorkspace}
            onRenameSession={onRenameSession}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            listFooter={
              onNewWorkspace
                ? footerButton(
                    "chats-page-add-workspace",
                    tr("Add workspace"),
                    <FolderPlus className="h-4 w-4 shrink-0" />,
                    onNewWorkspace,
                  )
                : undefined
            }
          />
        </div>
      </SurfaceShell>
    </div>
  );
}
