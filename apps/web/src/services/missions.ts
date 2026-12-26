import type { KlankerInstance } from "../types/klanker";
import { apiJson, apiRequest } from "./api";

/** Typed wrappers for the MISSION-2 operator HTTP surface (`/v1/missions`).
 *  The projection shape mirrors agents_store.mission_store.get_mission:
 *  meta/summary blobs plus cardinality-many milestones, links, participants. */

export type MissionStatus = "active" | "waiting" | "blocked" | "done" | "archived" | string;

export interface MissionMeta {
  title: string;
  goal: string;
  status: MissionStatus;
  workspace_id?: string;
  auto_managed?: boolean;
  title_locked?: boolean;
  status_locked?: boolean;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  merged_into?: string;
  split_from?: string;
  dismissed?: boolean;
  [key: string]: unknown;
}

export interface MissionSummary {
  decisions: string[];
  outcomes: string[];
  open_questions: string[];
  next_action: string;
}

export interface MissionMilestone {
  id: string;
  ts: string;
  kind: string;
  text: string;
  evidence_ref?: string | null;
}

export type MissionLinkKind = "task" | "artifact" | "evidence" | "thread" | "repo" | "pr" | "issue" | string;

export interface MissionLink {
  id: string;
  kind: MissionLinkKind;
  ref: string;
}

export interface Mission {
  mission_id: string;
  entity: string;
  workspace: string;
  meta: MissionMeta;
  summary: MissionSummary;
  participants: string[];
  milestones: MissionMilestone[];
  links: MissionLink[];
  primary_session?: string;
}

export interface MissionPatch {
  title?: string;
  goal?: string;
  status?: MissionStatus;
  auto_managed?: boolean;
  title_locked?: boolean;
  status_locked?: boolean;
}

const text = (value: unknown): string => String(value ?? "");
const strList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map((v) => String(v)).filter((v) => v !== "") : [];

function normalizeLink(row: unknown): MissionLink | null {
  if (!row || typeof row !== "object") return null;
  const rec = row as Record<string, unknown>;
  const id = text(rec.id).trim();
  if (!id) return null;
  return { id, kind: text(rec.kind || "task"), ref: text(rec.ref) };
}

function normalizeMilestone(row: unknown): MissionMilestone | null {
  if (!row || typeof row !== "object") return null;
  const rec = row as Record<string, unknown>;
  const id = text(rec.id).trim();
  if (!id) return null;
  return {
    id,
    ts: text(rec.ts),
    kind: text(rec.kind || "note"),
    text: text(rec.text),
    evidence_ref: rec.evidence_ref != null ? text(rec.evidence_ref) : null,
  };
}

export function normalizeMission(row: Record<string, unknown>): Mission {
  const metaRaw = (row.meta && typeof row.meta === "object" ? row.meta : {}) as Record<string, unknown>;
  const sumRaw = (row.summary && typeof row.summary === "object" ? row.summary : {}) as Record<string, unknown>;
  const meta: MissionMeta = {
    ...metaRaw,
    title: text(metaRaw.title),
    goal: text(metaRaw.goal),
    status: text(metaRaw.status || "active"),
    title_locked: metaRaw.title_locked === true,
    status_locked: metaRaw.status_locked === true,
    auto_managed: metaRaw.auto_managed === true,
    created_at: text(metaRaw.created_at),
    updated_at: text(metaRaw.updated_at),
  };
  const summary: MissionSummary = {
    decisions: strList(sumRaw.decisions),
    outcomes: strList(sumRaw.outcomes),
    open_questions: strList(sumRaw.open_questions),
    next_action: text(sumRaw.next_action),
  };
  return {
    mission_id: text(row.mission_id),
    entity: text(row.entity),
    workspace: text(row.workspace),
    meta,
    summary,
    participants: strList(row.participants),
    milestones: (Array.isArray(row.milestones) ? row.milestones : [])
      .map(normalizeMilestone)
      .filter((m): m is MissionMilestone => m !== null),
    links: (Array.isArray(row.links) ? row.links : [])
      .map(normalizeLink)
      .filter((l): l is MissionLink => l !== null),
    primary_session: typeof row.primary_session === "string" && row.primary_session.trim() ? row.primary_session.trim() : undefined,
  };
}

export function missionSessionIds(mission: Pick<Mission, "primary_session" | "links">): string[] {
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const id = (value || "").trim();
    if (id && !out.includes(id)) out.push(id);
  };
  push(mission.primary_session);
  for (const link of mission.links || []) {
    if (["thread", "session"].includes((link.kind || "").toLowerCase())) push(link.ref);
  }
  return out;
}

export async function listMissions(inst: KlankerInstance, opts: { status?: string; workspace?: string } = {}): Promise<Mission[]> {
  const params: string[] = ["include_archived=1"];
  if (opts.status) params.push(`status=${encodeURIComponent(opts.status)}`);
  if (opts.workspace) params.push(`workspace=${encodeURIComponent(opts.workspace)}`);
  const qs = params.length ? `?${params.join("&")}` : "";
  const r = await apiRequest<{ ok?: boolean; missions?: Record<string, unknown>[] }>(inst, `/v1/missions${qs}`);
  return (Array.isArray(r.missions) ? r.missions : [])
    .map(normalizeMission)
    .filter((m) => m.mission_id);
}

export async function getMission(inst: KlankerInstance, missionId: string): Promise<Mission> {
  const r = await apiRequest<{ ok?: boolean; mission?: Record<string, unknown> }>(
    inst,
    `/v1/missions/${encodeURIComponent(missionId)}`
  );
  if (!r.mission) throw new Error(`mission not found: ${missionId}`);
  return normalizeMission(r.mission);
}

/** PATCH is not expressible through apiJson (POST-only); ride apiRequest
 *  with an explicit method + json body, same auth path as every mutation. */
export async function patchMission(inst: KlankerInstance, missionId: string, patch: MissionPatch): Promise<Mission> {
  const r = await apiRequest<{ ok?: boolean; mission?: Record<string, unknown>; updated?: boolean }>(
    inst,
    `/v1/missions/${encodeURIComponent(missionId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }
  );
  if (!r.mission) throw new Error(`mission patch failed: ${missionId}`);
  return normalizeMission(r.mission);
}

export async function mergeMission(inst: KlankerInstance, missionId: string, targetId: string): Promise<unknown> {
  const r = await apiJson<{ ok?: boolean; result?: unknown }>(
    inst,
    `/v1/missions/${encodeURIComponent(missionId)}/merge`,
    { target_id: targetId }
  );
  return r.result;
}

export async function splitMission(
  inst: KlankerInstance,
  missionId: string,
  linkIds: string[],
  title: string
): Promise<{ mission_id?: string } | unknown> {
  const r = await apiJson<{ ok?: boolean; result?: unknown }>(
    inst,
    `/v1/missions/${encodeURIComponent(missionId)}/split`,
    { link_ids: linkIds, title }
  );
  return r.result;
}

export async function moveMissionLink(
  inst: KlankerInstance,
  missionId: string,
  linkId: string,
  targetId: string
): Promise<unknown> {
  const r = await apiJson<{ ok?: boolean; result?: unknown }>(
    inst,
    `/v1/missions/${encodeURIComponent(missionId)}/move-link`,
    { link_id: linkId, target_id: targetId }
  );
  return r.result;
}

export async function dismissMission(inst: KlankerInstance, missionId: string): Promise<unknown> {
  const r = await apiJson<{ ok?: boolean; result?: unknown }>(
    inst,
    `/v1/missions/${encodeURIComponent(missionId)}/dismiss`,
    {}
  );
  return r.result;
}
