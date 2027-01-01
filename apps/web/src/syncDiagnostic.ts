import type { SyncAffectedDevice, SyncStatus, WorkspaceHosts, WorkspaceRow } from "./types/klanker.ts";
import { normalizeSyncPolicy } from "./wsShare.ts";
import { t as tr } from "./i18n.ts";

export interface WsSyncDiagnostic {
  severity: "ok" | "syncing" | "stale" | "error";
  reasonCode: string;
  summary: string;
  detail: string;
  lastOkAt: number;
  affectedDevices: SyncAffectedDevice[];
  retryable: boolean;
}

/** Structured per-workspace sync diagnosis for the sidebar badge popover.
 *  Pure projection: hard red states stay reserved for operator-actionable
 *  failures, while peer sleep and short network drops stay muted/amber. */
export function wsSyncDiagnostic(
  ws: Pick<WorkspaceRow, "id" | "sync_policy" | "sync_hosts" | "sync_state">,
  hosts: WorkspaceHosts | null | undefined,
  syncStatus?: SyncStatus | null,
  nowSec = Date.now() / 1000,
): WsSyncDiagnostic {
  const wsRow = syncStatus?.workspaces?.[ws.id];
  const state = String(
    wsRow?.state
      || hosts?.sync_state
      || ws.sync_state
      || ""
  ).toLowerCase();
  const lastOkAt = Number(wsRow?.last_ok_at ?? wsRow?.last_synced_at ?? 0) || 0;
  const affectedDevices = Array.isArray(wsRow?.affected_devices) ? wsRow.affected_devices : [];
  const reasonCode = String(wsRow?.reason_code || (hosts?.sync_rejected ? "workspace_collision" : hosts?.hub_offline ? "hub_unreachable" : "")).trim();
  const rawError = String(hosts?.sync_error || wsRow?.error || "").trim();
  const retryable = typeof wsRow?.retryable === "boolean"
    ? wsRow.retryable
    : !(hosts?.sync_rejected || reasonCode === "workspace_collision" || reasonCode === "auth_failed");
  const base = { lastOkAt, affectedDevices, retryable };
  const policy = normalizeSyncPolicy(hosts?.sync_policy || ws.sync_policy);
  const explicitLocal = (hosts?.sync_policy || ws.sync_policy || "").toLowerCase() === "local";

  if (syncStatus?.phase === "local" || state === "local" || (policy === "local" && explicitLocal)) {
    return {
      ...base,
      severity: "ok",
      reasonCode: "local_only",
      summary: tr("Local only"),
      detail: tr("Stays on this device"),
      retryable: false,
    };
  }

  if (state === "bootstrapping" || state === "syncing") {
    return {
      ...base,
      severity: "syncing",
      reasonCode: reasonCode || "syncing",
      summary: tr("Syncing workspace…"),
      detail: rawError,
    };
  }

  if (hosts?.sync_rejected || reasonCode === "workspace_collision" || reasonCode === "auth_failed" || reasonCode === "sync_error" || state === "error") {
    const hardReason = reasonCode || (hosts?.sync_rejected ? "workspace_collision" : "sync_error");
    return {
      ...base,
      severity: "error",
      reasonCode: hardReason,
      summary: hardReason === "workspace_collision"
        ? tr("Sync rejected — another workspace uses the same ID")
        : hardReason === "auth_failed"
          ? tr("Sync authentication failed")
          : tr("Workspace sync failed"),
      detail: rawError,
    };
  }

  if (reasonCode === "peers_offline" && !hosts?.sync_rejected && state !== "error") {
    return {
      ...base,
      severity: "ok",
      reasonCode: "peers_offline",
      summary: lastOkAt > 0 ? tr("Synced") : tr("Waiting for other devices"),
      detail: tr("Other paired devices are offline and will catch up when online."),
      retryable: false,
    };
  }

  if (
    reasonCode === "transient_network"
    || reasonCode === "peer_dropped"
    || state === "stale"
    || (state === "offline" && retryable && lastOkAt > 0 && nowSec - lastOkAt < 300)
  ) {
    return {
      ...base,
      severity: "stale",
      reasonCode: reasonCode || "stale",
      summary: tr("Sync paused — retrying"),
      detail: rawError || tr("Temporary connection drop; waiting to reconnect."),
    };
  }

  if (state === "stalled") {
    return {
      ...base,
      severity: "stale",
      reasonCode: reasonCode || "ack_stalled",
      summary: tr("Sync stalled — waiting for acknowledgement"),
      detail: rawError,
    };
  }

  if (hosts?.hub_offline || state === "offline") {
    return {
      ...base,
      severity: "error",
      reasonCode: reasonCode || "hub_unreachable",
      summary: hosts?.hub_offline ? tr("Sync is offline — no other devices are connected") : tr("Workspace sync is offline"),
      detail: rawError,
    };
  }

  return {
    ...base,
    severity: "ok",
    reasonCode: reasonCode || "ok",
    summary: tr("Synced"),
    detail: "",
  };
}
