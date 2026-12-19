import type { KlankerInstance } from "../types/klanker";
import { apiJson, apiRequest } from "./api";

export interface MissionJob {
  id: string;
  status: string;
  prompt: string;
  summary: string;
  result?: string;
  goal?: string;
  persona?: string;
  created_at?: string;
  updated_at?: string;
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

function normalizeJob(row: Record<string, unknown>): MissionJob {
  const id = text(row.id || row.session || row.session_id);
  return {
    ...row,
    id,
    status: text(row.status || "queued").toLowerCase(),
    prompt: text(row.prompt || row.goal || row.message || ""),
    summary: text(row.summary || row.result || row.reply_summary || ""),
    goal: text(row.goal),
    persona: text(row.persona),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

export async function listMissionJobs(inst: KlankerInstance, workspace: string): Promise<MissionJob[]> {
  const r = await apiRequest<{ ok?: boolean; jobs?: Record<string, unknown>[]; error?: string }>(
    inst,
    wsPath(workspace, "jobs")
  );
  return Array.isArray(r.jobs) ? r.jobs.map(normalizeJob).filter((job) => job.id) : [];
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
