import type { KlankerInstance } from "../types/klanker";
import { apiJson, apiRequest } from "./api";
import type { NeedsYouItem } from "./needsYouApi";

export interface OverviewCardBase {
  key: string;
  kind: string;
  title: string;
  at: string;
  session?: string;
  /** Agent the chat belongs to. */
  persona?: string;
}

export interface OverviewWaitingCard extends OverviewCardBase {
  kind: "waiting";
  item: NeedsYouItem;
}

export interface OverviewWorkStep {
  text: string;
  state: "done" | "now" | "open";
}

export interface OverviewWorkCard extends OverviewCardBase {
  kind: "work";
  steps: OverviewWorkStep[];
  done: number;
  total: number;
  tool?: string;
  helpers?: number;
}

export interface OverviewResultCard extends OverviewCardBase {
  kind: "result";
  text: string;
  files: string[];
  file_count: number;
  added: number;
  removed: number;
}

export interface OverviewImagesCard extends OverviewCardBase {
  kind: "images";
  images: string[];
  file_count: number;
}

export interface OverviewAnswerCard extends OverviewCardBase {
  kind: "answer";
  text: string;
}

export interface OverviewGoalCard extends OverviewCardBase {
  kind: "goal";
  text: string;
  done: number;
  total: number;
}

export interface OverviewDateCard extends OverviewCardBase {
  kind: "date";
  when: string;
}

/** The model picked in the chat bar, for chats that start without a message there. */
export interface StartPick {
  provider?: string;
  model?: string;
}

export interface OverviewLaterItem {
  id: string;
  title: string;
  who?: string;
  workspace?: string;
}

export interface OverviewLaterCard extends OverviewCardBase {
  kind: "later";
  items: OverviewLaterItem[];
  count: number;
}

export interface OverviewTeamMessage {
  name: string;
  text: string;
}

export interface OverviewTeamCard extends OverviewCardBase {
  kind: "team";
  members?: string[];
  messages: OverviewTeamMessage[];
  count: number;
  limit: number;
}

export type OverviewCard =
  | OverviewWaitingCard
  | OverviewWorkCard
  | OverviewResultCard
  | OverviewImagesCard
  | OverviewAnswerCard
  | OverviewGoalCard
  | OverviewDateCard
  | OverviewLaterCard
  | OverviewTeamCard;

export interface OverviewWorkspace {
  id: string;
  name: string;
  cards: OverviewCard[];
}

export interface OverviewResponse {
  ok: boolean;
  workspaces: OverviewWorkspace[];
}

export interface LaterListResponse {
  ok?: boolean;
  items?: OverviewLaterItem[];
}

export interface LaterStartResponse {
  ok: boolean;
  workspace: string;
  session: string;
}

export async function fetchOverview(inst: KlankerInstance): Promise<OverviewResponse> {
  const r = await apiRequest<Partial<OverviewResponse>>(inst, "/v1/overview");
  return {
    ok: r.ok !== false,
    workspaces: Array.isArray(r.workspaces) ? r.workspaces : [],
  };
}

export async function setWorkspaceGoal(inst: KlankerInstance, workspace: string, text: string): Promise<void> {
  await apiRequest(inst, `/v1/workspaces/${encodeURIComponent(workspace)}/goal`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

export async function moveChat(inst: KlankerInstance, workspace: string, session: string, to: string): Promise<void> {
  await apiJson(inst, "/v1/chats/move", { workspace, session, to });
}

export async function listLater(inst: KlankerInstance): Promise<OverviewLaterItem[]> {
  const r = await apiRequest<LaterListResponse>(inst, "/v1/later");
  return Array.isArray(r.items) ? r.items : [];
}

export async function addLater(inst: KlankerInstance, title: string): Promise<OverviewLaterItem | null> {
  const r = await apiJson<{ ok?: boolean; item?: OverviewLaterItem }>(inst, "/v1/later", { title });
  return r.item || null;
}

export async function removeLater(inst: KlankerInstance, id: string): Promise<void> {
  await apiRequest(inst, `/v1/later/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function startLater(inst: KlankerInstance, id: string, pick: StartPick = {}): Promise<LaterStartResponse> {
  return apiJson<LaterStartResponse>(inst, `/v1/later/${encodeURIComponent(id)}/start`, pick);
}
