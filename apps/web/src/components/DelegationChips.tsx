import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleDot, CircleSlash, ExternalLink, MessageSquareReply, PauseCircle, ThumbsUp } from "lucide-react";
import type { DelegationChip } from "../services/delegationChips";
import type { ChatMessage, KlankerInstance } from "../types/klanker";
import { listMissionJobs } from "../services/missionControl";
import { jobIdsShownInChat } from "../services/jobRows";
import { swrKey, useSWR } from "../services/swrCache";
import { t as tr } from "../i18n";

function chipMeta(row: DelegationChip): { label: string; className: string; iconClassName: string; Icon: typeof CircleDot } {
  const status = (row.status || "").toLowerCase();
  // Stopped by the person: that is no failure.
  if (status === "canceled" || status === "cancelled") {
    return { label: "stopped", className: "border-subtle text-ink-muted", iconClassName: "text-ink-muted", Icon: CircleSlash };
  }
  if (row.kind.endsWith(".done") || status === "done") {
    return { label: "done", className: "border-accent text-accent", iconClassName: "text-accent", Icon: CheckCircle2 };
  }
  if (row.kind.endsWith(".failed") || ["failed", "orphaned"].includes(status)) {
    return { label: "failed", className: "border-red-500 text-red-500", iconClassName: "text-red-500", Icon: AlertTriangle };
  }
  if (row.kind.endsWith(".blocked") || ["blocked", "waiting", "waiting_input"].includes(status)) {
    return { label: "blocked", className: "border-amber-500 text-amber-500", iconClassName: "text-amber-500", Icon: PauseCircle };
  }
  return { label: status === "queued" ? "queued" : "live", className: "border-accent text-accent", iconClassName: "text-accent animate-pulse", Icon: CircleDot };
}

function clip(text: string, max = 96): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function elapsedText(row: DelegationChip, now: number): string {
  const start = row.startedAt || row.ts;
  if (!start) return "";
  const sec = Math.max(0, Math.floor(now / 1000 - start));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h`;
}

function isTerminal(row: DelegationChip): boolean {
  const status = (row.status || "").toLowerCase();
  return row.kind.endsWith(".done") || row.kind.endsWith(".failed") || ["done", "failed", "canceled", "cancelled", "orphaned"].includes(status);
}

function isBlocked(row: DelegationChip): boolean {
  const status = (row.status || "").toLowerCase();
  return row.kind.endsWith(".blocked") || ["blocked", "waiting", "waiting_input"].includes(status);
}

function DispatchCard({
  row,
  open,
  onToggle,
  onOpen,
  onCancel,
  onApprove,
  onReply,
  now,
}: {
  row: DelegationChip;
  open: boolean;
  onToggle: () => void;
  onOpen?: (row: DelegationChip) => void;
  onCancel?: (row: DelegationChip) => void;
  onApprove?: (row: DelegationChip) => void;
  onReply?: (row: DelegationChip) => void;
  now: number;
}) {
  const meta = chipMeta(row);
  const Icon = meta.Icon;
  const title = row.title || row.summary || row.stepSummary || row.missionId || row.taskId;
  const heartbeat = elapsedText(row, now);
  const terminal = isTerminal(row);
  const blocked = isBlocked(row);
  const cancelable = !terminal && !!onCancel && !!(row.jobId || row.runId || row.taskId);
  return (
    <div
      role="button"
      tabIndex={0}
      data-delegation-chip={row.taskId}
      data-delegation-kind={row.kind}
      data-mission-id={row.missionId}
      data-dispatch-status={row.status || meta.label}
      onClick={onToggle}
      onKeyDown={(ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          onToggle();
        }
      }}
      className="min-w-0 rounded-lg border border-subtle bg-surface text-left text-[11px] text-ink-secondary transition-colors hover:border-strong"
    >
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
        {open ? <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" /> : <ChevronRight className="h-3 w-3 shrink-0 text-ink-dim" />}
        <Icon className={`h-3.5 w-3.5 shrink-0 ${meta.iconClassName}`} />
        <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${meta.className}`}>
          {tr(meta.label)}
        </span>
        <span className="shrink-0 font-semibold text-ink-primary">{row.specialist}</span>
        <span className="min-w-0 flex-1 truncate" title={title}>{clip(title, terminal ? 72 : 96)}</span>
        {heartbeat && !terminal ? <span className="shrink-0 tabular-nums text-[9px] text-ink-dim">{heartbeat}</span> : null}
      </div>
      {open && (
        <div className="flex flex-col gap-1.5 border-t border-subtle px-2.5 py-2" data-dispatch-detail={row.taskId}>
          {row.stepSummary && row.stepSummary !== title ? <div className="text-[10px] text-ink-secondary">{clip(row.stepSummary, 180)}</div> : null}
          <div className="flex flex-wrap items-center gap-1 text-[9px] text-ink-dim">
            {row.missionId ? <span className="rounded-full border border-subtle px-1.5 py-0.5">mission {row.missionId}</span> : null}
            {row.jobId ? <span className="rounded-full border border-subtle px-1.5 py-0.5">job {row.jobId}</span> : null}
            {row.runId && row.runId !== row.jobId ? <span className="rounded-full border border-subtle px-1.5 py-0.5">run {row.runId}</span> : null}
          </div>
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <button
              type="button"
              onClick={(ev) => { ev.stopPropagation(); onOpen?.(row); }}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-subtle px-1.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary"
              aria-label={`Inspect dispatch ${row.taskId}`}
              data-inspect-dispatch={row.taskId}
            >
              <ExternalLink className="h-3 w-3" /> inspect
            </button>
            {cancelable && (
              <button
                type="button"
                onClick={(ev) => { ev.stopPropagation(); onCancel?.(row); }}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-red-500 px-1.5 text-[10px] text-red-500 hover:bg-elevated"
                aria-label={`Cancel dispatch ${row.taskId}`}
                data-cancel-dispatch={row.taskId}
              >
                <CircleSlash className="h-3 w-3" /> cancel
              </button>
            )}
            {blocked && (
              <>
                <button
                  type="button"
                  onClick={(ev) => { ev.stopPropagation(); onApprove ? onApprove(row) : onOpen?.(row); }}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-accent px-1.5 text-[10px] text-accent hover:bg-elevated"
                  aria-label={`Approve dispatch ${row.taskId}`}
                  data-approve-dispatch={row.taskId}
                >
                  <ThumbsUp className="h-3 w-3" /> approve
                </button>
                <button
                  type="button"
                  onClick={(ev) => { ev.stopPropagation(); onReply ? onReply(row) : onOpen?.(row); }}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-subtle px-1.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary"
                  aria-label={`Reply to dispatch ${row.taskId}`}
                  data-reply-dispatch={row.taskId}
                >
                  <MessageSquareReply className="h-3 w-3" /> reply
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Inline dispatch lifecycle cards inside the Main-Client stream. Rows are
 *  compact operator affordances, not transcript noise: live heartbeat in the
 *  collapsed row, inspect/cancel plus blocked approve/reply actions in the
 *  expanded card, and automatic collapse once the job reaches a terminal state. */
export function DelegationChips({
  rows: allRows,
  onOpen,
  onCancel,
  onApprove,
  onReply,
  instance,
  workspace = "",
  session = "",
  messages,
}: {
  rows: DelegationChip[];
  onOpen?: (row: DelegationChip) => void;
  onCancel?: (row: DelegationChip) => void;
  onApprove?: (row: DelegationChip) => void;
  onReply?: (row: DelegationChip) => void;
  /** Chat context: jobs this chat ordered render as helper rows/result cards,
   *  so their chips drop out; chips of other jobs stay. */
  instance?: KlankerInstance;
  workspace?: string;
  session?: string;
  messages?: ChatMessage[];
}) {
  const jobsSwr = useSWR(
    instance && workspace && session ? swrKey(instance.id, workspace, "mission-jobs:chat") : "",
    () => (instance ? listMissionJobs(instance, workspace) : Promise.resolve([])),
    { ttlMs: 2_000, refreshIntervalMs: 8_000, enabled: !!instance && !!workspace && !!session },
  );
  const shown = session && messages ? jobIdsShownInChat(jobsSwr.data || [], session, messages) : null;
  // The event of a new job arrives before the job list has it: ask again and
  // wait for the answer, so its chip does not flash next to its row.
  const listed = new Set((jobsSwr.data || []).map((job) => job.id));
  const unlisted = shown ? allRows.map((row) => row.jobId || row.taskId).filter((id) => !listed.has(id)).join(" ") : "";
  const [asked, setAsked] = useState("");
  useEffect(() => {
    if (!unlisted || unlisted === asked) return;
    let live = true;
    const done = () => { if (live) setAsked(unlisted); };
    void jobsSwr.refresh().then(done, done);
    return () => { live = false; };
  }, [unlisted, asked]);
  const waiting = new Set(unlisted === asked ? [] : unlisted.split(" "));
  const rows = shown
    ? allRows.filter((row) => !shown.has(row.jobId || "") && !shown.has(row.taskId) && !waiting.has(row.jobId || row.taskId))
    : allRows;
  const [openKeys, setOpenKeys] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    setOpenKeys((cur) => {
      let changed = false;
      const next = { ...cur };
      for (const row of rows) {
        if (isTerminal(row) && next[row.key] !== false) {
          next[row.key] = false;
          changed = true;
        }
      }
      return changed ? next : cur;
    });
  }, [rows]);
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="delegation-chips" aria-label="Delegations">
      {rows.map((row) => {
        const terminal = isTerminal(row);
        const open = openKeys[row.key] ?? !terminal;
        return (
          <DispatchCard
            key={row.key}
            row={row}
            open={open}
            now={now}
            onToggle={() => setOpenKeys((cur) => ({ ...cur, [row.key]: !open }))}
            onOpen={onOpen}
            onCancel={onCancel}
            onApprove={onApprove}
            onReply={onReply}
          />
        );
      })}
    </div>
  );
}
