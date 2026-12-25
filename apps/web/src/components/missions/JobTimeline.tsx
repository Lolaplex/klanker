import { useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, CircleSlash, Clock3, Eye, FileText, Wrench } from "lucide-react";
import type { MissionJob, MissionJobTurn } from "../../services/missionControl";
import { clipText, missionTimeText } from "./missionFormat";
import { t as tr, useI18n } from "../../i18n";

const LIVE = new Set(["queued", "running", "waiting", "waiting_input", "blocked"]);
const TERMINAL = new Set(["done", "failed", "canceled", "cancelled", "orphaned"]);

function statusClass(status: string): string {
  const s = (status || "").toLowerCase();
  if (s === "done") return "border-accent text-accent";
  if (s === "blocked" || s === "waiting" || s === "waiting_input") return "border-amber-500 text-amber-500";
  if (s === "failed" || s === "canceled" || s === "cancelled" || s === "orphaned") return "border-red-500 text-red-500";
  return "border-accent text-accent";
}

function jobTitle(job: MissionJob): string {
  return job.title || job.prompt || job.goal || job.summary || job.id;
}

function turnTitle(turn: MissionJobTurn, index: number): string {
  return String(turn.title || turn.kind || turn.text || tr("turn {index}", { index: index + 1 }));
}

function turnBody(turn: MissionJobTurn): string {
  return String(turn.text || turn.summary || turn.result || turn.error || "");
}

function stepsOf(turn: MissionJobTurn): Record<string, unknown>[] {
  return Array.isArray(turn.steps) ? turn.steps.filter((row) => row && typeof row === "object") : [];
}

function stepText(step: Record<string, unknown>): string {
  return String(step.title || step.text || step.summary || step.tool || step.kind || step.name || tr("step"));
}

function artifactLabel(row: Record<string, unknown>): string {
  return String(row.name || row.title || row.path || row.ref || row.id || tr("artifact"));
}

export function jobLanes(jobs: MissionJob[]): { live: MissionJob[]; recurring: MissionJob[]; history: MissionJob[] } {
  const live: MissionJob[] = [];
  const recurring: MissionJob[] = [];
  const history: MissionJob[] = [];
  for (const job of jobs) {
    const status = (job.status || "").toLowerCase();
    if (job.trigger_id) recurring.push(job);
    if (LIVE.has(status)) live.push(job);
    else if (TERMINAL.has(status) || status) history.push(job);
  }
  const recent = (a: MissionJob, b: MissionJob) => Number(b.updated_at || b.started_at || 0) - Number(a.updated_at || a.started_at || 0);
  live.sort(recent);
  recurring.sort(recent);
  history.sort(recent);
  return { live, recurring, history };
}

function TurnRow({ turn, index }: { turn: MissionJobTurn; index: number }) {
  const [open, setOpen] = useState(index === 0);
  const steps = stepsOf(turn);
  const body = turnBody(turn);
  return (
    <div className="rounded-md border border-subtle bg-surface px-2 py-1.5" data-job-turn={turn.id || index}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-w-0 w-full items-center gap-1.5 text-left"
      >
        {open ? <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" /> : <ChevronRight className="h-3 w-3 shrink-0 text-ink-dim" />}
        <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-dim">{tr(turn.status || turn.kind || "turn {index}", turn.status || turn.kind ? undefined : { index: index + 1 })}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-primary">{clipText(turnTitle(turn, index), 110)}</span>
        {turn.ts ? <span className="shrink-0 text-[9px] text-ink-dim">{missionTimeText(turn.ts)}</span> : null}
      </button>
      {open && (
        <div className="ml-4 mt-1 flex flex-col gap-1 border-l border-subtle pl-2" data-turn-detail={turn.id || index}>
          {body && <pre className="whitespace-pre-wrap break-words text-[10px] text-ink-secondary">{body}</pre>}
          {turn.error ? <div className="flex items-start gap-1 text-[10px] text-red-500"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{String(turn.error)}</div> : null}
          {steps.map((step, stepIndex) => (
            <div key={stepIndex} className="flex min-w-0 items-start gap-1.5 rounded border border-subtle bg-main px-1.5 py-1" data-turn-step={stepIndex}>
              <Wrench className="mt-0.5 h-3 w-3 shrink-0 text-ink-dim" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[10px] text-ink-primary">{clipText(stepText(step), 120)}</div>
                {step.error ? <div className="text-[9px] text-red-500">{String(step.error)}</div> : null}
                {step.result_preview || step.preview ? <div className="truncate text-[9px] text-ink-dim">{String(step.result_preview || step.preview)}</div> : null}
              </div>
              {step.status ? <span className="shrink-0 text-[9px] uppercase text-ink-dim">{tr(String(step.status))}</span> : null}
            </div>
          ))}
          {!body && steps.length === 0 && !turn.error && <div className="text-[10px] text-ink-dim">{tr("turn recorded without detailed steps.")}</div>}
        </div>
      )}
    </div>
  );
}

function JobRow({
  job,
  defaultOpen = false,
  onInspect,
  onCancel,
  cancelling = false,
}: {
  job: MissionJob;
  defaultOpen?: boolean;
  onInspect?: (job: MissionJob) => void;
  onCancel?: (job: MissionJob) => void;
  cancelling?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const active = LIVE.has((job.status || "").toLowerCase()) && !["blocked", "waiting", "waiting_input"].includes((job.status || "").toLowerCase());
  const turns = Array.isArray(job.turns) ? job.turns : [];
  const artifacts = Array.isArray(job.artifacts) ? job.artifacts : [];
  const specialist = job.specialist_id || job.persona || "";
  return (
    <div className="rounded-lg border border-subtle bg-surface-raised" data-job-row={job.id} data-job-status={job.status}>
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={tr("Toggle job {id}", { id: job.id })}
          data-job-toggle={job.id}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-dim" />}
          <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${statusClass(job.status)}`}>{tr(job.status || "unknown")}</span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-primary" title={jobTitle(job)}>{clipText(jobTitle(job), 110)}</span>
        </button>
        {specialist && <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">{specialist}</span>}
        {job.trigger_id && <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim" title={job.trigger_id}><Clock3 className="mr-0.5 inline h-2.5 w-2.5" />{tr("trigger")}</span>}
        {onInspect && (
          <button type="button" onClick={() => onInspect(job)} aria-label={tr("Inspect job {id}", { id: job.id })} data-inspect-job={job.id} className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-muted hover:text-ink-primary">
            <Eye className="h-3.5 w-3.5" />
          </button>
        )}
        {active && onCancel && (
          <button type="button" onClick={() => onCancel(job)} disabled={cancelling} aria-label={tr("Cancel job {id}", { id: job.id })} data-cancel-job={job.id} className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-red-500 hover:text-red-400 disabled:opacity-50">
            <CircleSlash className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {(job.step_summary || job.summary) && (
        <div className="truncate px-9 pb-1.5 text-[10px] text-ink-dim" title={job.step_summary || job.summary}>{job.step_summary || job.summary}</div>
      )}
      {open && (
        <div className="flex flex-col gap-1.5 border-t border-subtle px-2.5 py-2" data-job-detail={job.id}>
          {job.prompt && job.prompt !== jobTitle(job) && (
            <div className="text-[10px] text-ink-secondary"><span className="uppercase tracking-wider text-ink-dim">{tr("brief:")} </span>{job.prompt}</div>
          )}
          {job.error && <div className="flex items-start gap-1 rounded border border-red-500 px-1.5 py-1 text-[10px] text-red-500"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{job.error}</div>}
          {turns.length > 0 ? (
            <div className="flex flex-col gap-1" data-job-turns={job.id}>
              {turns.map((turn, index) => <TurnRow key={String(turn.id || index)} turn={turn} index={index} />)}
            </div>
          ) : (
            <div className="rounded-md border border-subtle bg-surface px-2 py-1.5 text-[10px] text-ink-dim" data-job-turns-empty={job.id}>
              {tr("no turn entries recorded yet")}{job.step_summary ? tr(" — latest step: {step}", { step: job.step_summary }) : "."}
            </div>
          )}
          {artifacts.length > 0 && (
            <div className="flex flex-wrap items-center gap-1" data-job-artifacts={job.id}>
              {artifacts.map((artifact, index) => (
                <span key={index} className="inline-flex items-center gap-1 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">
                  <FileText className="h-2.5 w-2.5" />{clipText(artifactLabel(artifact), 48)}
                </span>
              ))}
            </div>
          )}
          {(job.result || job.summary) && (
            <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded border border-subtle bg-surface px-1.5 py-1 text-[10px] text-ink-secondary">{job.result || job.summary}</pre>
          )}
        </div>
      )}
    </div>
  );
}

function Lane({ label, jobs, empty, onInspect, onCancel, busyJob, defaultOpenFirst = false }: {
  label: string;
  jobs: MissionJob[];
  empty: string;
  onInspect?: (job: MissionJob) => void;
  onCancel?: (job: MissionJob) => void;
  busyJob?: string;
  defaultOpenFirst?: boolean;
}) {
  return (
    <section className="flex flex-col gap-1" aria-label={label} data-job-lane={label}>
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-ink-dim">
        <span>{label}</span><span className="rounded-full border border-subtle px-1.5 py-0.5">{jobs.length}</span>
      </div>
      {jobs.length === 0 ? (
        <div className="rounded-md border border-subtle bg-surface-raised px-3 py-2 text-center text-[10px] text-ink-dim">{empty}</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {jobs.map((job, index) => (
            <JobRow key={`${label}-${job.id}`} job={job} defaultOpen={defaultOpenFirst && index === 0} onInspect={onInspect} onCancel={onCancel} cancelling={busyJob === job.id} />
          ))}
        </div>
      )}
    </section>
  );
}

/** ORCH-4 Job→Turn timeline. Every job is expandable in place; turns and
 *  their step rows come straight from the durable job manifest so the cockpit
 *  is an execution view, not a black-box status pill. */
export function JobTimeline({
  jobs,
  onInspect,
  onCancel,
  busyJob = "",
}: {
  jobs: MissionJob[];
  onInspect?: (job: MissionJob) => void;
  onCancel?: (job: MissionJob) => void;
  busyJob?: string;
  defaultOpenFirst?: boolean;
}) {
  useI18n();
  const lanes = useMemo(() => jobLanes(jobs), [jobs]);
  return (
    <div className="flex flex-col gap-3" data-testid="mission-job-timeline">
      <Lane label={tr("Live & Blocked")} jobs={lanes.live} defaultOpenFirst empty={tr("no live or blocked jobs.")} onInspect={onInspect} onCancel={onCancel} busyJob={busyJob} />
      <Lane label={tr("Recurring Triggers")} jobs={lanes.recurring} empty={tr("no recurring trigger jobs.")} onInspect={onInspect} onCancel={onCancel} busyJob={busyJob} />
      <Lane label={tr("History")} jobs={lanes.history} empty={tr("no job history yet.")} onInspect={onInspect} onCancel={onCancel} busyJob={busyJob} />
    </div>
  );
}

export default JobTimeline;
