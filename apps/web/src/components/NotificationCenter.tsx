import { useMemo, useState } from "react";
import { Bell, Check, CheckCheck, Settings2, X } from "lucide-react";
import type { NotificationItem } from "../types/klanker";
import { AdaptivePopover } from "./ui/AdaptivePopover";
import { PullToRefreshIndicator } from "./PullToRefreshIndicator";
import { usePullToRefresh } from "../hooks/usePullToRefresh";

const TYPE_LABEL: Record<string, string> = {
  approval: "approval",
  reminder: "reminder",
  routine: "routine",
  alert: "alert",
  failure: "failure",
  webhook: "webhook",
  bg_job: "bg",
  handoff: "handoff",
  system: "system",
  turn: "turn",
  "meeting.detected": "meet",
};

export function relativeNotificationTime(item: NotificationItem, now = Date.now()): string {
  const created = item.created_at ? Date.parse(item.created_at) : 0;
  const tsMs = Number.isFinite(created) && created > 0 ? created : item.ts * 1000;
  const diff = Math.max(0, now - tsMs);
  if (diff < 45_000) return "just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const bellBtn =
  "relative inline-flex h-11 min-h-[44px] w-11 min-w-[44px] items-center justify-center gap-1 rounded-full border border-transparent bg-transparent text-[11px] font-mono text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:min-h-0 md:w-8 md:min-w-8 md:rounded-md md:border-subtle md:px-2 md:hover:border-strong";

const rowIconBtn =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md border border-transparent text-ink-dim transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary md:min-h-9 md:min-w-9";

export interface NotificationCenterProps {
  items: NotificationItem[];
  unreadCount: number;
  loading?: boolean;
  error?: string | null;
  onMarkRead: (id: string, read?: boolean) => void | Promise<void>;
  onDismiss: (id: string) => void | Promise<void>;
  onMarkAllRead: () => void | Promise<void>;
  onOpenSettings: () => void;
  onNavigate?: (item: NotificationItem) => void;
  onRefresh?: () => void | Promise<void>;
  fullHeight?: boolean;
}

/** Notification feed without trigger/popover chrome. The direct
 *  NotificationCenter and the unified Attention Center share this exact feed
 *  so filtering, read state and navigation semantics cannot drift. */
export function NotificationCenterBody({
  items,
  unreadCount,
  loading = false,
  error = null,
  onMarkRead,
  onDismiss,
  onMarkAllRead,
  onOpenSettings,
  onNavigate,
  onRefresh,
  closePopover,
  fullHeight = false,
}: NotificationCenterProps & { closePopover?: () => void }) {
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const pull = usePullToRefresh(() => onRefresh?.(), { enabled: Boolean(onRefresh) });
  const visible = useMemo(
    () => items.filter((item) => !item.dismissed && (filter === "all" || !item.read)),
    [items, filter]
  );

  const activate = (item: NotificationItem) => {
    if (!item.read) void onMarkRead(item.id, true);
    onNavigate?.(item);
    closePopover?.();
  };

  return (
    <div className={`flex min-h-0 flex-col font-mono text-[11px]${fullHeight ? " flex-1" : ""}`} data-testid="notification-center">
      <div className="flex items-center gap-1 border-b border-subtle px-2 py-2">
        <div className="flex rounded-md border border-subtle bg-elevated p-0.5" role="tablist" aria-label="Notification filter">
          {(["all", "unread"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={filter === value}
              data-testid={`notif-filter-${value}`}
              onClick={() => setFilter(value)}
              className={`min-h-11 md:min-h-9 rounded px-2 text-[10px] uppercase tracking-wider transition-colors ${
                filter === value ? "bg-accent text-accent-ink" : "text-ink-muted hover:text-ink-primary"
              }`}
            >
              {value}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        <button
          type="button"
          disabled={unreadCount === 0}
          onClick={() => void onMarkAllRead()}
          aria-label="Mark all notifications read"
          data-testid="notif-mark-all"
          className="inline-flex min-h-11 md:min-h-9 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-40"
        >
          <CheckCheck className="h-3 w-3" />
          Mark all read
        </button>
        <button
          type="button"
          onClick={() => {
            closePopover?.();
            onOpenSettings();
          }}
          aria-label="Open notification settings"
          data-testid="notif-settings-link"
          className="inline-flex min-h-11 min-w-11 md:min-h-9 md:min-w-9 items-center justify-center rounded-md border border-subtle text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary"
        >
          <Settings2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {error && (
        <div className="border-b border-subtle px-3 py-2 text-danger" role="alert">
          {error}
        </div>
      )}

      <div
        ref={pull.ref}
        className={`${fullHeight ? "min-h-0 flex-1" : "max-h-[60vh]"} overflow-y-auto overscroll-y-contain`}
        {...pull.bind}
      >
        <PullToRefreshIndicator distance={pull.distance} armed={pull.armed} refreshing={pull.refreshing} />
        {visible.length === 0 ? (
          <div className="px-4 py-8 text-center text-ink-dim" data-testid="notif-empty">
            {filter === "unread" ? "All caught up" : "No notifications yet"}
            {loading && <div className="mt-2 text-[10px] text-ink-dim">refreshing…</div>}
          </div>
        ) : (
          visible.map((item) => (
            <div
              key={item.id}
              role="button"
              tabIndex={0}
              data-testid={`notif-row-${item.id}`}
              onClick={() => activate(item)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  activate(item);
                }
              }}
              className="group flex min-h-11 w-full cursor-pointer items-start gap-2 border-b border-subtle px-3 py-2 text-left transition-colors hover:bg-hover md:min-h-9"
            >
              <span
                aria-hidden="true"
                className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${item.read ? "bg-transparent" : "bg-accent"}`}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="rounded-full border border-strong px-1.5 py-px text-[9px] uppercase tracking-wider text-ink-muted">
                    {TYPE_LABEL[item.type] || item.type}
                  </span>
                  <span className="text-[10px] text-ink-dim">{relativeNotificationTime(item)}</span>
                </div>
                <div className={`mt-1 truncate ${item.read ? "text-ink-secondary" : "font-semibold text-ink-primary"}`}>
                  {item.title}
                </div>
                {item.body && (
                  <div className="mt-0.5 line-clamp-2 whitespace-normal break-words text-[10px] leading-4 text-ink-muted">
                    {item.body}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-0.5 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
                <button
                  type="button"
                  aria-label={item.read ? `Mark ${item.title} unread` : `Mark ${item.title} read`}
                  data-testid={`notif-read-${item.id}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onMarkRead(item.id, !item.read);
                  }}
                  className={rowIconBtn}
                >
                  <Check className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`Dismiss ${item.title}`}
                  data-testid={`notif-dismiss-${item.id}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onDismiss(item.id);
                  }}
                  className={rowIconBtn}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function NotificationCenter(props: NotificationCenterProps) {
  const [open, setOpen] = useState(false);

  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      title="Notifications"
      widthClass="w-80 sm:w-96"
      trigger={
        <button type="button" aria-label="Notifications" data-testid="notif-bell" className={bellBtn}>
          <Bell className="h-3.5 w-3.5" />
          {props.unreadCount > 0 && (
            <span
              data-testid="notif-badge"
              aria-label={`${props.unreadCount} unread notifications`}
              className="absolute right-0.5 top-0.5 min-w-4 rounded-full border border-strong bg-accent px-1 py-px text-center text-[9px] leading-3 text-accent-ink"
            >
              {props.unreadCount > 99 ? "99+" : props.unreadCount}
            </span>
          )}
        </button>
      }
    >
      {({ close }) => <NotificationCenterBody {...props} closePopover={close} />}
    </AdaptivePopover>
  );
}
