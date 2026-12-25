import type { KlankerInstance, SyncStatus } from "../types/klanker";
import { api, MANAGEMENT_REQUEST_TIMEOUT_MS } from "../services/api";
import { syncStatusKey, useSWR, type UseSWRResult } from "./useSWR";

/** Shared calm-sync status lane. `sync.state` SSE invalidates the `sync`
 *  domain; consumers then revalidate in the background without dropping the
 *  last known phase. */
export function useSyncStatus(instance: KlankerInstance | null | undefined): UseSWRResult<SyncStatus> {
  const id = instance?.id || "none";
  return useSWR<SyncStatus>(
    syncStatusKey(id),
    () => api.fetchSyncStatus(instance as KlankerInstance, { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS }),
    { ttlMs: 10_000, persist: "session", enabled: Boolean(instance) },
  );
}
