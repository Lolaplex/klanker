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
    // Share announce/revoke or a policy patch: the workspace list itself
    // plus every scoped lane underneath it may have changed.
    return {
      domains: ["workspaces", "personas", "sessions"],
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
