import React, { useState } from "react";
import { Check, ChevronsUpDown, Cloud, Globe, LayoutGrid, Plus, Settings2, Share2, Users, WifiOff } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge, WsBadgeKind } from "../wsTree";
import { AdaptivePopover } from "./ui/AdaptivePopover";

const badgeClass = (kind: WsBadgeKind): string => {
  const base = "shrink-0 inline-flex items-center gap-0.5 px-1 py-0.5 text-[9px]";
  if (kind === "hub") return `${base} text-ink-primary`;
  if (kind === "synced") return `${base} text-ink-secondary`;
  if (kind === "offline") return `${base} text-red-400`;
  return `${base} text-ink-dim`;
};

export const SyncBadge: React.FC<{ badge: WsBadge }> = ({ badge }) => {
  if (badge.kind === "local") return null;
  return (
    <span className={badgeClass(badge.kind)} title={badge.tooltip} aria-label={badge.tooltip}>
      {badge.kind === "synced" && <><Cloud className="w-2.5 h-2.5" />{badge.count > 0 && <span className="font-mono">{badge.count}</span>}</>}
      {badge.kind === "hub" && <Globe className="w-2.5 h-2.5" />}
      {badge.kind === "offline" && <WifiOff className="w-2.5 h-2.5" />}
    </span>
  );
};

interface WorkspaceSwitcherFooterProps {
  workspaces: WorkspaceRow[];
  activeWs: WorkspaceRow | null;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  iconMode: boolean;
  onSwitchWorkspace: (ws: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow) => void;
}

/** Bottom-pinned Grokbot workspace switcher. Multi-workspace shells show the
 *  active workspace badge; a solo default workspace keeps only quiet settings
 *  and creation chrome. */
export function WorkspaceSwitcherFooter({
  workspaces,
  activeWs,
  badgeOf,
  iconMode,
  onSwitchWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceMenu,
}: WorkspaceSwitcherFooterProps) {
  const [open, setOpen] = useState(false);
  const fullChrome = workspaces.length > 1 || Boolean(activeWs && activeWs.id !== "default");
  const wsLabel = activeWs?.label || activeWs?.id || "workspace";
  const initial = (wsLabel.trim()[0] || "?").toUpperCase();
  const activeBadge = activeWs ? badgeOf(activeWs) : null;

  const menu = (
    <>
      <div className="px-2 pt-2 pb-1 text-[10px] uppercase tracking-wider text-ink-dim">workspaces</div>
      <div className="max-h-64 overflow-y-auto pb-1">
        {workspaces.map((w) => {
          const label = w.label || w.id;
          const active = activeWs?.id === w.id;
          const badge = badgeOf(w);
          return (
            <button
              key={w.id}
              type="button"
              onClick={() => {
                setOpen(false);
                onSwitchWorkspace(w.id);
              }}
              aria-label={`Switch to workspace ${label}`}
              className={`flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong ${active ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"}`}
            >
              <span className="inline-flex w-4 shrink-0 justify-center">{active && <Check className="h-3.5 w-3.5" />}</span>
              <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-subtle bg-surface text-[10px] font-semibold text-ink-secondary">
                {(label.trim()[0] || "?").toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {badge.kind !== "local" && <SyncBadge badge={badge} />}
            </button>
          );
        })}
        {workspaces.length === 0 && <div className="px-2 py-3 text-ink-dim">no workspaces yet</div>}
      </div>
      <div className="border-t border-subtle py-1">
        <button
          type="button"
          disabled={!activeWs}
          onClick={() => {
            setOpen(false);
            if (activeWs) onWorkspaceSettings(activeWs.id);
          }}
          className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50"
        >
          <Settings2 className="h-3 w-3" /> Workspace settings
        </button>
        {onWorkspaceShare && (
          <button
            type="button"
            disabled={!activeWs}
            onClick={() => {
              setOpen(false);
              if (activeWs) onWorkspaceShare(activeWs.id);
            }}
            className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50"
          >
            <Share2 className="h-3 w-3" /> Share / Invite
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onNewWorkspace();
          }}
          className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary"
        >
          <Plus className="h-3 w-3" /> New workspace
        </button>
        {onJoinWorkspace && (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onJoinWorkspace();
            }}
            className="flex min-h-9 w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-[11px] text-ink-secondary outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong hover:bg-hover hover:text-ink-primary"
          >
            <Users className="h-3 w-3" /> Join shared workspace
          </button>
        )}
      </div>
    </>
  );

  const contextMenu = (e: React.MouseEvent) => {
    if (activeWs) onWorkspaceMenu?.(e, activeWs);
  };

  if (iconMode) {
    return (
      <div className="flex shrink-0 justify-center border-t border-subtle p-2" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="start"
          widthClass="w-60"
          trigger={
            <button
              type="button"
              aria-label="Switch workspace"
              title="Switch workspace"
              className="flex h-8 w-8 items-center justify-center rounded-md border border-subtle bg-surface font-mono text-[11px] font-semibold text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary"
            >
              {activeWs ? initial : <LayoutGrid className="h-3.5 w-3.5" />}
            </button>
          }
        >
          {menu}
        </AdaptivePopover>
      </div>
    );
  }

  if (!fullChrome) {
    return (
      <div className="flex h-10 shrink-0 items-center gap-1 border-t border-subtle px-2" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
        <button
          type="button"
          disabled={!activeWs}
          onClick={() => activeWs && onWorkspaceSettings(activeWs.id)}
          className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left font-mono text-[10px] text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-50"
        >
          Workspace settings
        </button>
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="start"
          widthClass="w-60"
          trigger={
            <button
              type="button"
              aria-label="Workspace menu"
              title="Workspace menu"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          }
        >
          {menu}
        </AdaptivePopover>
      </div>
    );
  }

  return (
    <div className="flex h-12 shrink-0 items-stretch border-t border-subtle py-1.5" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
      <AdaptivePopover
        open={open}
        onOpenChange={setOpen}
        side="top"
        align="start"
        widthClass="w-60"
        trigger={
          <button
            type="button"
            aria-label="Switch workspace"
            title={wsLabel}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong"
          >
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-subtle bg-surface font-mono text-[11px] font-semibold text-ink-secondary">
              {initial}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-primary">{wsLabel}</span>
            {activeBadge && activeBadge.kind !== "local" && <SyncBadge badge={activeBadge} />}
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          </button>
        }
      >
        {menu}
      </AdaptivePopover>
    </div>
  );
}
