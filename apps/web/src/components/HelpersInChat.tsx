import { useEffect, useState } from "react";
import { CircleSlash, SendHorizontal } from "lucide-react";
import type { ChatMessage, KlankerInstance } from "../types/klanker";
import {
  cancelMissionJob,
  jobSessionOf,
  jobSessionsOrderedByChat,
  listMissionJobs,
  messageMissionJob,
  type MissionJob,
} from "../services/missionControl";
import { swrKey, useSWR } from "../services/swrCache";
import { isOpenJob, jobAwaitingApproval } from "../services/jobRows";
import { prettifyModelId } from "../providerDisplay";
import { t as tr, useI18n } from "../i18n";
import { JobRow } from "./JobTimeline";
import { humanToolDisplay } from "./ToolTimelineRows";

const DONE = new Set(["done"]);
const DEAD = new Set(["canceled", "cancelled"]);

function modelOf(job: MissionJob): string {
  const order = [...(job.turns || [])].reverse().find((turn) => turn.kind === "order" && turn.model);
  return prettifyModelId(String(order?.model || job.model || ""));
}

function age(job: MissionJob): string {
  const start = Number(job.started_at) || 0;
  if (!start) return "";
  const end = isOpenJob(job) ? Date.now() / 1000 : Number(job.updated_at) || start;
  const sec = Math.max(0, Math.round(end - start));
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m` : `${Math.floor(sec / 3600)}h`;
}

function titleOf(job: MissionJob): string {
  return job.title || job.prompt || job.goal || job.summary || job.id;
}

/** What the helper does or asks right now. */
function stepOf(job: MissionJob): string {
  if (!isOpenJob(job)) return "";
  const ask = [...(job.turns || [])].reverse().find((turn) => turn.kind === "ask");
  if (ask) return tr("asks {name}: {text}", { name: String(ask.to || ""), text: String(ask.text || "") });
  if (!job.step_summary) return "";
  return job.step_summary === "starting" ? tr("starting") : humanToolDisplay(job.step_summary, {}, tr).label;
}

function HelperRow({ job, waiting, onOpen }: { job: MissionJob; waiting?: boolean; onOpen: (job: MissionJob) => void }) {
  useI18n();
  const working = isOpenJob(job);
  const failed = ["failed", "orphaned"].includes((job.status || "").toLowerCase());
  return (
    <div data-helper-row={job.id} data-status={job.status} className="flex items-center gap-2 rounded-lg border border-subtle bg-surface px-2.5 py-1.5 text-[11px]">
      {working ? (
        <span data-helper-working className="h-3 w-3 shrink-0 rounded-full border border-accent border-t-transparent animate-spin" aria-label={tr("working")} />
      ) : (
        <span data-helper-done={job.status === "done" ? "true" : undefined} className={`h-1.5 w-1.5 shrink-0 rounded-full ${failed ? "bg-red-500" : "bg-ink-secondary"}`} />
      )}
      <button type="button" onClick={() => onOpen(job)} className="flex min-w-0 flex-1 items-center gap-2 text-left" title={tr("Open conversation")}>
        <span className="min-w-0 flex-1 truncate text-ink-primary">{titleOf(job)}</span>
        {waiting ? <span className="shrink-0 text-[10px] text-amber-500">{tr("waiting for your approval")}</span>
          : stepOf(job) ? <span className="max-w-[45%] shrink truncate text-[10px] text-ink-muted" title={stepOf(job)}>{stepOf(job)}</span> : null}
        {modelOf(job) ? <span className="shrink-0 text-[10px] text-ink-muted">{modelOf(job)}</span> : null}
      </button>
      <span className="shrink-0 tabular-nums text-[10px] text-ink-dim">{age(job)}</span>
    </div>
  );
}

function HelperDetail({ instance, workspace, job, onBack, onChanged }: {
  instance: KlankerInstance;
  workspace: string;
  job: MissionJob;
  onBack: () => void;
  onChanged: () => void;
}) {
  useI18n();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const running = isOpenJob(job);
  const send = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setNote("");
    setError("");
    try {
      const out = await messageMissionJob(instance, workspace, job.id, value);
      setText("");
      setNote(out.queued ? tr("Queued — the helper takes it next.") : tr("Sent — the helper goes on."));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const stop = () => {
    setBusy(true);
    setNote("");
    setError("");
    void cancelMissionJob(instance, workspace, job.id)
      .then(() => onChanged())
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div data-helper-detail={job.id} className="flex flex-col gap-2 rounded-lg border border-subtle bg-surface-raised p-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <button type="button" data-helper-back onClick={onBack} className="shrink-0 rounded-md border border-subtle px-2 py-1 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary">
          {tr("Back to chat")}
        </button>
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-ink-primary">{titleOf(job)}</span>
        {running ? (
          <button type="button" data-helper-stop={job.id} onClick={stop} disabled={busy} className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-red-500 hover:border-strong disabled:opacity-50">
            <CircleSlash className="h-3 w-3" />{tr("Stop")}
          </button>
        ) : null}
      </div>
      <JobRow job={job} defaultOpen />
      <div className="flex items-center gap-1.5">
        <input
          value={text}
          aria-label={tr("Write to this helper")}
          placeholder={tr("Write to this helper")}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void send();
          }}
          className="min-w-0 flex-1 rounded-md border border-subtle bg-main px-2 py-1.5 text-[11px] text-ink-primary outline-none focus:border-strong"
        />
        <button type="button" data-helper-send={job.id} aria-label={tr("send")} onClick={() => void send()} disabled={busy || !text.trim()} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-subtle text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-40">
          <SendHorizontal className="h-3.5 w-3.5" />
        </button>
      </div>
      {note ? <div className="text-[10px] text-ink-muted" role="status">{note}</div> : null}
      {error ? <div className="text-[10px] text-red-500" role="alert">{error}</div> : null}
    </div>
  );
}

/** Compact helper dock at the end of the chat that ordered the jobs. */
export function HelpersInChat({ instance, workspace, session, messages, approvals = [] }: {
  instance: KlankerInstance;
  workspace: string;
  session: string;
  messages: ChatMessage[];
  approvals?: { session?: string }[];
}) {
  useI18n();
  const [openId, setOpenId] = useState("");
  const [showDone, setShowDone] = useState(false);
  const swr = useSWR(
    swrKey(instance.id, workspace, "mission-jobs:chat"),
    () => listMissionJobs(instance, workspace),
    { ttlMs: 2_000, refreshIntervalMs: openId ? 2_500 : 8_000, enabled: !!workspace && !!session },
  );
  const jobs = swr.data || [];
  const ordered = new Set(jobSessionsOrderedByChat(jobs, session));
  const landed = new Set(messages.flatMap((message) => (message.jobResults || []).map((row) => row.task_id)));
  const rows = jobs.filter((job) => ordered.has(jobSessionOf(job)) && !landed.has(job.id) && !DEAD.has((job.status || "").toLowerCase()));
  const active = rows.filter((job) => !DONE.has((job.status || "").toLowerCase()));
  const done = rows.filter((job) => DONE.has((job.status || "").toLowerCase()));
  const openJob = rows.find((job) => job.id === openId) || null;
  useEffect(() => {
    if (openId && !openJob) setOpenId("");
  }, [openId, openJob]);
  if (!rows.length) return null;
  if (openJob) {
    return (
      <div data-testid="helpers-in-chat">
        <HelperDetail instance={instance} workspace={workspace} job={openJob} onBack={() => setOpenId("")} onChanged={() => void swr.refresh()} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1" data-testid="helpers-in-chat">
      {active.map((job) => <HelperRow key={job.id} job={job} waiting={isOpenJob(job) && jobAwaitingApproval(job, approvals)} onOpen={(row) => setOpenId(row.id)} />)}
      {done.length ? (
        <button type="button" data-helpers-done onClick={() => setShowDone((v) => !v)} aria-expanded={showDone} className="flex items-center gap-2 rounded-lg border border-subtle bg-surface px-2.5 py-1.5 text-left text-[11px] text-ink-secondary hover:border-strong">
          <span className="h-1.5 w-1.5 rounded-full bg-ink-secondary" />
          {tr("{count} helpers done", { count: done.length })}
        </button>
      ) : null}
      {showDone ? done.map((job) => <HelperRow key={job.id} job={job} onOpen={(row) => setOpenId(row.id)} />) : null}
    </div>
  );
}

export default HelpersInChat;
