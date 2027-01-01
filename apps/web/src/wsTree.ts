/**
 * Workspace-first sidebar tree helpers (klanker#150).
 *
 * The serving relay fronts every local/synced/shared workspace, so the tree
 * root is workspaces — never instances/devices. A shared ws synced onto this
 * host renders exactly one top-level row no matter how many devices serve it.
 * Pure functions only: no DOM, no fetch — runs under node --test.
 */
import type { SyncStatus, WorkspaceHosts, WorkspaceRow } from "./types/klanker.ts";
import { friendlyHostName, hostRowMatches } from "./hostPicker.ts";
import { normalizeSyncPolicy } from "./wsShare.ts";
import { t as tr } from "./i18n.ts";
export type { WsSyncDiagnostic } from "./syncDiagnostic.ts";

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

export type WsBadgeKind = "none" | "shared" | "local" | "syncing" | "stale" | "stalled" | "offline";

export interface WsBadge {
  kind: WsBadgeKind;
  /** External member count — only meaningful for `shared`; 0 everywhere else. */
  count: number;
  /** Descriptive tooltip — the only place words live. */
  tooltip: string;
}

function workspaceSyncState(
  ws: Pick<WorkspaceRow, "id" | "sync_state">,
  hosts: WorkspaceHosts | null | undefined,
  syncStatus?: SyncStatus | null,
): string {
  return String(
    syncStatus?.workspaces?.[ws.id]?.state
      || hosts?.sync_state
      || ws.sync_state
      || ""
  ).toLowerCase();
}

/** Calm sidebar sync badge. Personal multi-device replication is the
 *  invisible default: only external sharing, explicit local opt-out, active
 *  bootstrap/sync, or an honest degraded state earns a badge. */
export function wsSyncBadge(
  ws: Pick<WorkspaceRow, "id" | "sync_policy" | "sync_hosts" | "sync_state" | "shared_externally" | "shared_member_count">,
  hosts: WorkspaceHosts | null | undefined,
  syncStatus?: SyncStatus | null
): WsBadge {
  const state = workspaceSyncState(ws, hosts, syncStatus);
  if (state === "bootstrapping" || state === "syncing") {
    return { kind: "syncing", count: 0, tooltip: tr("Syncing workspace…") };
  }
  if (syncStatus?.phase === "local") {
    const memberCount = Math.max(0, Number(ws.shared_member_count ?? hosts?.shared_member_count ?? 0) || 0);
    if (ws.shared_externally === true || hosts?.shared_externally === true || memberCount > 1) {
      return { kind: "shared", count: memberCount, tooltip: tr("Shared workspace") };
    }
    return { kind: "none", count: 0, tooltip: "" };
  }
  const wsRow = syncStatus?.workspaces?.[ws.id];
  const reasonCode = String(wsRow?.reason_code || "").trim();
  const lastOkAt = Number(wsRow?.last_ok_at ?? wsRow?.last_synced_at ?? 0) || 0;
  const debouncedOffline = state === "offline"
    && !hosts?.sync_rejected
    && !hosts?.hub_offline
    && wsRow?.retryable === true
    && lastOkAt > 0
    && (Date.now() / 1000 - lastOkAt) < 300;
  const calmPeersOffline = reasonCode === "peers_offline" && !hosts?.sync_rejected && state !== "error";
  if (
    !calmPeersOffline
    && (reasonCode === "transient_network"
      || reasonCode === "peer_dropped"
      || state === "stale"
      || debouncedOffline)
  ) {
    return {
      kind: "stale",
      count: 0,
      tooltip: tr("Sync paused — retrying"),
    };
  }

  const hasOnlineRemotePeer = (hosts?.hosts || []).some((h) => !h.self && h.online);
  const suppressDegraded = calmPeersOffline || (state === "stalled" && syncStatus?.phase !== "error" && !hasOnlineRemotePeer);
  if (state === "stalled" && !suppressDegraded) {
    return { kind: "stalled", count: 0, tooltip: syncStatus?.workspaces?.[ws.id]?.error || tr("Sync stalled — waiting for acknowledgement") };
  }
  if (!suppressDegraded && (hosts?.hub_offline || hosts?.sync_rejected || state === "offline" || state === "error")) {
    return {
      kind: "offline",
      count: 0,
      tooltip: hosts?.sync_rejected
        ? hosts.sync_error || tr("sync rejected by hub — workspace ID may collide")
        : hosts?.hub_offline
          ? tr("offline — no connected devices on the hub")
          : syncStatus?.workspaces?.[ws.id]?.error || tr(state === "error" ? "workspace sync error" : "workspace sync is offline"),
    };
  }

  const policy = normalizeSyncPolicy(hosts?.sync_policy || ws.sync_policy);
  const explicitLocal = (hosts?.sync_policy || ws.sync_policy || "").toLowerCase() === "local";
  if (policy === "local" && explicitLocal) {
    return { kind: "local", count: 0, tooltip: tr("Local only — stays on this device") };
  }

  if (ws.shared_externally === true || hosts?.shared_externally === true) {
    const count = Math.max(0, Number(ws.shared_member_count ?? hosts?.shared_member_count ?? 0) || 0);
    return { kind: "shared", count, tooltip: tr("Shared workspace") };
  }

  return { kind: "none", count: 0, tooltip: "" };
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
