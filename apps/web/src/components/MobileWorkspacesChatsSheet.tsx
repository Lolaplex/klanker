import React from "react";
import { FolderPlus, Search, Settings2, UserPlus } from "lucide-react";
import { ChatSidebarView } from "./ChatSidebarView";
import { BottomSheet } from "./ui/BottomSheet";
import { t as tr, useI18n } from "../i18n";
import type { SessionRow } from "./KlankerList";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";

export interface MobileWorkspacesChatsSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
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
  onSwitchWorkspace: (wsId: string) => void;
  onExpandWorkspace?: (wsId: string) => void;
  onWorkspaceSettings?: (wsId: string) => void;
  onNewWorkspace?: () => void;
  onJoinWorkspace?: () => void;
  /** Test seam: override the sheet shell. Defaults to the real BottomSheet —
   *  portal-based sheets render nothing under react-dom/server, so static
   *  markup tests inject a plain inline wrapper here. Production callers
   *  never pass this. */
  SheetComponent?: React.ComponentType<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title?: string;
    children: React.ReactNode;
  }>;
}

export function MobileWorkspacesChatsSheet({
  open,
  onOpenChange,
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
  onSwitchWorkspace,
  onExpandWorkspace,
  onWorkspaceSettings,
  onNewWorkspace,
  onJoinWorkspace,
  SheetComponent = BottomSheet,
}: MobileWorkspacesChatsSheetProps) {
  useI18n();
  const close = () => onOpenChange(false);

  const wrap = <Args extends unknown[]>(fn: ((...args: Args) => void) | undefined) =>
    fn
      ? (...args: Args) => {
          fn(...args);
          close();
        }
      : undefined;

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
      onClick={() => {
        onClick();
        close();
      }}
      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-[12px] font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );

  return (
    <SheetComponent open={open} onOpenChange={onOpenChange} title={tr("Workspaces & Chats")}>
      <div data-testid="mobile-workspaces-chats-sheet" className="flex flex-col">
        {onOpenSearch ? (
          <div className="shrink-0 px-2 pb-1">
            {footerButton("mobile-sheet-search", tr("Search"), <Search className="h-4 w-4 shrink-0" />, onOpenSearch)}
          </div>
        ) : null}
        <div className="min-h-0 px-2" data-testid="mobile-sheet-sidebar-body">
          <ChatSidebarView
            sessions={sessions}
            activeSession={activeSession}
            workspaces={workspaces}
            activeWsId={activeWsId}
            sessionsByWorkspace={sessionsByWorkspace}
            badgeOf={badgeOf}
            onSelectSession={wrap(onSelectSession)!}
            onSelectWorkspaceSession={wrap(onSelectWorkspaceSession)}
            onNewChat={() => {
              onNewChat();
              close();
            }}
            onNewChatInWorkspace={wrap(onNewChatInWorkspace)}
            onWorkspaceSettings={wrap(onWorkspaceSettings)}
            onSwitchWorkspace={onSwitchWorkspace}
            onExpandWorkspace={onExpandWorkspace}
          />
        </div>
        {onNewWorkspace || onJoinWorkspace || onWorkspaceSettings ? (
          <div className="shrink-0 border-t border-subtle px-2 pt-1" data-testid="mobile-sheet-footer">
            {onNewWorkspace
              ? footerButton(
                  "mobile-sheet-new-workspace",
                  tr("New workspace"),
                  <FolderPlus className="h-4 w-4 shrink-0" />,
                  onNewWorkspace,
                )
              : null}
            {onJoinWorkspace
              ? footerButton(
                  "mobile-sheet-join-workspace",
                  tr("Join workspace"),
                  <UserPlus className="h-4 w-4 shrink-0" />,
                  onJoinWorkspace,
                )
              : null}
            {onWorkspaceSettings
              ? footerButton(
                  "mobile-sheet-workspace-settings",
                  tr("wsSettings"),
                  <Settings2 className="h-4 w-4 shrink-0" />,
                  () => onWorkspaceSettings(activeWsId),
                )
              : null}
          </div>
        ) : null}
      </div>
    </SheetComponent>
  );
}
