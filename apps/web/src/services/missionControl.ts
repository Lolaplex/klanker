import type { KlankerInstance } from "../types/klanker";
import { apiJson, apiRequest } from "./api";

/** The conversation of a job; later rounds share the first one's. */
export const jobSessionOf = (job: MissionJob): string => String(job.session_id || `a2a-${job.id}`);

/** Turn sessions of the jobs this chat ordered — the approvals filter treats
 *  them as owned by the chat so their asks land in its approval card. */
export function jobSessionsOrderedByChat(jobs: MissionJob[], session: string): string[] {
  if (!session) return [];
  return jobs
    .filter((job) => (job.turns || []).some((turn) => turn.kind === "order" && turn.session === session))
    .map((job) => jobSessionOf(job));
}

export interface MissionJobTurn {
  id?: string;
  ts?: string | number;
  kind?: string;
  title?: string;
  text?: string;
  status?: string;
  error?: string;
  steps?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface MissionJob {
  id: string;
  status: string;
  prompt: string;
  summary: string;
  result?: string;
  goal?: string;
  persona?: string;
  title?: string;
  mission_id?: string;
  specialist_id?: string;
  trigger_id?: string;
  step_summary?: string;
  error?: string;
  turns?: MissionJobTurn[];
  artifacts?: Record<string, unknown>[];
  created_at?: string;
  updated_at?: string | number;
  started_at?: string | number;
  finished_at?: string | number;
  [key: string]: unknown;
}

export interface OmnisearchResult {
  source: string;
  title: string;
  path: string;
  snippet: string;
  score: number;
}

const wsPath = (workspace: string, suffix: string): string =>
  `/v1/workspaces/${encodeURIComponent(workspace)}/${suffix}`;

const text = (value: unknown): string => String(value ?? "");

function objectList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row)).map((row) => ({ ...row }))
    : [];
}

function normalizeJob(row: Record<string, unknown>): MissionJob {
  const id = text(row.job_id || row.run_id || row.id || row.session || row.session_id);
  return {
    ...row,
    id,
    status: text(row.status || "queued").toLowerCase(),
    prompt: text(row.prompt || row.goal || row.message || row.title || ""),
    summary: text(row.summary || row.result || row.reply_summary || row.step_summary || ""),
    goal: text(row.goal),
    persona: text(row.persona),
    title: text(row.title),
    mission_id: text(row.mission_id),
    specialist_id: text(row.specialist_id || row.specialist),
    trigger_id: text(row.trigger_id),
    step_summary: text(row.step_summary),
    error: text(row.error),
    turns: objectList(row.turns) as MissionJobTurn[],
    artifacts: objectList(row.artifacts),
    created_at: text(row.created_at),
    updated_at: typeof row.updated_at === "number" ? row.updated_at : text(row.updated_at),
  };
}

export async function listMissionJobs(inst: KlankerInstance, workspace: string): Promise<MissionJob[]> {
  const r = await apiRequest<{ ok?: boolean; jobs?: Record<string, unknown>[]; error?: string }>(
    inst,
    wsPath(workspace, "jobs")
  );
  return Array.isArray(r.jobs) ? r.jobs.map(normalizeJob).filter((job) => job.id) : [];
}

export interface MissionJobMessageResult {
  ok: boolean;
  job_id: string;
  queued: boolean;
}

/** Write one operator instruction into a helper job. The server decides
 *  whether a running job queues it or a finished one starts its next round. */
export async function messageMissionJob(
  inst: KlankerInstance,
  workspace: string,
  jobId: string,
  text: string
): Promise<MissionJobMessageResult> {
  const r = await apiJson<{ ok?: boolean; job_id?: string; queued?: boolean }>(
    inst,
    wsPath(workspace, `jobs/${encodeURIComponent(jobId)}/message`),
    { text }
  );
  return { ok: r.ok !== false, job_id: String(r.job_id || "") || jobId, queued: r.queued === true };
}

export async function cancelMissionJob(
  inst: KlankerInstance,
  workspace: string,
  jobId: string
): Promise<MissionJob> {
  const r = await apiJson<{ job?: Record<string, unknown> }>(
    inst,
    wsPath(workspace, `jobs/${encodeURIComponent(jobId)}/cancel`),
    {}
  );
  return normalizeJob(r.job || { id: jobId, status: "cancelled" });
}

export async function omnisearchWorkspace(
  inst: KlankerInstance,
  workspace: string,
  query: string,
  limit = 12,
  signal?: AbortSignal
): Promise<OmnisearchResult[]> {
  const path = wsPath(
    workspace,
    `omnisearch?q=${encodeURIComponent(query)}&limit=${encodeURIComponent(String(limit))}`
  );
  const r = await apiRequest<{ results?: Record<string, unknown>[] }>(inst, path, { signal });
  return (Array.isArray(r.results) ? r.results : []).map((row) => ({
    source: text(row.source || "docs"),
    title: text(row.title || row.path || "untitled"),
    path: text(row.path),
    snippet: text(row.snippet),
    score: Number(row.score) || 0,
  }));
}
