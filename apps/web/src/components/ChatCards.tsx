import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ChatMessage } from "../types/klanker";
import { t as tr } from "../i18n";
import { TeamFaces } from "./TeamFaces";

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
  const result = message.resultCard;
  if (result) {
    return (
      <div className="flex flex-col gap-1.5 rounded-xl border border-subtle bg-surface p-3" data-testid="result-card">
        <div className="flex items-center gap-2 text-[11px] text-ink-dim">
          {result.members?.length ? <TeamFaces workspace={result.workspace || workspace} members={result.members} /> : null}
          <span className="min-w-0 flex-1 truncate">{result.workspace_label}</span>
          <span className={result.status === "done" ? "text-success" : "text-danger"}>{tr(result.status)}</span>
        </div>
        <div className="text-[13px] font-semibold text-ink-primary">{result.title}</div>
        {result.text ? <div className="line-clamp-4 text-[12px] text-ink-secondary">{result.text}</div> : null}
        <button type="button" onClick={() => onOpen?.(result.session_id, "", result.title, result.workspace)} className={`${button} self-start max-md:min-h-9 max-md:px-3 max-md:text-[11px]`}>
          {tr("Open chat")}
        </button>
      </div>
    );
  }
  const card = message.routeCard;
  if (card) {
    return (
      <div className="border border-subtle rounded-lg bg-surface px-3 py-2 flex items-center justify-between gap-2" data-testid="route-card">
        <div className="flex min-w-0 items-center gap-2 max-md:flex-wrap max-md:gap-y-1.5">
          <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">
            {card.action === "create" ? tr("Created topic") : tr("Attached topic")}
          </span>
          {card.workspace_label ? (
            <span className="shrink-0 text-[10px] text-ink-dim" data-testid="route-card-workspace">{card.workspace_label}</span>
          ) : null}
          {card.members?.length ? <TeamFaces workspace={card.workspace || workspace} members={card.members} size={16} /> : null}
          <span className="min-w-0 truncate text-[11px] text-ink-primary max-md:w-full max-md:text-[12px]">{card.mission_title}</span>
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
