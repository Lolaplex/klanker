import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Loader2, Lock, RefreshCw, Users, WifiOff } from "lucide-react";
import type { WsBadge, WsBadgeKind, WsSyncDiagnostic } from "../wsTree";
import { formatRelativeTime } from "../sidebarTime";
import { t as tr, useI18n } from "../i18n";
import { ActionButton, StatusPill } from "./ui/SurfacePrimitives";
import { AdaptivePopover, isCoarsePointer, isNarrowMobileViewport } from "./ui/AdaptivePopover";

export interface SyncDiagnosticPopoverProps {
  workspaceId: string;
  workspaceLabel?: string;
  diagnostic: WsSyncDiagnostic;
  onRetry?: (wsId: string) => Promise<void>;
  onOpenSection?: (wsId: string, section: "sharing" | "jobs") => void;
  onClose: () => void;
}

type RetryState = "idle" | "busy" | "done" | "error";

function retryLabel(state: RetryState): string {
  if (state === "busy") return tr("Retrying…");
  if (state === "done") return tr("Retry queued");
  if (state === "error") return tr("Retry failed");
  return tr("Retry");
}

export function SyncDiagnosticPopover({
  workspaceId,
  workspaceLabel,
  diagnostic,
  onRetry,
  onOpenSection,
  onClose,
}: SyncDiagnosticPopoverProps) {
  useI18n();
  const [retryState, setRetryState] = useState<RetryState>("idle");
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (resetTimer.current !== undefined) window.clearTimeout(resetTimer.current);
  }, []);

  useEffect(() => {
    setRetryState("idle");
  }, [workspaceId, diagnostic.reasonCode, diagnostic.severity]);

  const armReset = (ms: number) => {
    if (resetTimer.current !== undefined) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setRetryState("idle"), ms);
  };

  const runRetry = async () => {
    if (!onRetry || retryState === "busy") return;
    setRetryState("busy");
    try {
      await onRetry(workspaceId);
      setRetryState("done");
      armReset(1400);
    } catch {
      setRetryState("error");
      armReset(2200);
    }
  };

  const tone = diagnostic.severity === "error" ? "danger" : diagnostic.severity === "stale" ? "warn" : "neutral";
  const statusLabel = diagnostic.severity === "error"
    ? tr("Sync issue")
    : diagnostic.severity === "stale"
      ? tr("Waiting")
      : diagnostic.severity === "syncing"
        ? tr("Syncing")
        : tr("Synced");
  const lastSynced = diagnostic.lastOkAt > 0
    ? formatRelativeTime(new Date(diagnostic.lastOkAt * 1000).toISOString())
    : tr("Never");
  const devices = diagnostic.affectedDevices.slice(0, 4);

  return (
    <div
      className="rounded-md border border-subtle bg-elevated p-3 shadow-xl text-xs"
      data-testid="sync-diagnostic-popover"
      data-reason-code={diagnostic.reasonCode || undefined}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <StatusPill tone={tone}>{statusLabel}</StatusPill>
        <span className="min-w-0 flex-1 truncate font-medium text-ink-primary">{workspaceLabel || workspaceId}</span>
      </div>

      <div className="mt-2 space-y-1.5">
        <div className="font-medium leading-snug text-ink-primary" data-testid="sync-diag-summary">{diagnostic.summary}</div>
        {diagnostic.detail ? <div className="break-words leading-snug text-ink-secondary" data-testid="sync-diag-detail">{diagnostic.detail}</div> : null}
        <div className="text-[10px] text-ink-dim" data-testid="sync-diag-last-synced">
          {tr("Last synced")}: {lastSynced}
        </div>
      </div>

      {devices.length > 0 ? (
        <div className="mt-2 border-t border-subtle pt-2" data-testid="sync-diag-devices-list">
          {devices.map((device) => {
            const meta = [
              device.state,
              typeof device.pending_ops === "number" && device.pending_ops > 0 ? tr("{count} pending", { count: device.pending_ops }) : "",
              device.error || "",
            ].filter(Boolean).join(" · ");
            return (
              <div key={device.device_id} className="flex min-w-0 items-center gap-1.5 py-0.5 text-[10px]">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${device.online ? "bg-accent" : "border border-ink-dim"}`} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-ink-secondary">{device.label || device.device_id}</span>
                {meta ? <span className="max-w-[55%] shrink-0 truncate text-ink-dim">{meta}</span> : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {(diagnostic.retryable && onRetry) || onOpenSection ? (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-subtle pt-2.5">
          {diagnostic.retryable && onRetry ? (
            <ActionButton
              size="sm"
              variant="primary"
              data-testid="sync-diag-retry"
              disabled={retryState === "busy"}
              onClick={() => void runRetry()}
            >
              {retryState === "busy" ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
              {retryState === "done" ? <Check className="h-3 w-3" /> : null}
              {retryState === "error" ? <AlertCircle className="h-3 w-3" /> : null}
              {retryState === "idle" ? <RefreshCw className="h-3 w-3" /> : null}
              {retryLabel(retryState)}
            </ActionButton>
          ) : null}
          {onOpenSection ? (
            <>
              <ActionButton
                size="sm"
                variant="default"
                data-testid="sync-diag-devices"
                onClick={() => {
                  onOpenSection(workspaceId, "sharing");
                  onClose();
                }}
              >
                {tr("Devices and people")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                data-testid="sync-diag-jobs"
                onClick={() => {
                  onOpenSection(workspaceId, "jobs");
                  onClose();
                }}
              >
                {tr("Jobs & Traces")}
              </ActionButton>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const syncBadgeToneClass = (kind: WsBadgeKind): string => {
  const base = "shrink-0 inline-flex items-center gap-0.5 px-1 py-0.5 text-[9px]";
  if (kind === "offline") return `${base} text-red-400`;
  if (kind === "stale") return `${base} text-amber-400/80`;
  if (kind === "stalled") return `${base} text-amber-400`;
  if (kind === "shared") return `${base} text-ink-secondary`;
  return `${base} text-ink-dim`;
};

function hoverCanOpen(): boolean {
  try {
    if (typeof window === "undefined") return false;
    return !isNarrowMobileViewport() && !isCoarsePointer();
  } catch {
    return false;
  }
}

function preventBaseUiHandler(event: React.MouseEvent) {
  (event as React.MouseEvent & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
}

export function InteractiveSyncBadge({
  badge,
  workspaceId,
  workspaceLabel,
  diagnostic,
  onRetry,
  onOpenSection,
}: {
  badge: WsBadge;
  workspaceId: string;
  workspaceLabel?: string;
  diagnostic: WsSyncDiagnostic;
  onRetry?: (wsId: string) => Promise<void>;
  onOpenSection?: (wsId: string, section: "sharing" | "jobs") => void;
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const longPressTimer = useRef<number | undefined>(undefined);
  const longPressed = useRef(false);

  useEffect(() => () => {
    if (closeTimer.current !== undefined) window.clearTimeout(closeTimer.current);
    if (longPressTimer.current !== undefined) window.clearTimeout(longPressTimer.current);
  }, []);

  const cancelClose = () => {
    if (closeTimer.current !== undefined) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
    }
  };

  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setOpen(false), 180);
  };

  const clearLongPress = () => {
    if (longPressTimer.current !== undefined) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = undefined;
    }
  };

  const trigger = (
    <button
      type="button"
      data-testid={`sync-diag-trigger-${workspaceId}`}
      data-sync-badge={badge.kind}
      className={`${syncBadgeToneClass(badge.kind)} cursor-pointer appearance-none rounded-sm border-0 bg-transparent max-md:min-h-7 max-md:min-w-7 max-md:justify-center`}
      title={badge.tooltip}
      aria-label={badge.tooltip}
      aria-haspopup="dialog"
      aria-expanded={open}
      onMouseEnter={() => {
        if (!hoverCanOpen()) return;
        cancelClose();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
      onPointerDown={(event) => {
        if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
        clearLongPress();
        longPressTimer.current = window.setTimeout(() => {
          longPressed.current = true;
          setOpen(true);
        }, 450);
      }}
      onPointerUp={clearLongPress}
      onPointerCancel={clearLongPress}
      onClick={(event) => {
        event.stopPropagation();
        if (!longPressed.current) return;
        longPressed.current = false;
        event.preventDefault();
        preventBaseUiHandler(event);
      }}
    >
      {badge.kind === "syncing" && <RefreshCw className="h-2.5 w-2.5 animate-spin" />}
      {badge.kind === "stale" && <WifiOff className="h-2.5 w-2.5" />}
      {badge.kind === "stalled" && <AlertCircle className="h-2.5 w-2.5" />}
      {badge.kind === "shared" && <><Users className="h-2.5 w-2.5" />{badge.count > 1 && <span className="font-mono">{badge.count}</span>}</>}
      {badge.kind === "local" && <Lock className="h-2.5 w-2.5" />}
      {badge.kind === "offline" && <WifiOff className="h-2.5 w-2.5" />}
    </button>
  );

  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
      widthClass="w-80 max-w-[calc(100vw-1rem)]"
      align="start"
      side="right"
      title={badge.tooltip || workspaceLabel || workspaceId}
    >
      <div onMouseEnter={cancelClose} onMouseLeave={scheduleClose}>
        <SyncDiagnosticPopover
          workspaceId={workspaceId}
          workspaceLabel={workspaceLabel}
          diagnostic={diagnostic}
          onRetry={onRetry}
          onOpenSection={onOpenSection}
          onClose={() => setOpen(false)}
        />
      </div>
    </AdaptivePopover>
  );
}
