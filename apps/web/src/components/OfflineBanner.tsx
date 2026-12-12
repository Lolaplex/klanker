import { RefreshCw, WifiOff } from "lucide-react";
import type { ConnectionState, OfflineMetadataV1 } from "../lib/connectionState";

const COPY: Record<Exclude<ConnectionState, "online">, string> = {
  device_offline: "You're offline — showing cached navigation; live chat resumes when back online.",
  relay_starting: "Klanker host is starting up…",
  relay_unreachable: "Can't reach Klanker host",
};

function cacheLines(meta: OfflineMetadataV1 | null): string[] {
  if (!meta) return [];
  return meta.workspaces.slice(0, 3).map((ws) => {
    const names = (meta.klankers[ws.id] || [])
      .slice(0, 3)
      .map((row) => row.name || row.id)
      .join(", ");
    return `${ws.label || ws.id}${names ? ` · ${names}` : ""}`;
  });
}

/** Explicit degraded-shell banner. `online` renders nothing — healthy states
 *  must not add visual noise. Cached rows are navigation metadata only, never
 *  message content, and are badged as cache wherever they appear. */
export function OfflineBanner({
  state,
  onRetry,
  retrying = false,
  retryLabel = "Retry now",
  cachedMeta = null,
}: {
  state: ConnectionState;
  onRetry?: () => void;
  retrying?: boolean;
  retryLabel?: string;
  cachedMeta?: OfflineMetadataV1 | null;
}) {
  if (state === "online") return null;
  const lines = state === "device_offline" || state === "relay_unreachable" ? cacheLines(cachedMeta) : [];
  return (
    <div
      role={state === "relay_starting" ? "status" : "alert"}
      data-testid="offline-banner"
      data-state={state}
      className="mb-2 flex min-h-[44px] items-center gap-3 rounded-lg border border-amber-500/45 bg-surface px-3 py-2 font-mono text-[11px] text-ink-secondary"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-amber-500/45 text-amber-500">
        <WifiOff className="h-3.5 w-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ink-primary">{COPY[state]}</span>
        {lines.length > 0 && (
          <span className="mt-1 block" data-testid="offline-cached-meta">
            <span className="mr-2 inline-flex rounded-full border border-amber-500/60 px-1.5 py-px text-[9px] uppercase tracking-wider text-amber-500">
              OFFLINE · CACHED
            </span>
            <span className="text-ink-dim">{lines.join("  ·  ")}</span>
          </span>
        )}
      </span>
      {state === "relay_unreachable" && onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          data-testid="offline-retry"
          className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-2 rounded-md border border-accent bg-accent px-3 text-[11px] font-medium text-accent-ink transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${retrying ? "animate-spin" : ""}`} />
          {retrying ? "Restarting…" : retryLabel}
        </button>
      )}
    </div>
  );
}
