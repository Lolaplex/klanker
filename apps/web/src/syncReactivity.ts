/**
 * Sync-reactivity SSE effects (klanker#184 W15-02).
 *
 * `store.changed` / `session.changed` / `workspace.changed` arrive on the
 * relay event bus when sync ingests remote datoms or a ws share lands —
 * the sidebar tree and the SWR cache must react without a manual reload.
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
  /** SWR domains marked stale (sessions/personas/workspaces). */
  domains: string[];
  /** tree.refreshWorkspaces() — workspace list itself changed. */
  refreshWorkspaces: boolean;
  /** tree.refreshSessions(workspace, persona) — session rows re-pull. */
  refreshSessions: boolean;
  workspace?: string;
  persona?: string;
}

/** Map a relay SSE event to its sidebar/cache reaction, or null when the
 *  kind carries no sync-reactivity meaning. */
export function syncReactivityEffect(ev: RelayEvent): SyncReactivityEffect | null {
  if (!ev || typeof ev.kind !== "string") return null;
  const workspace = (ev.workspace || "").trim() || undefined;
  if (ev.kind === "workspace.changed") {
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
  if (ev.kind === "session.changed") {
    return {
      domains: ["sessions"],
      refreshWorkspaces: false,
      refreshSessions: true,
      workspace,
      persona: typeof ev.payload?.persona === "string" ? ev.payload.persona : undefined,
    };
  }
  if (ev.kind === "store.changed") {
    // Synced msg:*/session:*/persona:* datoms landed in the local store.
    // Session rows re-pull; the personas domain goes stale so the next
    // lane expansion revalidates instead of serving cached rows.
    return {
      domains: ["sessions", "personas"],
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
