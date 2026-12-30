import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { t as tr } from "../i18n";
import { optionLabel, serverText } from "../serverText";
import { Inbox, Check, X, Clock, MessageSquare } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { actOnNeedsYou, listNeedsYou, type NeedsYouAction, type NeedsYouItem, type NeedsYouWorkingRow } from "../services/needsYouApi";
import { AdaptivePopover } from "./ui/AdaptivePopover";

const bellBtn =
  "relative inline-flex h-11 min-h-[44px] w-11 min-w-[44px] items-center justify-center gap-1 rounded-full border border-transparent bg-transparent text-[11px] font-mono text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:min-h-0 md:w-8 md:min-w-8 md:rounded-md md:border-subtle md:px-2 md:hover:border-strong";

const actionBtn =
  "inline-flex min-h-9 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] uppercase tracking-wider text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-40";

function relTime(iso: string | undefined, now = Date.now()): string {
  const ts = iso ? Date.parse(iso) : 0;
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diff = Math.max(0, now - ts);
  if (diff < 45_000) return "just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export interface NeedsYouQueueController {
  items: NeedsYouItem[];
  openItems: NeedsYouItem[];
  visible: NeedsYouItem[];
  working: NeedsYouWorkingRow[];
  error: string | null;
  busy: string;
  refresh: () => Promise<void>;
  act: (item: NeedsYouItem, action: NeedsYouAction, body?: Record<string, unknown>) => Promise<void>;
}

/** Self-refreshing human-in-the-loop queue controller. Kept separate from
 *  the popover chrome so both the legacy direct panel and the unified
 *  Attention Center render the exact same action surface. */
export function useNeedsYouQueue(instance: KlankerInstance | null): NeedsYouQueueController {
  const [items, setItems] = useState<NeedsYouItem[]>([]);
  const [working, setWorking] = useState<NeedsYouWorkingRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState("");

  const refresh = useCallback(async () => {
    if (!instance) {
      setItems([]);
      setWorking([]);
      setError(null);
      return;
    }
    try {
      const rows = await listNeedsYou(instance);
      setItems(rows.items);
      setWorking(rows.working);
      setError(null);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc));
    }
  }, [instance]);

  useEffect(() => {
    void refresh();
    if (!instance) return;
    const t = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(t);
  }, [instance, refresh]);

  const act = useCallback(async (item: NeedsYouItem, action: NeedsYouAction, body: Record<string, unknown> = {}) => {
    if (!instance) {
      setError("no instance selected.");
      return;
    }
    setBusy(`${item.id}:${action}`);
    try {
      if (item.approval_id && (action === "approve" || action === "reject")) {
        await api.resolveApproval(instance, item.approval_id, action === "approve");
      } else {
        await actOnNeedsYou(instance, item.id, action, body);
      }
      await refresh();
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc));
    } finally {
      setBusy("");
    }
  }, [instance, refresh]);

  const openItems = useMemo(() => items.filter((i) => i.status === "open"), [items]);
  const visible = useMemo(
    () => items.filter((i) => i.status !== "resolved"),
    [items]
  );

  return { items, openItems, visible, working, error, busy, refresh, act };
}

function QueueButton({ testid, disabled, onClick, children }: {
  testid: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className={actionBtn} disabled={disabled} onClick={onClick} data-testid={testid}>
      {children}
    </button>
  );
}

/** Action-required queue content without trigger/popover chrome. Test ids
 *  intentionally match the original NeedsYouPanel rows so existing operator
 *  flows keep one contract regardless of which attention shell mounts them. */
export function NeedsYouQueue({ queue, onOpenChat }: {
  queue: NeedsYouQueueController;
  onOpenChat?: (workspace: string, session: string, persona?: string) => void;
}) {
  const [replyFor, setReplyFor] = useState("");
  const [replyText, setReplyText] = useState("");
  const { visible, error, busy, act } = queue;

  const sendReply = (item: NeedsYouItem, note: string) => {
    void act(item, "reply", { note });
    setReplyFor("");
    setReplyText("");
  };

  const actionRow = (item: NeedsYouItem) => {
    const disabled = busy !== "";
    if (item.type === "question") {
      const options = Array.isArray(item.options) ? item.options.filter((option) => option.trim()) : [];
      return (
        <>
          {options.map((option, index) => (
            <QueueButton
              key={`${option}-${index}`}
              testid={`needsyou-reply-${item.id}`}
              disabled={disabled}
              onClick={() => sendReply(item, option)}
            >
              {optionLabel(option, item.text)}
            </QueueButton>
          ))}
          <QueueButton testid={`needsyou-answer-${item.id}`} disabled={disabled} onClick={() => setReplyFor(item.id)}>
            <MessageSquare className="h-3 w-3" /> {tr("Answer")}
          </QueueButton>
          <QueueButton testid={`needsyou-dismiss-${item.id}`} disabled={disabled} onClick={() => void act(item, "dismiss")}>
            <X className="h-3 w-3" /> {tr("Dismiss")}
          </QueueButton>
        </>
      );
    }
    if (item.type === "failed" || item.type === "limit") {
      return (
        <>
          <QueueButton testid={`needsyou-retry-${item.id}`} disabled={disabled} onClick={() => void act(item, "retry")}>
            <Check className="h-3 w-3" /> {item.type === "failed" ? tr("Try again") : tr("Continue")}
          </QueueButton>
          <QueueButton testid={`needsyou-dismiss-${item.id}`} disabled={disabled} onClick={() => void act(item, "dismiss")}>
            <X className="h-3 w-3" /> {tr("Dismiss")}
          </QueueButton>
        </>
      );
    }
    if (item.approval_id) {
      return (
        <>
          <QueueButton testid={`needsyou-approve-${item.id}`} disabled={disabled} onClick={() => void act(item, "approve")}>
            <Check className="h-3 w-3" /> {tr("Allow")}
          </QueueButton>
          <QueueButton testid={`needsyou-reject-${item.id}`} disabled={disabled} onClick={() => void act(item, "reject")}>
            <X className="h-3 w-3" /> {tr("Deny")}
          </QueueButton>
        </>
      );
    }
    if (item.type === "budget") {
      return (
        <>
          <QueueButton testid={`needsyou-approve-${item.id}`} disabled={disabled} onClick={() => void act(item, "approve")}>
            <Check className="h-3 w-3" /> {tr("Allow more")}
          </QueueButton>
          <QueueButton testid={`needsyou-reject-${item.id}`} disabled={disabled} onClick={() => void act(item, "reject")}>
            <X className="h-3 w-3" /> {tr("Stop")}
          </QueueButton>
        </>
      );
    }
    return (
      <>
        <QueueButton testid={`needsyou-approve-${item.id}`} disabled={disabled} onClick={() => void act(item, "approve")}>
          <Check className="h-3 w-3" /> {tr("approve")}
        </QueueButton>
        <QueueButton testid={`needsyou-reject-${item.id}`} disabled={disabled} onClick={() => void act(item, "reject")}>
          <X className="h-3 w-3" /> {tr("reject")}
        </QueueButton>
        <QueueButton testid={`needsyou-snooze-${item.id}`} disabled={disabled} onClick={() => void act(item, "snooze")}>
          <Clock className="h-3 w-3" /> {tr("snooze")}
        </QueueButton>
        <QueueButton testid={`needsyou-reply-${item.id}`} disabled={disabled} onClick={() => setReplyFor(item.id)}>
          <MessageSquare className="h-3 w-3" /> {tr("reply")}
        </QueueButton>
      </>
    );
  };

  return (
    <div className="flex min-h-0 flex-col font-mono text-[11px]" data-testid="needsyou-panel">
      {error && (
        <div className="border-b border-subtle px-3 py-2 text-[10px] text-danger" data-testid="needsyou-error">
          {error}
        </div>
      )}
      <div className="max-h-96 overflow-y-auto">
        {visible.length === 0 && (
          <div className="px-3 py-6 text-center text-ink-dim" data-testid="needsyou-empty">
            {tr("Nothing needs you right now")}
          </div>
        )}
        {visible.map((item) => (
          <div key={`${item.workspace}:${item.id}`} className="border-b border-subtle px-3 py-2" data-testid={`needsyou-item-${item.id}`}>
            <div className="flex items-center gap-2">
              <span className="rounded border border-subtle bg-elevated px-1 text-[9px] uppercase tracking-wider text-ink-muted">
                {tr(`needsYouType.${item.type}`, item.type)}
              </span>
              {item.session && onOpenChat ? (
                <button
                  type="button"
                  className="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink-primary"
                  onClick={() => onOpenChat(item.workspace || "", item.session || "", item.persona || undefined)}
                  data-testid={`needsyou-open-chat-${item.id}`}
                >
                  {item.title}
                </button>
              ) : (
                <span className="flex-1 truncate text-ink-primary">{item.title}</span>
              )}
              <span className="text-[9px] text-ink-dim">{relTime(item.created_at)}</span>
            </div>
            {item.text && (
              <div className="mt-1 line-clamp-3 text-[10px] text-ink-secondary" data-testid={`needsyou-text-${item.id}`}>{serverText(item.text)}</div>
            )}
            {item.recommended_action && (
              <div className="mt-1 text-[10px] text-ink-secondary">{item.recommended_action}</div>
            )}
            {item.status === "snoozed" && (
              <div className="mt-1 text-[9px] uppercase tracking-wider text-ink-dim">snoozed</div>
            )}
            {replyFor === item.id ? (
              <div className="mt-2 flex items-center gap-1">
                <input
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  placeholder="reply note"
                  className="min-h-9 flex-1 rounded-md border border-subtle bg-elevated px-2 text-[11px] text-ink-primary"
                  data-testid={`needsyou-reply-input-${item.id}`}
                />
                <button
                  type="button"
                  className={actionBtn}
                  disabled={!replyText.trim() || busy !== ""}
                  onClick={() => sendReply(item, replyText.trim())}
                  data-testid={`needsyou-reply-send-${item.id}`}
                >
                  {tr("send")}
                </button>
              </div>
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-1">{actionRow(item)}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Unified human-in-the-loop queue (klanker#396). Self-fetching bell+popover:
 *  open items poll on a slow interval while the popover is closed so the badge
 *  count stays live; actions POST through the operator edge and re-fetch.
 *  Kept as a direct export for focused tests/legacy consumers; production
 *  shell chrome mounts the unified AttentionCenter instead. */
export function NeedsYouPanel({ instance }: { instance: KlankerInstance }) {
  const [open, setOpen] = useState(false);
  const queue = useNeedsYouQueue(instance);

  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      title="Needs You"
      widthClass="w-80 sm:w-96"
      trigger={
        <button type="button" aria-label="Needs you queue" data-testid="needsyou-bell" className={bellBtn}>
          <Inbox className="h-3.5 w-3.5" />
          {queue.openItems.length > 0 && (
            <span
              data-testid="needsyou-badge"
              aria-label={`${queue.openItems.length} items need you`}
              className="absolute right-0.5 top-0.5 min-w-4 rounded-full border border-strong bg-warn px-1 py-px text-center text-[9px] leading-3 text-accent-ink"
            >
              {queue.openItems.length > 99 ? "99+" : queue.openItems.length}
            </span>
          )}
        </button>
      }
    >
      {() => <NeedsYouQueue queue={queue} />}
    </AdaptivePopover>
  );
}
