/**
 * Sync-reactivity SSE effects (klanker#184 W15-02).
 *
 * `store.changed` / `session.changed` / `workspace.changed` arrive on the
 * relay event bus when sync ingests remote datoms or a ws share lands —
 * the sidebar tree and the SWR cache must react without a manual reload.
 * Domain events (devices/hub/providers/specialists/missions/jobs) stale
 * their cached read lanes in the same way: rows stay visible while exactly
 * one background revalidation refreshes them.
 * No DOM, no fetch: the mapping is pure and the executor only touches the
 * cache kernel + injected tree surface, so everything runs under node --test.
 */
import type { RelayEvent } from "./types/klanker.ts";
import { invalidateSWRDomain } from "./services/swrCache.ts";

/** The sidebar tree surface the executor needs — structurally satisfied by
 *  useSidebarTree's return value, trivially faked under node --test. */
export interface SyncReactivityTree {
  refreshWorkspaces: () => void;
  refreshSessions: (ws?: string, persona?: string) => void;
}

/** Human-facing collision notice for a refused workspace adoption.
 *  Pure mapping: App decides how/to where it is toasted; no browser alert. */
export function workspaceCollisionNotice(ev: RelayEvent): string | null {
  if (!ev || ev.kind !== "workspace.changed") return null;
  const payload = ev.payload || {};
  if (payload.action !== "collision") return null;
  const ws = typeof payload.ws === "string" && payload.ws.trim()
    ? payload.ws.trim()
    : (ev.workspace || "").trim();
  const label = typeof payload.label === "string" ? payload.label.trim() : "";
  const hub = typeof payload.hub === "string" ? payload.hub.trim() : "";
  const shared = label && label !== ws ? `"${label}" (${ws})` : `"${ws || "unknown"}"`;
  const origin = hub ? ` from hub "${hub}"` : "";
  return `Workspace share collision: ${shared}${origin} matches independent local data. Nothing merged — open Workspace → Sharing and enable sync to adopt it explicitly.`;
}

export interface SyncReactivityEffect {
  /** SWR domains marked stale. */
  domains: string[];
  /** tree.refreshWorkspaces() — workspace list itself changed. */
  refreshWorkspaces: boolean;
  /** tree.refreshSessions(workspace, persona) — session rows re-pull. */
  refreshSessions: boolean;
  workspace?: string;
  persona?: string;
}

function unique(rows: string[]): string[] {
  return Array.from(new Set(rows));
}

function payloadText(payload: Record<string, unknown> | undefined): string {
  if (!payload) return "";
  let out = "";
  let seen = 0;
  const walk = (value: unknown, depth: number): void => {
    if (seen > 240 || out.length > 32_000 || depth > 6 || value == null) return;
    if (typeof value === "string") {
      seen += 1;
      out += ` ${value.toLowerCase()}`;
      return;
    }
    if (Array.isArray(value)) {
      for (const row of value.slice(0, 80)) walk(row, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const [key, row] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
        walk(key, depth + 1);
        walk(row, depth + 1);
      }
    }
  };
  walk(payload, 0);
  return out;
}

/** store.changed only carries aggregate stats on older relays. When a newer
 *  relay includes entity/attr/envelope hints, use them to stale the real
 *  domains; otherwise keep the original conservative session/persona lane. */
function storeChangedDomains(payload: Record<string, unknown> | undefined): string[] {
  const domains = ["sessions", "personas"];
  const text = payloadText(payload);
  if (!text) return domains;
  if (/(?:mission|milestone)/.test(text)) domains.push("missions", "mission-jobs");
  if (/(?:specialist)/.test(text)) domains.push("specialists");
  if (/(?:persona)/.test(text)) domains.push("specialists");
  if (/(?:mem:|user:|profile|member:)/.test(text)) domains.push("profile");
  if (/(?:device|hub:|hub\.)/.test(text)) domains.push("devices");
  if (/(?:provider|acp-agent)/.test(text)) domains.push("providers");
  if (/(?:job|bg_job)/.test(text)) domains.push("missions", "mission-jobs");
  return unique(domains);
}

/** Map a relay SSE event to its sidebar/cache reaction, or null when the
 *  kind carries no sync-reactivity meaning. */
export function syncReactivityEffect(ev: RelayEvent): SyncReactivityEffect | null {
  if (!ev || typeof ev.kind !== "string") return null;
  const workspace = (ev.workspace || "").trim() || undefined;
  const kind = ev.kind;
  if (kind === "workspace.changed") {
    // Share announce/revoke, a policy patch, or a synced archive/restore:
    // the workspace list itself plus every scoped lane underneath it may
    // have changed. Archive rows are a workspace-lifecycle projection too.
    return {
      domains: ["workspaces", "personas", "sessions", "archive"],
      refreshWorkspaces: true,
      refreshSessions: false,
      workspace,
    };
  }
  if (kind === "session.changed") {
    return {
      domains: ["sessions"],
      refreshWorkspaces: false,
      refreshSessions: true,
      workspace,
      persona: typeof ev.payload?.persona === "string" ? ev.payload.persona : undefined,
    };
  }
  if (kind === "sync.state") {
    // Fleet sync phase transitioned (bootstrap/progress/offline/recovered).
    // Revalidate the shared sync-status lane and repaint workspace badges.
    return {
      domains: ["sync"],
      refreshWorkspaces: true,
      refreshSessions: false,
      workspace,
    };
  }
  if (kind === "store.changed") {
    // Synced msg:*/session:*/persona:* datoms landed in the local store.
    // Session rows re-pull; domain hints widen the cache invalidation to
    // the projection that actually changed without clearing visible rows.
    return {
      domains: storeChangedDomains(ev.payload),
      refreshWorkspaces: false,
      refreshSessions: true,
      workspace,
    };
  }
  if (kind.startsWith("device.") || kind.startsWith("hub.")) {
    return {
      domains: ["devices"],
      refreshWorkspaces: false,
      refreshSessions: false,
      workspace,
    };
  }
  if (kind.startsWith("provider.")) {
    return {
      domains: ["providers"],
      refreshWorkspaces: false,
      refreshSessions: false,
      workspace,
    };
  }
  if (kind.startsWith("specialist.")) {
    return {
      domains: ["specialists"],
      refreshWorkspaces: false,
      refreshSessions: false,
      workspace,
    };
  }
  if (kind.startsWith("mission.")) {
    return {
      domains: ["missions", "mission-jobs"],
      refreshWorkspaces: false,
      refreshSessions: false,
      workspace,
    };
  }
  if (kind.startsWith("job.")) {
    return {
      domains: ["missions", "mission-jobs"],
      refreshWorkspaces: false,
      refreshSessions: true,
      workspace,
    };
  }
  return null;
}

/** Execute the mapped effect against the real SWR cache + sidebar tree.
 *  Returns true when the event carried a sync-reactivity meaning. */
export function applySyncReactivity(ev: RelayEvent, tree: SyncReactivityTree): boolean {
  const eff = syncReactivityEffect(ev);
  if (!eff) return false;
  for (const d of eff.domains) invalidateSWRDomain(d);
  if (eff.refreshWorkspaces) tree.refreshWorkspaces();
  if (eff.refreshSessions) tree.refreshSessions(eff.workspace, eff.persona);
  return true;
}
