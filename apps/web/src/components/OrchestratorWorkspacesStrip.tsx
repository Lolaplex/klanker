import React, { useEffect, useState } from "react";
import { Check, Folder, Plus, Users } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";
import { loadWorkspaceOrder, resolveWorkspaceOrder } from "../lib/workspaceOrder";
import { AdaptivePopover, type AdaptivePopoverHelpers } from "./ui/AdaptivePopover";
import { SyncBadge } from "./WorkspaceSwitcherMenu";
import { t as tr, useI18n } from "../i18n";

const WORKSPACE_ORDER_EVENT = "klanker:workspace-order-changed";

function useSavedOrder(): string[] {
  const [savedOrder, setSavedOrder] = useState<string[]>(() => loadWorkspaceOrder() || []);
  useEffect(() => {
    const sync = () => setSavedOrder(loadWorkspaceOrder() || []);
    window.addEventListener("storage", sync);
    window.addEventListener(WORKSPACE_ORDER_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(WORKSPACE_ORDER_EVENT, sync);
    };
  }, []);
  return savedOrder;
}

export interface OrchestratorWorkspacesStripProps {
  workspaces: WorkspaceRow[];
  activeWsId?: string;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (wsId: string) => void;
  onNewWorkspace?: () => void;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow) => void;
}

/** Compact workspace strip for the orchestrator rail: one dense row per
 *  workspace with a live sync badge, ordered like the workspace switcher. */
export function OrchestratorWorkspacesStrip({
  workspaces,
  activeWsId,
  badgeOf,
  onSwitchWorkspace,
  onNewWorkspace,
  onWorkspaceMenu,
}: OrchestratorWorkspacesStripProps) {
  const { t } = useI18n();
  const savedOrder = useSavedOrder();
  if (workspaces.length <= 1) return null;
  const ordered = resolveWorkspaceOrder(workspaces, savedOrder);
  return (
    <section data-testid="orchestrator-workspaces-strip" className="mt-2 border-t border-subtle pt-2">
      <div className="flex items-center justify-between px-2 pb-1">
        <span className="text-[9px] font-medium uppercase tracking-wider text-ink-dim">{t("Workspaces")}</span>
        {onNewWorkspace ? (
          <button
            type="button"
            data-testid="orchestrator-ws-add"
            aria-label={t("New workspace")}
            title={t("New workspace")}
            onClick={onNewWorkspace}
            className="flex h-4 w-4 items-center justify-center rounded text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary"
          >
            <Plus className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-0.5">
        {ordered.map((ws) => {
          const active = ws.id === activeWsId;
          return (
            <button
              key={ws.id}
              type="button"
              data-testid={`orchestrator-ws-${ws.id}`}
              aria-current={active ? "true" : undefined}
              onClick={() => onSwitchWorkspace(ws.id)}
              onContextMenu={(e) => onWorkspaceMenu?.(e, ws)}
              className={`flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] transition-colors ${
                active
                  ? "bg-surface-active text-ink-primary"
                  : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
              }`}
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? "bg-accent" : "bg-transparent"}`} />
              <span className="min-w-0 flex-1 truncate">{ws.label || ws.id}</span>
              <SyncBadge badge={badgeOf(ws)} />
            </button>
          );
        })}
      </div>
    </section>
  );
}

export interface OrchestratorTargetChipProps {
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (wsId: string) => void;
}

/** Compact pill that names the current target workspace and opens a one-click
 *  switcher popover. Hidden when there is nothing meaningful to switch. */
export function OrchestratorTargetChip({
  workspaces,
  activeWs,
  badgeOf,
  onSwitchWorkspace,
}: OrchestratorTargetChipProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const savedOrder = useSavedOrder();
  if (workspaces.length <= 1 || !activeWs) return null;
  const badge = badgeOf(activeWs);
  const label = activeWs.label || activeWs.id;
  const ordered = resolveWorkspaceOrder(workspaces, savedOrder);
  const list = ({ close }: AdaptivePopoverHelpers) => (
    <div className="flex flex-col gap-0.5">
      <div className="px-2 pb-1 text-[9px] font-medium uppercase tracking-wider text-ink-dim">{t("Target workspace")}</div>
      {ordered.map((ws) => {
        const active = ws.id === activeWs.id;
        return (
          <button
            key={ws.id}
            type="button"
            data-testid={`orchestrator-target-ws-${ws.id}`}
            aria-current={active ? "true" : undefined}
            onClick={() => {
              onSwitchWorkspace(ws.id);
              close();
            }}
            className={`flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] transition-colors ${
              active
                ? "bg-surface-active text-ink-primary"
                : "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
            }`}
          >
            <span className="min-w-0 flex-1 truncate">{ws.label || ws.id}</span>
            <SyncBadge badge={badgeOf(ws)} />
            {active ? <Check className="h-3 w-3 shrink-0 text-accent" /> : null}
          </button>
        );
      })}
    </div>
  );
  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="start"
      widthClass="w-56"
      title={t("Target workspace")}
      trigger={
        <button
          type="button"
          data-testid="orchestrator-target-chip"
          title={tr("Target workspace: {label}", { label })}
          aria-label={tr("Target workspace: {label}", { label })}
          className="relative inline-flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:w-8"
        >
          <Folder className="h-4 w-4 md:h-3.5 md:w-3.5" />
          {badge.kind === "shared" ? (
            <Users className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-main text-accent" />
          ) : (
            <span className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-accent" />
          )}
        </button>
      }
    >
      {list}
    </AdaptivePopover>
  );
}
