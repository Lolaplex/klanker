import { useEffect, useState } from "react";
import { ChevronRight, CircleSlash, MessageSquare } from "lucide-react";
import type { ChatMessage, KlankerInstance } from "../types/klanker";
import { cancelMissionJob, listMissionJobs, type MissionJob } from "../services/missionControl";
import { swrKey, useSWR } from "../services/swrCache";
import { isOpenJob, jobAwaitingApproval, jobNode, jobSessionOf, jobsOfChat } from "../services/jobRows";
import { humanToolDisplay } from "./ToolTimelineRows";
import { t as tr } from "../i18n";
import { TopicField } from "./TopicField";

type OpenSession = (sessionId: string, missionId: string, title: string, workspace?: string, specialist?: string) => void;

const DOT: Record<string, string> = {
  running: "bg-emerald-400 animate-pulse",
  waiting: "bg-amber-500",
  done: "bg-ink-secondary",
  failed: "bg-red-500",
  idle: "bg-ink-muted",
};
const STATUS: Record<string, string> = {
  running: "running", queued: "waiting", blocked: "needs you", done: "done",
  failed: "failed", orphaned: "failed", canceled: "stopped", cancelled: "stopped",
};
const button = "shrink-0 rounded-md border border-subtle px-2 py-1 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary";

/** Where a message went, or what came back: lines the lead chat keeps. */
export function ChatCard({ message, workspace, onOpen }: {
  message: ChatMessage;
  workspace: string;
  onOpen?: OpenSession;
}) {
  const [shown, setShown] = useState("");
  const card = message.routeCard;
  if (card) {
    return (
      <div className="border border-subtle rounded-lg bg-surface px-3 py-2 flex items-center justify-between gap-2" data-testid="route-card">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">
            {card.action === "create" ? tr("Created topic") : tr("Attached topic")}
          </span>
          {card.workspace_label ? (
            <span className="shrink-0 text-[10px] text-ink-dim" data-testid="route-card-workspace">{card.workspace_label}</span>
          ) : null}
          <span className="min-w-0 truncate text-[11px] text-ink-primary">{card.mission_title}</span>
        </div>
        <button type="button" onClick={() => onOpen?.(card.session_id, card.mission_id, card.mission_title, card.workspace)} className={button}>
          {tr("Open chat")}
        </button>
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-lg border border-subtle bg-surface text-[11px]" data-testid="job-results">
      {(message.jobResults || []).map((job) => (
        <div key={job.task_id} className="border-b border-subtle last:border-b-0">
          <button
            type="button"
            aria-expanded={shown === job.task_id}
            onClick={() => setShown(shown === job.task_id ? "" : job.task_id)}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-hover"
          >
            <ChevronRight className={`h-3 w-3 shrink-0 text-ink-dim transition-transform ${shown === job.task_id ? "rotate-90" : ""}`} />
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${job.status === "done" ? DOT.done : DOT.failed}`} />
            <span className="shrink-0 font-semibold text-ink-primary">{job.specialist}</span>
            <span className="min-w-0 flex-1 truncate text-ink-secondary">{job.title}</span>
            <span className="shrink-0 text-[10px] text-ink-muted">{tr(STATUS[job.status] || job.status)}</span>
          </button>
          {shown === job.task_id ? (
            <div className="border-t border-subtle px-3 py-2">
              <div className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-ink-secondary">{job.text}</div>
              <button type="button" className={`${button} mt-2`} onClick={() => onOpen?.(`a2a-${job.task_id}`, "", job.title, workspace, job.specialist)}>
                {tr("Open conversation")}
              </button>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function age(job: MissionJob): string {
  const start = Number(job.started_at) || 0;
  if (!start) return "";
  const end = isOpenJob(job) ? Date.now() / 1000 : Number(job.updated_at) || start;
  const sec = Math.max(0, Math.round(end - start));
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m` : `${Math.floor(sec / 3600)}h`;
}

/** The jobs this chat handed out and still waits for. */
export function JobRows({ instance, workspace, session, messages, onOpen, approvals = [] }: {
  instance: KlankerInstance;
  workspace: string;
  session: string;
  messages: ChatMessage[];
  onOpen?: OpenSession;
  /** Visible pending approvals — a job whose turn session has one waits
   *  for the user's decision, not for its next step. */
  approvals?: { session?: string }[];
}) {
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const swr = useSWR(
    swrKey(instance.id, workspace, "mission-jobs:chat"),
    () => listMissionJobs(instance, workspace),
    { ttlMs: 2_000, refreshIntervalMs: open ? 2_500 : 8_000, enabled: !!workspace && !!session },
  );
  const rows = jobsOfChat(swr.data || [], session, messages);
  useEffect(() => setOpen(rows.length > 0), [rows.length]);
  if (!rows.length) return null;
  const show = (job: MissionJob) => onOpen?.(jobSessionOf(job), job.mission_id || "", job.title || job.id, workspace, job.specialist_id);
  return (
    <div className="space-y-1.5" data-testid="job-rows">
      <TopicField
        className="h-20"
        nodes={rows.map(jobNode)}
        label={tr("{done} of {total} jobs finished", { done: rows.filter((j) => j.status === "done").length, total: rows.length })}
        onOpen={(id) => {
          const job = rows.find((row) => row.id === id);
          if (job) show(job);
        }}
      />
      {rows.map((job) => {
        const ask = [...(job.turns || [])].reverse().find((turn) => turn.kind === "ask");
        const waitsApproval = isOpenJob(job) && jobAwaitingApproval(job, approvals);
        const node = jobNode(job);
        return (
          <div key={job.id} data-job={job.id} data-status={job.status} className="group flex items-center gap-2 rounded-lg border border-subtle bg-surface px-3 py-1.5 text-[11px]">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[node.state]}`} />
            <button type="button" onClick={() => show(job)} className="flex min-w-0 flex-1 items-center gap-2 text-left" title={tr("Open conversation")}>
              <span className="shrink-0 font-semibold text-ink-primary">{job.specialist_id}</span>
              <span className="min-w-0 truncate text-ink-secondary">{job.title}</span>
              <span className="min-w-0 shrink truncate text-[10px] text-ink-muted">
                {waitsApproval
                  ? tr("waiting for your approval")
                  : ask && isOpenJob(job)
                    ? tr("asks {name}: {text}", { name: String(ask.to || ""), text: String(ask.text || "") })
                    : isOpenJob(job) && job.step_summary === "starting" ? tr("starting")
                    : isOpenJob(job) && job.step_summary ? humanToolDisplay(job.step_summary, {}, tr).label : tr(STATUS[job.status] || job.status)}
              </span>
            </button>
            <span className="shrink-0 tabular-nums text-[10px] text-ink-dim">{age(job)}</span>
            <MessageSquare className="h-3 w-3 shrink-0 text-ink-dim opacity-0 group-hover:opacity-100" />
            {isOpenJob(job) ? (
              <button
                type="button"
                aria-label={tr("Stop this job")}
                title={tr("Stop this job")}
                className="shrink-0 text-ink-dim hover:text-red-500"
                onClick={() => {
                  setNote("");
                  void cancelMissionJob(instance, workspace, job.id)
                    .then(() => swr.refresh())
                    .catch((e) => setNote(e instanceof Error ? e.message : String(e)));
                }}
              >
                <CircleSlash className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        );
      })}
      {note ? <div role="alert" className="text-[10px] text-red-500">{note}</div> : null}
    </div>
  );
}
