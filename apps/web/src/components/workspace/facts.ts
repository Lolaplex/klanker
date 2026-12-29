import type { WorkspaceHosts, WorkspaceRow } from "../../types/klanker";
import { normalizeSyncPolicy } from "../../wsShare";

/** The three things that decide what a workspace may touch and who sees it. */
export function workspaceFacts(ws: WorkspaceRow, hosts: WorkspaceHosts | null | undefined) {
  const people = Math.max(0, Number(ws.shared_member_count ?? hosts?.shared_member_count ?? 0) || 0);
  const shared = ws.shared_externally === true || hosts?.shared_externally === true || people > 1;
  const synced = normalizeSyncPolicy(ws.sync_policy) !== "local";
  return {
    locked: ws.effective_workdir_lock ?? !!ws.workdir_lock,
    shared,
    people,
    devices: synced ? Math.max(1, new Set([...(hosts?.hosts ?? []).map((h) => h.device_id), ...(hosts ? [] : ws.sync_hosts ?? [])]).size) : 1,
  };
}
