import { swrKey } from "./swrCache";

export type SidebarSession = {
  id: string;
  goal?: string;
  title?: string;
  host?: string;
  branch?: string;
  repo?: string;
  wip_unpushed?: boolean;
  last_active?: string;
  last_message?: string;
  last_role?: "user" | "assistant";
  created_at?: string;
  kind?: string;
  ephemeral?: boolean;
  mission?: boolean;
  parent_session?: string;
  /** Origin channel (telegram/discord/web/local) — projected sessions
   *  carry it via session:channel; local records from the session file. */
  channel?: string;
  /** Relay-stamped unified-history origin channel (agents-relay:
   *  "web" | "telegram" | "discord" | "acp" | "cron" | "cli" | any string).
   *  Wins over `channel` when both are present. */
  origin_channel?: string;
  /** Team persona id for a team chat. */
  team?: string;
};

/** Canonical per-persona session-list cache key. The persona is part of the
 *  domain because one workspace can host several independent persona lanes. */
export function sessionListKey(instanceId: string, workspace: string, persona: string): string {
  return swrKey(instanceId, workspace, `sessions:${persona}`);
}

export function sessionEventsKey(instanceId: string, workspace: string, persona: string, session: string): string {
  return swrKey(instanceId, workspace, `sessions:events:${persona}:${session}`);
}

export function providerRowsKey(instanceId: string, remoteDevice = ""): string {
  return swrKey(instanceId, "_root", remoteDevice ? `providers:remote:${remoteDevice}` : "providers");
}

export function providerCatalogKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "providers:catalog");
}
