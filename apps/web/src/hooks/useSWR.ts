import {
  prefetchSWR as prefetchSWRKernel,
  swrKey,
  useSWR as useSWRKernel,
} from "../services/swrCache";
import type { SwrOptions, SwrSnapshot } from "../services/swrCache";

export type { SwrOptions, SwrSnapshot } from "../services/swrCache";
export {
  fetchSWR,
  invalidateSWR,
  invalidateSWRDomain,
  invalidateSWRPrefix,
  mutateSWR,
  peekSWR,
  removeSWR,
  subscribeSWR,
  swrKey,
  writeSWR,
} from "../services/swrCache";

export type UseSWRResult<T> = SwrSnapshot<T> & {
  isLoading: boolean;
  refresh: () => Promise<T>;
  revalidate: () => Promise<T>;
};

/** Warm the shared in-memory/persistent SWR cache without a mounted React
 *  consumer. Concurrent callers collapse into the kernel's single in-flight
 *  promise for `key`; failures stay confined to the cache error state. */
export function prefetchSWR<T>(key: string, fetcher: () => Promise<T>, opts: SwrOptions<T> = {}): void {
  prefetchSWRKernel(key, fetcher, opts);
}

/** React-facing SWR contract used by instant shell panes. `refresh` is the
 *  historical name; `revalidate` is the explicit operator-action alias. */
export function useSWR<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: SwrOptions<T> & {
    enabled?: boolean;
    revalidateOnFocus?: boolean;
    refreshIntervalMs?: number;
  } = {},
): UseSWRResult<T> {
  const swr = useSWRKernel(key, fetcher, opts);
  return { ...swr, revalidate: swr.refresh };
}

export function devicesOwnerFleetKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "devices:owner-fleet");
}

export function syncStatusKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "sync:status");
}

export function devicesWorkspacesKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "devices:workspaces");
}

export function devicesHubLinksKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "devices:hub-links");
}

export function devicesHubDevicesKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "devices:hub-devices");
}

export function devicesHubLeasesKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "devices:hub-leases");
}

export function devicesHostInfoKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "devices:host-info");
}

export function profileUserKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "profile:user");
}

export function profileMemberKey(instanceId: string, workspace: string, member = "self"): string {
  return swrKey(instanceId, workspace || "default", `profile:member:${member}`);
}

export function profileMemoryIndexKey(instanceId: string): string {
  return swrKey(instanceId, "_root", "profile:memory:index");
}

export function specialistRosterKey(instanceId: string, workspace: string): string {
  return swrKey(instanceId, workspace || "default", "specialists");
}
