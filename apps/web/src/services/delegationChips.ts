import type { RelayEvent } from "../types/klanker";

/** MAIN-3/ORCH-4 inline dispatch stream row. Delegation events use the
 *  canonical `{mission_id, task_id, specialist, summary}` contract; durable
 *  job events use `{job_id, mission_id, specialist_id, title, step_summary}`.
 *  Both fold into one row per execution unit. */
export interface DelegationChip {
  key: string;
  kind: string;
  missionId: string;
  taskId: string;
  specialist: string;
  summary: string;
  workspace: string;
  ts: number;
  jobId?: string;
  runId?: string;
  title?: string;
  stepSummary?: string;
  status?: string;
  startedAt?: number;
  updatedAt?: number;
  needsYouId?: string;
}

export function isDelegationEventKind(kind: string): boolean {
  return ["delegation.started", "delegation.blocked", "delegation.done", "delegation.failed"].includes(kind);
}

export function isJobEventKind(kind: string): boolean {
  return ["job.started", "job.progress", "job.blocked", "job.done", "job.failed"].includes(kind);
}

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function num(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function delegationEventKey(workspace: string, missionId: string, taskId: string): string {
  return `${workspace}\u0000${missionId}\u0000${taskId}`;
}

/** Fold one relay delegation event into the chip list. Unknown/malformed
 *  events are ignored loudly by omission rather than fabricating stream rows. */
export function upsertDelegationChip(rows: DelegationChip[], ev: RelayEvent, maxRows = 8): DelegationChip[] {
  if (!isDelegationEventKind(ev.kind)) return rows;
  const missionId = text(ev.payload.mission_id);
  const taskId = text(ev.payload.task_id);
  const specialist = text(ev.payload.specialist);
  if (!missionId || !taskId || !specialist) return rows;
  const workspace = text(ev.workspace || ev.payload.workspace);
  const key = delegationEventKey(workspace, missionId, taskId);
  const status = ev.kind === "delegation.done" ? "done" : ev.kind === "delegation.failed" ? "failed" : ev.kind === "delegation.blocked" ? "blocked" : "running";
  const nextRow: DelegationChip = {
    key,
    kind: ev.kind,
    missionId,
    taskId,
    jobId: taskId,
    runId: taskId,
    specialist,
    title: typeof ev.payload.title === "string" ? ev.payload.title : "",
    summary: typeof ev.payload.summary === "string" ? ev.payload.summary : text(ev.payload.summary),
    stepSummary: typeof ev.payload.summary === "string" ? ev.payload.summary : text(ev.payload.summary),
    status,
    workspace,
    ts: Number(ev.ts || Date.now() / 1000),
    needsYouId: text(ev.payload.needsyou_id || ev.payload.item_id),
  };
  const idx = rows.findIndex((row) => row.key === key);
  const next = idx >= 0
    ? rows.map((row, i) => (i === idx ? { ...row, ...nextRow } : row))
    : [...rows, nextRow];
  return next.slice(-Math.max(1, maxRows));
}

/** Fold one canonical RunSupervisor `job.*` SSE event. The job id is the
 *  stable identity even when a mission id has not been routed yet. */
export function upsertJobChip(rows: DelegationChip[], ev: RelayEvent, maxRows = 8): DelegationChip[] {
  if (!isJobEventKind(ev.kind)) return rows;
  const jobId = text(ev.payload.job_id || ev.payload.run_id || ev.payload.run);
  if (!jobId) return rows;
  const workspace = text(ev.workspace || ev.payload.ws_id || ev.payload.workspace);
  const key = `job\u0000${workspace}\u0000${jobId}`;
  const idx = rows.findIndex((row) => row.key === key || (jobId && row.jobId === jobId));
  const existing = idx >= 0 ? rows[idx] : undefined;
  const eventMissionId = text(ev.payload.mission_id);
  const eventSpecialist = text(ev.payload.specialist_id || ev.payload.specialist);
  if (!existing && !eventMissionId && !eventSpecialist) return rows;
  const missionId = eventMissionId || existing?.missionId || "";
  const specialist = eventSpecialist || existing?.specialist || text(ev.payload.persona) || "specialist";
  const status = text(ev.payload.status) || (ev.kind === "job.done" ? "done" : ev.kind === "job.failed" ? "failed" : ev.kind === "job.blocked" ? "blocked" : "running");
  const summary = text(ev.payload.step_summary || ev.payload.summary) || existing?.summary || "";
  const title = text(ev.payload.title) || summary || existing?.title || jobId;
  const nextRow: DelegationChip = {
    key,
    kind: ev.kind,
    missionId,
    taskId: jobId,
    jobId,
    runId: text(ev.payload.run_id || ev.payload.run) || jobId,
    specialist,
    title,
    summary,
    stepSummary: summary,
    status,
    workspace,
    ts: Number(ev.ts || Date.now() / 1000),
    startedAt: num(ev.payload.started_at),
    updatedAt: num(ev.payload.updated_at),
    needsYouId: text(ev.payload.needsyou_id || ev.payload.item_id),
  };
  const next = idx >= 0
    ? rows.map((row, i) => (i === idx ? { ...row, ...nextRow } : row))
    : [...rows, nextRow];
  return next.slice(-Math.max(1, maxRows));
}
