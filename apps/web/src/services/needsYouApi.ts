import type { KlankerInstance } from "../types/klanker";
import { apiJson, apiRequest } from "./api";

export interface NeedsYouItem {
  id: string;
  type: string;
  title: string;
  recommended_action?: string;
  evidence_ref?: string;
  blocking_mission_id?: string;
  created_at?: string;
  status: string;
  resolution?: { action?: string; note?: string; actor?: string; at?: string };
  workspace?: string;
}

export type NeedsYouAction = "approve" | "reject" | "snooze" | "reply";

export async function listNeedsYou(inst: KlankerInstance, status = ""): Promise<NeedsYouItem[]> {
  const q = status ? `?status=${encodeURIComponent(status)}` : "";
  const r = await apiRequest<{ ok?: boolean; items?: NeedsYouItem[] }>(inst, `/v1/needs-you${q}`);
  return Array.isArray(r.items) ? r.items : [];
}

export async function actOnNeedsYou(
  inst: KlankerInstance,
  itemId: string,
  action: NeedsYouAction,
  body: Record<string, unknown> = {}
): Promise<{ item?: NeedsYouItem; unblocked?: { mission_id: string; unpaused: boolean } }> {
  return apiJson(inst, `/v1/needs-you/${encodeURIComponent(itemId)}/${action}`, body);
}
