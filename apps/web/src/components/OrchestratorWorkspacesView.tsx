import { FolderKanban, Home, Plus, Settings2, Share2, Trash2, UserPlus } from "lucide-react";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";
import { useI18n, t as tr } from "../i18n";
import { SyncBadge } from "./WorkspaceSwitcherMenu";

export interface OrchestratorWorkspacesViewProps {
  workspaces: WorkspaceRow[];
  activeWsId: string;
  badgeOf: (ws: WorkspaceRow) => WsBadge;
  onSwitchWorkspace: (wsId: string) => void;
  onOpenSettings: (wsId: string) => void;
  onShareWorkspace?: (wsId: string) => void;
  onDeleteWorkspace?: (wsId: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace: () => void;
}

const iconBtn =
  "flex h-6 w-6 items-center justify-center rounded text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-dim";

/** Dedicated Workspaces ("Bereiche") management surface for orchestrator
 *  mode — one-click overview, switching, settings, sharing, deleting,
 *  creating and joining. Lazy-loaded; replaces the old footer dropdown
 *  and sidebar strip. */
export function OrchestratorWorkspacesView({
  workspaces,
  activeWsId,
  badgeOf,
  onSwitchWorkspace,
  onOpenSettings,
  onShareWorkspace,
  onDeleteWorkspace,
  onNewWorkspace,
  onJoinWorkspace,
}: OrchestratorWorkspacesViewProps) {
  useI18n();
  return (
    <div data-testid="orchestrator-workspaces-view" className="flex-1 overflow-y-auto p-4 md:p-6 font-mono text-xs">
      <div className="max-w-3xl mx-auto space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h1 className="flex items-center gap-1.5 text-sm font-semibold text-ink-primary">
              <FolderKanban className="h-4 w-4" />
              {tr("Workspaces")}
            </h1>
            <p className="mt-0.5 text-ink-dim">{tr("Manage workspaces, sharing, and folder access.")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="ws-view-new"
              onClick={onNewWorkspace}
              className="inline-flex items-center gap-1.5 rounded-md border border-subtle bg-surface px-2.5 py-1.5 text-[11px] font-medium text-ink-primary transition-colors hover:border-strong hover:bg-hover"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>{tr("New workspace")}</span>
            </button>
            <button
              type="button"
              data-testid="ws-view-join"
              onClick={onJoinWorkspace}
              className="inline-flex items-center gap-1.5 rounded-md border border-subtle bg-surface px-2.5 py-1.5 text-[11px] font-medium text-ink-primary transition-colors hover:border-strong hover:bg-hover"
            >
              <UserPlus className="h-3.5 w-3.5 shrink-0" />
              <span>{tr("Join workspace")}</span>
            </button>
          </div>
        </div>
        <div className="space-y-2">
          {workspaces.map((w) => {
            const active = w.id === activeWsId;
            return (
              <div
                key={w.id}
                data-testid={`ws-view-card-${w.id}`}
                className="flex items-center gap-2 rounded border border-subtle px-3 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate font-semibold text-ink-primary">{w.label || w.id}</span>
                  {active && (
                    <span className="shrink-0 rounded bg-surface-active px-1 py-0.5 text-[9px] uppercase tracking-wider text-ink-secondary">
                      {tr("active")}
                    </span>
                  )}
                  {w.is_home && <Home className="h-3 w-3 shrink-0 text-ink-dim" aria-label={tr("Home workspace")} />}
                  <SyncBadge badge={badgeOf(w)} />
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {!active && (
                    <button
                      type="button"
                      data-testid={`ws-view-select-${w.id}`}
                      onClick={() => onSwitchWorkspace(w.id)}
                      className="rounded border border-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
                    >
                      {tr("Select")}
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid={`ws-view-settings-${w.id}`}
                    aria-label={tr("Workspace settings")}
                    title={tr("Workspace settings")}
                    onClick={() => onOpenSettings(w.id)}
                    className={iconBtn}
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                  </button>
                  {onShareWorkspace && (
                    <button
                      type="button"
                      data-testid={`ws-view-share-${w.id}`}
                      aria-label={tr("Share workspace")}
                      title={tr("Share workspace")}
                      onClick={() => onShareWorkspace(w.id)}
                      className={iconBtn}
                    >
                      <Share2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {onDeleteWorkspace && (
                    <button
                      type="button"
                      data-testid={`ws-view-delete-${w.id}`}
                      aria-label={tr("Delete workspace")}
                      title={tr("Delete workspace")}
                      disabled={!!w.is_home}
                      onClick={() => onDeleteWorkspace(w.id)}
                      className={iconBtn}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default OrchestratorWorkspacesView;
