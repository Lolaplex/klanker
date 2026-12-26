import { useMemo, useRef, useState } from "react";
import { MessageSquare, Pencil, Plus, Trash2 } from "lucide-react";
import type { SessionRow } from "./KlankerList";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { useI18n } from "../i18n";

export interface ChatSidebarViewProps {
  sessions: SessionRow[];
  activeSession?: string;
  onSelectSession: (row: SessionRow) => void;
  onNewChat: () => void;
  onRenameSession?: (row: SessionRow, title: string) => void;
  onDeleteSession?: (row: SessionRow) => void;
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

export function ChatSidebarView({
  sessions,
  activeSession,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onDeleteSession,
}: ChatSidebarViewProps) {
  const { t } = useI18n();
  const { openMenu } = useContextMenu();
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const cancelEdit = useRef(false);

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

  const beginRename = (row: SessionRow) => {
    cancelEdit.current = false;
    setEditingKey(rowKey(row));
    setEditTitle(row.label || "");
  };

  const commitRename = (row: SessionRow) => {
    if (!cancelEdit.current) {
      const title = editTitle.trim();
      if (title && title !== row.label) onRenameSession?.(row, title);
    }
    cancelEdit.current = false;
    setEditingKey(null);
  };

  const menuItems = (row: SessionRow): ContextMenuItem[] => [
    {
      id: "rename-chat",
      label: t("Rename"),
      icon: <Pencil className="h-3.5 w-3.5" />,
      disabled: !onRenameSession,
      onSelect: () => beginRename(row),
    },
    { id: "chat-danger-separator", separator: true },
    {
      id: "delete-chat",
      label: t("Delete"),
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: !onDeleteSession,
      onSelect: () => onDeleteSession?.(row),
    },
  ];

  const renderRow = (row: SessionRow) => {
    const key = rowKey(row);
    const active = key === activeSession || row.session === activeSession || row.chatId === activeSession;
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
      <button
        key={key}
        type="button"
        role="listitem"
        data-testid={`chat-sidebar-row-${key}`}
        title={row.label || row.session}
        aria-current={active ? "page" : undefined}
        onClick={() => onSelectSession(row)}
        onContextMenu={(event) => {
          if (!onRenameSession && !onDeleteSession) return;
          openMenu(event, menuItems(row));
        }}
        className={`group flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
          active
            ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
            : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
        }`}
      >
        <MessageSquare className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{row.label || row.session}</span>
        {row.pending ? <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-label="pending" /> : null}
      </button>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-sidebar-view">
      <div className="shrink-0 pb-2">
        <button
          type="button"
          data-testid="new-chat-btn"
          onClick={onNewChat}
          className="flex min-h-9 w-full items-center gap-2 rounded-lg border border-subtle bg-surface px-2 text-left text-[11px] font-medium text-ink-primary transition-colors hover:bg-surface-hover"
        >
          <Plus className="h-4 w-4 shrink-0" />
          <span className="truncate">{t("New chat")}</span>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain" role="list" aria-label={t("Chat")}>
        {groups.length === 0 ? (
          <p className="px-2 py-3 text-[11px] text-ink-dim" data-testid="chat-sidebar-empty">{t("No chats yet")}</p>
        ) : (
          groups.map((group) => (
            <section key={group.label} className="pb-2">
              <h3 className="px-2 pb-1 pt-1 text-[9px] font-medium uppercase tracking-wider text-ink-dim">{group.label}</h3>
              <div className="flex flex-col gap-px">{group.rows.map(renderRow)}</div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
