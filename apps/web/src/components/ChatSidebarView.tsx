import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ChevronDown, ChevronRight, Loader2, MessageSquare, Pencil, Plus, Settings2, Trash2, Users } from "lucide-react";
import type { SessionRow } from "./KlankerList";
import type { SyncStatus, TeamManifest, WorkspaceHosts, WorkspaceRow } from "../types/klanker";
import type { WsBadge, WsSyncDiagnostic } from "../wsTree";
import { wsSyncDiagnostic } from "../syncDiagnostic";
import { SyncBadge } from "./WorkspaceSwitcherMenu";
import { TeamFaces } from "./TeamFaces";
import { teamOf } from "../teamOf";
import { loadWorkspaceOrder, resolveWorkspaceOrder } from "../lib/workspaceOrder";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { useI18n, t as tr } from "../i18n";
import { workspaceState, type ChatState } from "../chatState";

export const EXPANDED_WS_STORAGE_KEY = "klanker.sidebar.expanded_ws";

export interface ChatSidebarViewProps {
  sessions: SessionRow[];
  activeSession?: string;
  onSelectSession: (row: SessionRow) => void;
  onNewChat: () => void;
  onRenameSession?: (row: SessionRow, title: string, wsId?: string) => void;
  onArchiveSession?: (row: SessionRow, wsId?: string) => void;
  onDeleteSession?: (row: SessionRow, wsId?: string) => void;
  workspaces?: WorkspaceRow[];
  activeWsId?: string;
  sessionsByWorkspace?: Record<string, SessionRow[]>;
  badgeOf?: (ws: WorkspaceRow) => WsBadge;
  wsHostsOf?: (wsId: string) => WorkspaceHosts | null | undefined;
  syncStatus?: SyncStatus | null;
  syncDiagnosticOf?: (ws: WorkspaceRow) => WsSyncDiagnostic;
  onOpenWorkspaceSection?: (wsId: string, section: "sharing" | "jobs") => void;
  onRetryWorkspaceSync?: (wsId: string) => Promise<void>;
  onSwitchWorkspace?: (wsId: string) => void;
  onExpandWorkspace?: (wsId: string) => void;
  onSelectWorkspaceSession?: (wsId: string, row: SessionRow) => void;
  onNewChatInWorkspace?: (wsId: string) => void;
  onNewTeamInWorkspace?: (wsId: string) => void;
  personasByWorkspace?: Record<string, { id: string; team?: TeamManifest }[]>;
  onWorkspaceSettings?: (wsId: string) => void;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow) => void;
  stateOf?: (wsId: string, row: SessionRow) => ChatState;
  /** What is known about a workspace whose chats are not loaded yet. */
  workspaceStateOf?: (wsId: string) => ChatState;
  listFooter?: React.ReactNode;
}

function readExpandedWsIds(): string[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(EXPANDED_WS_STORAGE_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
      if (ids.length) return [...new Set(ids)];
    }
  } catch {
    /* invalid storage falls through to the default */
  }
  return [];
}

function sessionMs(row: SessionRow): number {
  const ts = Date.parse(row.last_active || row.created_at || "");
  return Number.isFinite(ts) ? ts : 0;
}

function rowKey(row: SessionRow): string {
  return row.session || row.chatId;
}

function isVisibleSession(row: SessionRow): boolean {
  const id = rowKey(row);
  if (id.startsWith("routine:") || row.chatId.startsWith("routine:")) return false;
  return Boolean(row.session);
}

function ChatStateMark({ state }: { state: ChatState }) {
  if (state === "needs_you") {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" role="img" aria-label={tr("Needs you")} />;
  }
  if (state === "working") {
    return <Loader2 className="h-3 w-3 shrink-0 animate-spin" role="img" aria-label={tr("Working")} />;
  }
  if (state === "done") {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" role="img" aria-label={tr("Done, not read yet")} />;
  }
  return null;
}

export function ChatSidebarView({
  sessions,
  activeSession,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
  workspaces,
  activeWsId,
  sessionsByWorkspace,
  badgeOf,
  wsHostsOf,
  syncStatus,
  syncDiagnosticOf,
  onOpenWorkspaceSection,
  onRetryWorkspaceSync,
  onSwitchWorkspace,
  onExpandWorkspace,
  onSelectWorkspaceSession,
  onNewChatInWorkspace,
  onNewTeamInWorkspace,
  personasByWorkspace,
  onWorkspaceSettings,
  onWorkspaceMenu,
  stateOf,
  workspaceStateOf,
  listFooter,
}: ChatSidebarViewProps) {
  const { t } = useI18n();
  const { openMenu } = useContextMenu();
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingWs, setEditingWs] = useState<string | undefined>(undefined);
  const [editTitle, setEditTitle] = useState("");
  const cancelEdit = useRef(false);

  const multiMode = Boolean(workspaces && workspaces.length > 1);
  const [savedOrder, setSavedOrder] = useState<string[] | null>(() => loadWorkspaceOrder());
  const [expandedIds, setExpandedIds] = useState<string[]>(() => readExpandedWsIds());

  useEffect(() => {
    if (!multiMode) return;
    const refresh = () => setSavedOrder(loadWorkspaceOrder());
    window.addEventListener("storage", refresh);
    window.addEventListener("klanker:workspace-order-changed", refresh);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("klanker:workspace-order-changed", refresh);
    };
  }, [multiMode]);

  const orderedWorkspaces = useMemo(
    () => (multiMode ? resolveWorkspaceOrder(workspaces ?? [], savedOrder) : []),
    [multiMode, workspaces, savedOrder],
  );

  useEffect(() => {
    if (!multiMode) return;
    setExpandedIds((prev) => {
      let next = prev;
      if (next.length === 0) {
        const dflt = activeWsId ?? orderedWorkspaces[0]?.id;
        next = dflt ? [dflt] : [];
      }
      if (activeWsId && !next.includes(activeWsId)) next = [...next, activeWsId];
      return next === prev ? prev : next;
    });
  }, [multiMode, activeWsId, orderedWorkspaces]);

  useEffect(() => {
    if (!multiMode) return;
    try {
      localStorage.setItem(EXPANDED_WS_STORAGE_KEY, JSON.stringify(expandedIds));
    } catch {
      /* expansion state is a convenience, never a hard failure */
    }
  }, [multiMode, expandedIds]);

  // A section can be open from last time before anybody asked for its chats.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!multiMode) return;
    for (const ws of orderedWorkspaces) {
      if (ws.id === activeWsId || !expandedIds.includes(ws.id) || sessionsByWorkspace?.[ws.id] || asked.current.has(ws.id)) continue;
      asked.current.add(ws.id);
      onExpandWorkspace?.(ws.id);
    }
  }, [multiMode, expandedIds, orderedWorkspaces, activeWsId, sessionsByWorkspace, onExpandWorkspace]);

  const groups = useMemo(() => {
    const rows = sessions
      .filter(isVisibleSession)
      .slice()
      .sort((a, b) => sessionMs(b) - sessionMs(a));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const buckets: { label: string; rows: SessionRow[] }[] = [
      { label: t("Today"), rows: [] },
      { label: t("Yesterday"), rows: [] },
      { label: t("Earlier"), rows: [] },
    ];
    for (const row of rows) {
      const ms = sessionMs(row);
      if (ms >= today.getTime()) buckets[0].rows.push(row);
      else if (ms >= yesterday.getTime()) buckets[1].rows.push(row);
      else buckets[2].rows.push(row);
    }
    return buckets.filter((bucket) => bucket.rows.length > 0);
  }, [sessions, t]);

  const beginRename = (row: SessionRow, wsId?: string) => {
    cancelEdit.current = false;
    setEditingKey(rowKey(row));
    setEditingWs(wsId);
    setEditTitle(row.label || "");
  };

  const commitRename = (row: SessionRow) => {
    if (!cancelEdit.current) {
      const title = editTitle.trim();
      if (title && title !== row.label) onRenameSession?.(row, title, editingWs);
    }
    cancelEdit.current = false;
    setEditingKey(null);
    setEditingWs(undefined);
  };

  const menuItems = (row: SessionRow, wsId?: string): ContextMenuItem[] => [
    {
      id: "rename-chat",
      label: t("Rename"),
      icon: <Pencil className="h-3.5 w-3.5" />,
      disabled: !onRenameSession,
      onSelect: () => beginRename(row, wsId),
    },
    { id: "chat-danger-separator", separator: true },
    {
      id: "archive-chat",
      label: t("Archive"),
      icon: <Archive className="h-3.5 w-3.5" />,
      disabled: !onArchiveSession,
      onSelect: () => onArchiveSession?.(row, wsId),
    },
    {
      id: "delete-chat",
      label: t("Delete permanently"),
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: !onDeleteSession,
      onSelect: () => onDeleteSession?.(row, wsId),
    },
  ];

  const workspaceSettingsButton = (ws: WorkspaceRow) => (
    <button
      type="button"
      data-testid={`ws-section-settings-${ws.id}`}
      aria-label={t("wsSettings")}
      title={t("wsSettings")}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-dim opacity-0 max-md:h-11 max-md:w-10 max-md:opacity-100 transition-opacity hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 group-hover:opacity-100"
      onClick={(e) => {
        e.stopPropagation();
        onWorkspaceSettings?.(ws.id);
      }}
    >
      <Settings2 className="h-3 w-3" />
    </button>
  );

  const renderRow = (row: SessionRow, wsActive?: boolean, wsId?: string) => {
    const key = rowKey(row);
    const targetWs = wsId ?? activeWsId;
    const team = teamOf(row.team, personasByWorkspace?.[wsId ?? activeWsId ?? ""] ?? []);
    const matchesActive = key === activeSession || row.session === activeSession || row.chatId === activeSession;
    const active = wsId !== undefined ? Boolean(wsActive) && matchesActive : matchesActive;
    if (editingKey === key) {
      return (
        <form
          key={key}
          className="px-1 py-0.5"
          onSubmit={(event) => {
            event.preventDefault();
            commitRename(row);
          }}
        >
          <input
            autoFocus
            value={editTitle}
            data-testid="chat-rename-input"
            onChange={(event) => setEditTitle(event.target.value)}
            onBlur={() => commitRename(row)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                cancelEdit.current = true;
                setEditingKey(null);
              }
            }}
            className="h-8 w-full rounded-lg border border-subtle bg-elevated px-2 text-[11px] text-ink-primary outline-none focus:border-strong"
          />
        </form>
      );
    }
    return (
      <div
        key={key}
        role="listitem"
        onContextMenu={(event) => {
          if (!onRenameSession && !onArchiveSession && !onDeleteSession) return;
          openMenu(event, menuItems(row, wsId));
        }}
        className={`group flex min-h-9 w-full items-center gap-1 rounded-lg px-1 transition-colors max-md:min-h-11 ${
          active
            ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
            : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
        }`}
      >
        <button
          type="button"
          data-testid={`chat-sidebar-row-${key}`}
          title={row.label || row.session}
          aria-current={active ? "page" : undefined}
          onClick={() => {
            if (wsId !== undefined && onSelectWorkspaceSession) onSelectWorkspaceSession(wsId, row);
            else onSelectSession(row);
          }}
          className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left max-md:min-h-11"
        >
          {team ? (
            <TeamFaces workspace={wsId ?? activeWsId ?? ""} members={team.members} size={16} />
          ) : (
            <MessageSquare className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium max-md:text-[13px]">{row.label || row.session}</span>
          {stateOf ? (
            <ChatStateMark state={stateOf(wsId ?? activeWsId ?? "", row)} />
          ) : row.pending ? (
            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-label="pending" />
          ) : null}
        </button>
        {onArchiveSession || onDeleteSession ? (
          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100">
            {onArchiveSession ? (
              <button
                type="button"
                data-testid={`chat-archive-${key}`}
                aria-label={t("Archive chat")}
                title={t("Archive")}
                onClick={(e) => {
                  e.stopPropagation();
                  onArchiveSession(row, targetWs);
                }}
                className="inline-flex h-6 w-6 max-md:h-9 max-md:w-9 items-center justify-center rounded text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary"
              >
                <Archive className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {onDeleteSession ? (
              <button
                type="button"
                data-testid={`chat-delete-${key}`}
                aria-label={t("Delete chat permanently")}
                title={t("Delete permanently")}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteSession(row, targetWs);
                }}
                className="inline-flex h-6 w-6 max-md:h-9 max-md:w-9 items-center justify-center rounded text-ink-dim transition-colors hover:bg-danger/10 hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-sidebar-view">
      <div className="shrink-0 pb-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="new-chat-btn"
            onClick={onNewChat}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-subtle bg-surface px-2 text-left text-[11px] font-medium max-md:min-h-11 max-md:text-[13px] text-ink-primary transition-colors hover:bg-surface-hover"
          >
            <Plus className="h-4 w-4 shrink-0" />
            <span className="truncate">{t("New chat")}</span>
          </button>
          {onNewTeamInWorkspace && activeWsId ? (
            <button
              type="button"
              data-testid="new-team-btn"
              aria-label={t("New team chat")}
              title={t("New team chat")}
              onClick={() => onNewTeamInWorkspace(activeWsId)}
              className="flex min-h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-subtle bg-surface text-ink-primary transition-colors hover:bg-surface-hover max-md:min-h-11 max-md:w-11"
            >
              <Users className="h-4 w-4 shrink-0" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain" role="list" aria-label={t("Chat")}>
        {!multiMode && workspaces?.length === 1 && onWorkspaceSettings ? (
          <div data-testid={`ws-solo-row-${workspaces[0].id}`} className="group flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-ink-secondary">
            <span className="min-w-0 flex-1 truncate text-[11px] font-semibold max-md:text-[13px]">{workspaces[0].label || workspaces[0].id}</span>
            {workspaceSettingsButton(workspaces[0])}
          </div>
        ) : null}
        {multiMode ? (
          orderedWorkspaces.map((ws) => {
            const isWsActive = ws.id === activeWsId;
            const isExpanded = expandedIds.includes(ws.id);
            const label = ws.label || ws.id;
            const badge = badgeOf ? badgeOf(ws) : null;
            const rows = (sessionsByWorkspace?.[ws.id] ?? (isWsActive ? sessions : []))
              .filter(isVisibleSession)
              .slice()
              .sort((a, b) => sessionMs(b) - sessionMs(a));
            const wsState = stateOf ? workspaceState([workspaceStateOf?.(ws.id) ?? "idle", ...rows.map((row) => stateOf(ws.id, row))]) : "idle";
            return (
              <section key={ws.id} data-testid={`ws-section-${ws.id}`} className="pb-1.5">
                <div
                  className={`group flex items-center gap-0.5 rounded-lg px-1 py-0.5 ${
                    isWsActive
                      ? "bg-surface-active/60 text-ink-primary"
                      : "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
                  }`}
                  onContextMenu={(e) => {
                    if (onWorkspaceMenu) {
                      e.preventDefault();
                      e.stopPropagation();
                      onWorkspaceMenu(e, ws);
                    }
                  }}
                >
                  <button
                    type="button"
                    data-testid={`ws-section-toggle-${ws.id}`}
                    aria-expanded={isExpanded}
                    className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 text-left max-md:min-h-11"
                    onClick={() => {
                      const expanding = !isExpanded;
                      setExpandedIds((prev) =>
                        expanding ? [...new Set([...prev, ws.id])] : prev.filter((id) => id !== ws.id),
                      );
                      if (expanding || !isWsActive) {
                        onSwitchWorkspace?.(ws.id);
                        onExpandWorkspace?.(ws.id);
                      }
                    }}
                  >
                    {isExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-ink-dim" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-[11px] font-semibold max-md:text-[13px]">{label}</span>
                  </button>
                  {badge ? (
                    <SyncBadge
                      badge={badge}
                      workspaceId={ws.id}
                      workspaceLabel={label}
                      diagnostic={syncDiagnosticOf ? syncDiagnosticOf(ws) : wsSyncDiagnostic(ws, wsHostsOf?.(ws.id), syncStatus)}
                      onRetry={onRetryWorkspaceSync}
                      onOpenSection={onOpenWorkspaceSection}
                    />
                  ) : null}
                  {stateOf ? <ChatStateMark state={wsState} /> : null}
                  {onNewChatInWorkspace ? (
                    <button
                      type="button"
                      data-testid={`ws-section-new-chat-${ws.id}`}
                      aria-label={t("New chat in {name}", { name: label })}
                      title={t("New chat in {name}", { name: label })}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-dim opacity-0 max-md:h-11 max-md:w-10 max-md:opacity-100 transition-opacity hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 group-hover:opacity-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!onNewTeamInWorkspace) {
                          onNewChatInWorkspace(ws.id);
                          return;
                        }
                        openMenu(e, [
                          {
                            id: "new-chat",
                            label: t("New chat"),
                            icon: <MessageSquare className="h-3.5 w-3.5" />,
                            onSelect: () => onNewChatInWorkspace(ws.id),
                          },
                          {
                            id: "new-team-chat",
                            label: t("New team chat"),
                            icon: <Users className="h-3.5 w-3.5" />,
                            onSelect: () => onNewTeamInWorkspace(ws.id),
                          },
                        ]);
                      }}
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  ) : null}
                  {onWorkspaceSettings ? workspaceSettingsButton(ws) : null}
                </div>
                {isExpanded ? (
                  <div data-testid={`ws-section-body-${ws.id}`} className="ml-2.5 mt-0.5 flex flex-col gap-px border-l border-subtle pl-1.5">
                    {rows.length === 0 ? (!isWsActive && !sessionsByWorkspace?.[ws.id] ? null :
                      <p className="px-2 py-1 text-[10px] text-ink-dim">{t("No chats yet")}</p>
                    ) : (
                      rows.map((row) => renderRow(row, isWsActive, ws.id))
                    )}
                  </div>
                ) : null}
              </section>
            );
          })
        ) : groups.length === 0 ? (
          <p className="px-2 py-3 text-[11px] text-ink-dim" data-testid="chat-sidebar-empty">{t("No chats yet")}</p>
        ) : (
          groups.map((group) => (
            <section key={group.label} className="pb-2">
              <h3 className="px-2 pb-1 pt-1 text-[9px] font-medium uppercase tracking-wider text-ink-dim">{group.label}</h3>
              <div className="flex flex-col gap-px">{group.rows.map((row) => renderRow(row))}</div>
            </section>
          ))
        )}
        {listFooter}
      </div>
    </div>
  );
}
