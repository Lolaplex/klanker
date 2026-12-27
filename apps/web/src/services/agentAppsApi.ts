import type { KlankerInstance } from "../types/klanker";
import { apiJson, apiRequest } from "./api";

/** Another agent app on the host, such as Cursor or Claude Code. */
export interface AgentApp {
  id: string;
  name: string;
  connected: boolean;
  tools: string[];
  error: string;
}

export async function listAgentApps(inst: KlankerInstance): Promise<AgentApp[]> {
  const r = await apiRequest<{ apps?: AgentApp[] }>(inst, "/v1/klanker/apps");
  return r.apps ?? [];
}

/** Give one app, or "all" of them, our tools, or take them back. */
export async function setAgentAppConnected(inst: KlankerInstance, app: string, connected: boolean): Promise<AgentApp[]> {
  const r = await apiJson<{ apps?: AgentApp[] }>(inst, "/v1/klanker/apps", { app, connected });
  return r.apps ?? [];
}
