/**
 * Sidebar tree helpers (klanker#150, sessions-first layout klanker#174).
 *
 * The serving relay fronts every local/synced/shared workspace, so the tree
 * root is workspaces — never instances/devices. A shared ws synced onto this
 * host renders exactly one top-level row no matter how many devices serve it.
 *
 * The implicit workspace (id `default`, on disk under
 * `~/.agents/workspaces/default`) is not a project. The relay still requires
 * that id and falls back to it. The sidebar shows its threads at the top and
 * hides the workspace row. Named workspaces are a lower section.
 *
 * Pure functions only: no DOM, no fetch — runs under node --test.
 */
import type { WorkspaceHosts, WorkspaceRow } from "./types/klanker.ts";
import { friendlyHostName, hostRowMatches } from "./hostPicker.ts";
import { normalizeSyncPolicy } from "./wsShare.ts";

/** One row per workspace id; later rows union over earlier ones (a synced
 *  copy carrying policy fields and a local stub merge into the richer row). */
export function dedupeWorkspaces(rows: WorkspaceRow[]): WorkspaceRow[] {
  const byId = new Map<string, WorkspaceRow>();
  for (const row of rows) {
    const prev = byId.get(row.id);
    byId.set(row.id, prev ? { ...prev, ...row } : row);
  }
  return [...byId.values()];
}

export type WsBadgeKind = "local" | "synced" | "hub" | "offline";

export interface WsBadge {
  kind: WsBadgeKind;
  /** Member count — only meaningful for `synced` (rendered next to the
   *  icon); 0 everywhere else. */
  count: number;
  /** Descriptive tooltip — the only place words live. The badge itself is
   *  a compact icon so a wide `SYNCED N HOSTS` pill can never crush the
   *  workspace title again (klanker#158 U03). */
  tooltip: string;
}

/** Sidebar sync badge per workspace (klanker#150, compact icons klanker#158):
 *  - `local`  — sync_policy local/absent, the ws never leaves this host (lock)
 *  - `synced` — synced policy + numeric member count from the live member
 *    set (hosts payload) or the row's sync_hosts allowlist
 *  - `offline`— synced but the hub has no connected devices
 *  Legacy `shared` normalizes to `synced`; missing/unknown policy reads
 *  local — fail-closed like the server. */
export function wsSyncBadge(
  ws: Pick<WorkspaceRow, "sync_policy" | "sync_hosts">,
  hosts: WorkspaceHosts | null | undefined
): WsBadge {
  const policy = normalizeSyncPolicy(hosts?.sync_policy || ws.sync_policy);
  if (policy !== "synced") {
    return { kind: "local", count: 0, tooltip: "local — never leaves this host" };
  }
  if (hosts?.hub_offline) {
    return { kind: "offline", count: 0, tooltip: "offline — no connected devices on the hub" };
  }
  if (hosts?.sync_rejected) {
    return {
      kind: "offline",
      count: 0,
      tooltip: hosts.sync_error || "sync rejected by hub — workspace ID may collide",
    };
  }
  const n = hosts?.hosts?.length ?? ws.sync_hosts?.length ?? 0;
  return {
    kind: "synced",
    count: n,
    tooltip: `synced · ${n} host${n === 1 ? "" : "s"}`,
  };
}

/** Bound-host pill for a session row (klanker#150). A session is bound when
 *  the synced store projection says `host` (session:host binding, W11/W12) or
 *  a member holds an active (ws, session) lease. The label resolves through
 *  the hosts payload (device label > raw id); a labelless id degrades to a
 *  short friendly form — never the raw 37-char hex (klanker#158 U03). */
export function sessionHostPill(
  sessionHost: string | undefined,
  sessionId: string,
  hosts: WorkspaceHosts | null | undefined,
  wsSyncPolicy?: string
): string | null {
  if (normalizeSyncPolicy(hosts?.sync_policy || wsSyncPolicy) !== "synced") return null;
  const bound = (sessionHost || "").trim() || leaseHolder(sessionId, hosts);
  if (!bound) return null;
  const row = hosts?.hosts?.find((h) => hostRowMatches(h, bound) || h.label === bound);
  return friendlyHostName(bound, row?.label);
}

function leaseHolder(sessionId: string, hosts: WorkspaceHosts | null | undefined): string {
  for (const h of hosts?.hosts || []) {
    if (h.leases?.some((l) => l.session === sessionId)) return h.device_id;
  }
  return "";
}

/** On-disk and relay id of the implicit workspace. The UI hides this word.
 *  Callers that talk to the relay keep sending it. */
export const IMPLICIT_WORKSPACE_ID = "default";

export function isImplicitWorkspace(id: string | null | undefined): boolean {
  return (id || "").trim().toLowerCase() === IMPLICIT_WORKSPACE_ID;
}

export function implicitWorkspace<T extends { id: string }>(rows: readonly T[]): T | undefined {
  return rows.find((row) => isImplicitWorkspace(row.id));
}

/** Named workspaces are projects. The implicit workspace is not one of them. */
export function namedWorkspaces<T extends { id: string }>(rows: readonly T[]): T[] {
  return rows.filter((row) => !isImplicitWorkspace(row.id));
}

/** Personas and sessions for these workspaces load before the user opens them.
 *  Only the implicit workspace. Named workspaces stay lazy. */
export function eagerWorkspaceIds(rows: readonly { id: string }[]): string[] {
  const row = implicitWorkspace(rows);
  return row ? [row.id] : [];
}

/** First empty selection lands on the implicit workspace when it exists. */
export function preferredWorkspaceId(rows: readonly { id: string }[]): string {
  return implicitWorkspace(rows)?.id || rows[0]?.id || "";
}

/** New thread target. A named workspace the user is inside wins.
 *  Every other case uses the implicit id so the relay still receives one. */
export function threadWorkspaceId(selectedId: string | null | undefined): string {
  const selected = (selectedId || "").trim();
  if (selected && !isImplicitWorkspace(selected)) return selected;
  return IMPLICIT_WORKSPACE_ID;
}

/** Label safe to show. The literal implicit name is never a visible label.
 *  A custom label on that same workspace (not the word "default") may show. */
export function visibleWorkspaceLabel(id: string | null | undefined, label?: string | null): string {
  const text = (label || "").trim();
  if (isImplicitWorkspace(id)) {
    if (!text || isImplicitWorkspace(text)) return "";
    return text;
  }
  if (text && !isImplicitWorkspace(text)) return text;
  const raw = (id || "").trim();
  return isImplicitWorkspace(raw) ? "" : raw;
}
