import React, { useLayoutEffect, useState } from "react";
import { ChevronsUpDown, LayoutGrid, Plus } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import { AdaptivePopover, type AdaptivePopoverHelpers } from "./ui/AdaptivePopover";
import { SyncBadge, SyncProgressPill, syncProgressActive, type WorkspaceContextMenuProps } from "./WorkspaceSwitcherMenu";
import { useI18n } from "../i18n";

const WorkspaceSwitcherMenu = React.lazy(() =>
  import("./WorkspaceSwitcherMenuContent").then((m) => ({ default: m.WorkspaceSwitcherMenu })),
);

export { SyncBadge } from "./WorkspaceSwitcherMenu";
export type { WorkspaceContextMenuProps } from "./WorkspaceSwitcherMenu";

interface WorkspaceSwitcherFooterProps extends WorkspaceContextMenuProps {
  iconMode: boolean;
  onWorkspaceMenu?: (event: React.MouseEvent, ws: WorkspaceRow, closeSwitcher?: () => void) => void;
}

const WIDTH_VAR = "--klanker-workspace-switcher-width";
const measuredWidthClass = "w-[var(--klanker-workspace-switcher-width,15rem)]";

/** Bottom-pinned Grokbot workspace switcher. Multi-workspace shells show the
 *  active workspace badge; a solo default workspace keeps only quiet settings
 *  and creation chrome. */
export function WorkspaceSwitcherFooter({
  workspaces,
  activeWs,
  syncStatus,
  badgeOf,
  iconMode,
  onSwitchWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
  onWorkspaceSettings,
  onWorkspaceShare,
  onWorkspaceRename,
  onWorkspaceDelete,
  onOpenSync,
  onWorkspaceMenu,
}: WorkspaceSwitcherFooterProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const footerRef = React.useRef<HTMLDivElement | null>(null);
  const soloGeneratedLocal = Boolean(
    workspaces.length === 1
    && activeWs
    && workspaces[0]?.id === activeWs.id
    && /^ws_[0-9a-f]{12}$/i.test(activeWs.id)
    && (!activeWs.sync_policy || activeWs.sync_policy === "local")
  );
  const fullChrome = workspaces.length > 1 || Boolean(activeWs && activeWs.id !== "default" && !soloGeneratedLocal);
  const wsLabel = activeWs?.label || activeWs?.id || "workspace";
  const activeBadge = activeWs ? badgeOf(activeWs) : null;
  const progressVisible = syncProgressActive(syncStatus);
  const triggerBadge = activeBadge && !(progressVisible && activeBadge.kind === "syncing") ? activeBadge : null;

  useLayoutEffect(() => {
    if (!open || iconMode || typeof document === "undefined") return;
    const syncWidth = () => {
      const width = footerRef.current?.getBoundingClientRect().width || 0;
      if (width > 0) {
        document.documentElement.style.setProperty(WIDTH_VAR, `${Math.max(180, Math.round(width - 16))}px`);
      }
    };
    syncWidth();
    window.addEventListener("resize", syncWidth);
    const observer = typeof ResizeObserver === "function" && footerRef.current ? new ResizeObserver(syncWidth) : null;
    if (observer && footerRef.current) observer.observe(footerRef.current);
    return () => {
      window.removeEventListener("resize", syncWidth);
      observer?.disconnect();
    };
  }, [open, iconMode]);

  const menu = ({ close, isSheet }: AdaptivePopoverHelpers) => (
    <React.Suspense fallback={null}>
      <WorkspaceSwitcherMenu
        workspaces={workspaces}
        activeWs={activeWs}
        syncStatus={syncStatus}
        badgeOf={badgeOf}
        onSwitchWorkspace={onSwitchWorkspace}
        onNewWorkspace={onNewWorkspace}
        onJoinWorkspace={onJoinWorkspace}
        onWorkspaceSettings={onWorkspaceSettings}
        onWorkspaceShare={onWorkspaceShare}
        onWorkspaceRename={onWorkspaceRename}
        onWorkspaceDelete={onWorkspaceDelete}
        onOpenSync={onOpenSync}
        onWorkspaceMenu={onWorkspaceMenu}
        onClose={close}
        touch={isSheet}
        showSyncPill={iconMode || !fullChrome || isSheet}
      />
    </React.Suspense>
  );

  const contextMenu = (e: React.MouseEvent) => {
    if (!activeWs) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!onWorkspaceMenu) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    onWorkspaceMenu(e, activeWs, () => setOpen(false));
  };

  if (iconMode) {
    return (
      <div className="flex w-full shrink-0 justify-center border-t border-subtle p-2" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="start"
          widthClass="w-60"
          trigger={
            <button
              type="button"
              aria-label={t("wsSwitch")}
              title={t("wsSwitch")}
              className="flex h-8 w-8 items-center justify-center rounded-md border border-subtle bg-surface font-mono text-[11px] font-semibold text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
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
      <div ref={footerRef} className="flex h-10 w-full shrink-0 items-center gap-1 border-t border-subtle px-2" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
        <button
          type="button"
          disabled={!activeWs}
          onClick={() => activeWs && onWorkspaceSettings(activeWs.id)}
          className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left font-mono text-[10px] text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-50"
        >
          {t("wsSettings")}
        </button>
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="end"
          widthClass={measuredWidthClass}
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
    <div ref={footerRef} className="flex h-12 w-full shrink-0 items-stretch border-t border-subtle px-2 py-1.5" onContextMenu={contextMenu} data-testid="workspace-switcher-footer">
      <AdaptivePopover
        open={open}
        onOpenChange={setOpen}
        side="top"
        align="start"
        widthClass={measuredWidthClass}
        trigger={
          <button
            type="button"
            aria-label="Switch workspace"
            title={wsLabel}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong"
          >
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-primary">{wsLabel}</span>
            {triggerBadge && <SyncBadge badge={triggerBadge} />}
            <SyncProgressPill
              syncStatus={syncStatus}
              className="max-w-[7rem] overflow-hidden"
              onClick={onOpenSync ? () => {
                setOpen(false);
                onOpenSync();
              } : undefined}
            />
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          </button>
        }
      >
        {menu}
      </AdaptivePopover>
    </div>
  );
}
