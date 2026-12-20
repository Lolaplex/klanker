import React, { useCallback, useMemo, useState } from "react";
import { ArrowRight, CircleSlash, Pause, RefreshCw } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { listA2AThreads } from "../services/a2aApi";
import { cancelMissionJob, listMissionJobs, type MissionJob } from "../services/missionControl";
import { swrKey, useSWR } from "../services/swrCache";
import { SurfaceShell, SurfaceSection, surfaceBtnClass } from "./SurfaceShell";

const SpecialistsTab = React.lazy(() => import("./SpecialistsTab"));

const STATUS_STYLE: Record<string, string> = {
  running: "border-accent text-accent",
  queued: "border-amber-500 text-amber-500",
  done: "border-strong text-ink-muted",
  failed: "border-red-500 text-red-500",
  cancelled: "border-strong text-ink-dim",
};

function statusClass(status: string): string {
  return STATUS_STYLE[(status || "").toLowerCase()] || "border-strong text-ink-muted";
}

function timeText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value))) {
    const n = Number(value);
    const ms = n > 10_000_000_000 ? n : n * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  }
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

function clip(text: string, max = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function isActive(job: MissionJob): boolean {
  return ["queued", "running"].includes((job.status || "").toLowerCase());
}

/** Mission Control: one operator glance over durable background jobs and
 *  the signed A2A swarm lane. This component is lazy-mounted as a builtin
 *  plugin tab so the base chat bundle never pays its cost. */
export function MissionControlPanel({
  instance,
  workspace,
  onOpenInbox,
  onEditSpecialist,
  onNewSpecialist,
  toolbar,
}: {
  instance: KlankerInstance;
  workspace: string;
  onOpenInbox?: (workspace: string) => void;
  onEditSpecialist?: (id: string) => void;
  onNewSpecialist?: () => void;
  /** Outer surface tabs (missions/jobs) injected by the missions overview so
   *  the shell toolbar stays in one consistent row. */
  toolbar?: React.ReactNode;
}) {
  const [note, setNote] = useState("");
  const [busyJob, setBusyJob] = useState("");
  const [tab, setTab] = useState<"missions" | "specialists">("missions");
  const jobsKey = swrKey(instance.id, workspace, "mission-jobs");
  const a2aKey = swrKey(instance.id, workspace, "a2a-threads");
  const jobsSwr = useSWR(jobsKey, () => listMissionJobs(instance, workspace), {
    ttlMs: 10_000,
    persist: "session",
  });
  const a2aSwr = useSWR(a2aKey, () => listA2AThreads(instance, workspace), {
    ttlMs: 10_000,
    persist: "session",
  });

  const jobs = useMemo(() => jobsSwr.data || [], [jobsSwr.data]);
  const activeJobs = useMemo(() => jobs.filter(isActive), [jobs]);
  const recentJobs = useMemo(() => jobs.filter((job) => !isActive(job)).slice(0, 12), [jobs]);
  const threads = useMemo(() => a2aSwr.data?.threads || [], [a2aSwr.data]);
  const openThreads = useMemo(
    () => threads.filter((thread) => !["done", "failed", "dead_letter", "cancelled"].includes((thread.status || "").toLowerCase())),
    [threads]
  );

  const refresh = useCallback(async () => {
    setNote("");
    try {
      await Promise.all([jobsSwr.refresh(), a2aSwr.refresh()]);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [jobsSwr.refresh, a2aSwr.refresh]);

  const cancel = useCallback(async (job: MissionJob) => {
    if (busyJob) return;
    setBusyJob(job.id);
    setNote("");
    try {
      await cancelMissionJob(instance, workspace, job.id);
      await jobsSwr.refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyJob("");
    }
  }, [busyJob, instance, workspace, jobsSwr.refresh]);

  const renderJob = (job: MissionJob) => {
    const active = isActive(job);
    const stamp = timeText(job.updated_at || job.finished_at || job.started_at || job.created_at);
    return (
      <article key={job.id} className="flex flex-col gap-1.5 rounded-lg border border-subtle bg-surface/60 p-2.5 transition-colors hover:bg-hover/60" data-job-status={job.status}>
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary" title={job.prompt || job.goal || job.id}>
            {clip(job.prompt || job.goal || job.id, 90)}
          </span>
          <span className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${statusClass(job.status)}`}>
            {job.status || "unknown"}
          </span>
          {active && (
            <button
              type="button"
              onClick={() => void cancel(job)}
              disabled={!!busyJob}
              aria-label={`Cancel job ${job.id}`}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-red-500 px-1.5 text-[10px] text-red-500 hover:bg-elevated disabled:opacity-50"
            >
              <CircleSlash className="h-3 w-3" />
              {busyJob === job.id ? "cancelling" : "cancel"}
            </button>
          )}
        </div>
        {(job.summary || job.result) && (
          <p className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] text-ink-secondary">{clip(job.summary || String(job.result || ""))}</p>
        )}
        <div className="flex min-w-0 items-center gap-2 text-[10px] text-ink-dim">
          <span className="truncate">{job.id}</span>
          {job.persona && <span className="shrink-0">· {job.persona}</span>}
          {stamp && <span className="shrink-0">· {stamp}</span>}
        </div>
      </article>
    );
  };

  const loading = jobsSwr.isLoading || a2aSwr.isLoading;
  const error = note || jobsSwr.error || a2aSwr.error;

  return (
    <SurfaceShell
      title="Mission Control"
      subtitle={workspace || "workspace"}
      ariaLabel="Mission Control"
      actions={
        <button type="button" onClick={() => void refresh()} aria-label="Refresh mission control" className={surfaceBtnClass}>
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </button>
      }
      toolbar={
        <>
          {toolbar}
          <span className="flex items-center gap-1" role="tablist" aria-label="Mission control sections" data-testid="mission-control-tabs">
            {(["missions", "specialists"] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                data-mc-tab={key}
                onClick={() => setTab(key)}
                className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider transition-colors ${
                  tab === key
                    ? "border-strong bg-hover text-ink-primary"
                    : "border-subtle text-ink-dim hover:border-strong hover:text-ink-primary"
                }`}
              >
                {key === "missions" ? "jobs" : key}
              </button>
            ))}
          </span>
        </>
      }
    >
      {tab === "specialists" ? (
        <React.Suspense fallback={<div className="text-[11px] text-ink-dim">loading specialists…</div>}>
          <SpecialistsTab instance={instance} workspace={workspace} onEditSpecialist={onEditSpecialist} onNewSpecialist={onNewSpecialist} embedded />
        </React.Suspense>
      ) : (
      <>
      {error && <div className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500">{error}</div>}
      {loading && <div className="text-[11px] text-ink-dim">loading mission state…</div>}

      <SurfaceSection
        label="a2a swarm"
        ariaLabel="A2A swarm summary"
        action={
          <>
            <span className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${a2aSwr.data?.paused ? "border-red-500 text-red-500" : "border-accent text-accent"}`}>
              {a2aSwr.data?.paused ? "killed" : "live"}
            </span>
            <button
              type="button"
              onClick={() => onOpenInbox?.(workspace)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-subtle px-2 font-mono text-[10px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary"
            >
              open inbox <ArrowRight className="h-3 w-3" />
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-2 rounded-lg border border-subtle bg-surface/60 p-2.5">
          <div className="text-[12px] text-ink-primary">{openThreads.length} open thread{openThreads.length === 1 ? "" : "s"}</div>
          {a2aSwr.data?.paused ? (
            <div className="rounded-md border border-red-500 bg-surface/60 px-2 py-1.5 text-[11px] text-red-500">
              workspace kill switch is engaged; signed dispatch is paused.
            </div>
          ) : threads.length === 0 && !a2aSwr.isLoading && !a2aSwr.error ? (
            <div className="text-[11px] text-ink-dim">no inter-persona swarm traffic yet.</div>
          ) : (
            <div className="flex flex-col gap-1">
              {threads.slice(0, 4).map((thread) => (
                <div key={thread.conversation_id} className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface/60 px-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary">{thread.subject || thread.conversation_id}</span>
                  {thread.paused && <Pause className="h-3 w-3 shrink-0 text-red-500" />}
                  <span className="shrink-0 text-[10px] uppercase text-ink-dim">{thread.status}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </SurfaceSection>

      <SurfaceSection label="active background jobs" count={activeJobs.length} ariaLabel="Active background jobs">
        {activeJobs.length === 0 && !jobsSwr.isLoading ? (
          <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-4 text-center text-[11px] text-ink-dim">no active jobs.</div>
        ) : (
          <div className="flex flex-col gap-1.5">{activeJobs.map(renderJob)}</div>
        )}
      </SurfaceSection>

      <SurfaceSection label="recent durable runs" count={recentJobs.length} ariaLabel="Recent durable runs">
        {recentJobs.length === 0 && !jobsSwr.isLoading ? (
          <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-4 text-center text-[11px] text-ink-dim">no completed job history yet.</div>
        ) : (
          <div className="flex flex-col gap-1.5">{recentJobs.map(renderJob)}</div>
        )}
      </SurfaceSection>
      </>
      )}
    </SurfaceShell>
  );
}

export default MissionControlPanel;
