import { Check, ChevronDown, LayoutGrid, Plus, Settings2, Share2, Users } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";
import { AdaptivePopover } from "./ui/AdaptivePopover";
import { SyncBadge } from "./WorkspaceSwitcherFooter";

export interface WorkspaceContextMenuProps {
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
}

export function WorkspaceChevron() {
  return <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" aria-hidden="true" />;
}

/** Compact workspace-context popover used by the topbar context pill. It is
 *  deliberately a switcher, not a second navigation tree. */
export function WorkspaceContextPopover({
  workspaces,
  activeWs,
  badgeOf,
  onSwitchWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
  onWorkspaceSettings,
  onWorkspaceShare,
  trigger,
  testId = "workspace-context-popover",
}: WorkspaceContextMenuProps & { trigger: ReactNode; testId?: string }) {
  const [open, setOpen] = useState(false);
  const itemBtn = "flex min-h-9 w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-50";
  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      title="Workspace context"
      widthClass="w-64"
      trigger={<span data-testid={testId} className="inline-flex min-w-0">{trigger}</span>}
    >
      {({ close }) => (
        <div className="py-1" data-testid="workspace-context-menu">
          <div className="px-3 pb-1 pt-1 text-[10px] uppercase tracking-wider text-ink-dim">workspaces</div>
          <div className="max-h-64 overflow-y-auto">
            {workspaces.map((ws) => {
              const active = activeWs?.id === ws.id;
              const badge = badgeOf(ws);
              return (
                <button
                  key={ws.id}
                  type="button"
                  data-testid={`workspace-context-${ws.id}`}
                  onClick={() => {
                    close();
                    onSwitchWorkspace(ws.id);
                  }}
                  className={`flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left font-mono text-[11px] transition-colors ${active ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"}`}
                >
                  <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                  <span className="min-w-0 flex-1 truncate">{ws.label || ws.id}</span>
                  {badge.kind !== "local" ? <SyncBadge badge={badge} /> : null}
                  <span className="inline-flex w-4 shrink-0 justify-center">{active ? <Check className="h-3.5 w-3.5" /> : null}</span>
                </button>
              );
            })}
            {workspaces.length === 0 ? <div className="px-3 py-3 text-[11px] text-ink-dim">no workspaces yet</div> : null}
          </div>
          <div className="mt-1 border-t border-subtle py-1">
            <button type="button" disabled={!activeWs} onClick={() => { close(); if (activeWs) onWorkspaceSettings(activeWs.id); }} className={itemBtn}>
              <Settings2 className="h-3.5 w-3.5" /> Workspace settings
            </button>
            {onWorkspaceShare ? (
              <button type="button" disabled={!activeWs} onClick={() => { close(); if (activeWs) onWorkspaceShare(activeWs.id); }} className={itemBtn}>
                <Share2 className="h-3.5 w-3.5" /> Share workspace
              </button>
            ) : null}
            {onJoinWorkspace ? (
              <button type="button" onClick={() => { close(); onJoinWorkspace(); }} className={itemBtn}>
                <Users className="h-3.5 w-3.5" /> Join workspace
              </button>
            ) : null}
            <button type="button" data-testid="workspace-context-new" onClick={() => { close(); onNewWorkspace(); }} className={itemBtn}>
              <Plus className="h-3.5 w-3.5" /> New workspace
            </button>
          </div>
        </div>
      )}
    </AdaptivePopover>
  );
}

export default WorkspaceContextPopover;
