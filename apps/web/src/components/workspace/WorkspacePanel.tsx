import { Suspense, lazy, useEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, Check, ChevronDown, Plus, UserPlus, X } from "lucide-react";
import type { KlankerInstance, WorkspaceHosts, WorkspaceRow } from "../../types/klanker";
import { t as tr, useI18n } from "../../i18n";
import { AdaptivePopover, useIsNarrowMobile } from "../ui/AdaptivePopover";
import { useBackDismiss } from "../../hooks/useBackDismiss";
import { UnifiedDiffView } from "../UnifiedDiffView";
import type { WorkbenchDetail, WorkspacePanelSection } from "./types";
import { WorkspaceOverview } from "./WorkspaceOverview";
import type { WorkspaceSection } from "./WorkspaceSettings";
import { BgTab, ChangesTab, FilesTab } from "./tabs";

const WorkspaceSettings = lazy(() => import("./WorkspaceSettings").then((m) => ({ default: m.WorkspaceSettings })));

type WorkspaceTab = WorkspacePanelSection | "workspaces";

const TITLES: Record<Exclude<WorkspaceTab, "overview">, string> = {
  workspaces: "Workspaces",
  changes: "Changes",
  files: "Files",
  bg: "Terminal",
  detail: "Detail",
  general: "Name, folders and access",
  sharing: "Devices and people",
  skills: "Skills & Routines",
  memory: "Memory",
  jobs: "Jobs & Traces",
  inbox: "Activity",
};
const SETTINGS: ReadonlySet<WorkspacePanelSection> = new Set(["general", "sharing", "skills", "memory", "jobs", "inbox"]);

type SettingsProps = React.ComponentProps<typeof import("./WorkspaceSettings").WorkspaceSettings>;

const iconBtn = "inline-flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary";
const pickRow = "flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-ink-primary transition-colors hover:bg-hover max-md:min-h-11";
const clampRailWidth = (n: number) => Math.max(320, Math.min(640, Math.round(n)));

/** The panel on the right: everything about one workspace. It starts with an
 *  overview, a click opens one part in place, the arrow leads back. Settings
 *  stay mounted while the panel shows this workspace, so an edit survives a
 *  look at another part. `open=false` glides it to zero width; the parent
 *  unmounts it afterwards. */
export function WorkspacePanel({
  instance,
  workspace: row,
  workspaces = [],
  hosts,
  unread = 0,
  session,
  activeWorkspaceId,
  onClose,
  notify,
  width = 420,
  onResize,
  open = true,
  section: controlledSection,
  onSectionChange,
  detail: controlledDetail,
  onDetailChange,
  onSelectWorkspace,
  onSwitchChat,
  onNewWorkspace,
  onJoinWorkspace,
  settings,
}: {
  instance: KlankerInstance;
  workspace: WorkspaceRow;
  workspaces?: WorkspaceRow[];
  hosts?: WorkspaceHosts | null;
  unread?: number;
  session: string;
  /** Workspace of the open chat. The panel may show another one. */
  activeWorkspaceId?: string;
  onClose: () => void;
  notify: (message: string, kind?: "info" | "success" | "error") => void;
  width?: number;
  onResize?: (width: number) => void;
  open?: boolean;
  section?: WorkspacePanelSection;
  onSectionChange?: (section: WorkspacePanelSection) => void;
  detail?: WorkbenchDetail | null;
  onDetailChange?: (detail: WorkbenchDetail | null) => void;
  /** Show another workspace in the panel. The chat stays where it is. */
  onSelectWorkspace?: (id: string) => void;
  /** Take the chat to the workspace shown. */
  onSwitchChat?: (id: string) => void;
  onNewWorkspace?: () => void;
  onJoinWorkspace?: () => void;
  settings?: Omit<SettingsProps, "instance" | "workspace" | "section">;
}) {
  useI18n();
  const workspace = row.id;
  const [innerSection, setInnerSection] = useState<WorkspaceTab>("overview");
  const [pickingWorkspace, setPickingWorkspace] = useState(false);
  const [innerDetail, setInnerDetail] = useState<WorkbenchDetail | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const narrowMobile = useIsNarrowMobile();
  const [innerWidth, setInnerWidth] = useState(() => clampRailWidth(width));
  const [dragging, setDragging] = useState(false);
  // Mounts at zero width, then the rAF flip glides open — a directly-mounted
  // open rail would pop in without a transition.
  const [shown, setShown] = useState(false);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const resizeRef = useRef<(width: number) => void>(() => {});
  const baseTab = controlledSection ?? innerSection;
  const tab: WorkspaceTab = pickingWorkspace ? "workspaces" : baseTab;
  const detail = controlledDetail === undefined ? innerDetail : controlledDetail;
  const railWidth = clampRailWidth(onResize ? width : innerWidth);
  const setWidth = onResize ?? ((n: number) => setInnerWidth(clampRailWidth(n)));
  resizeRef.current = setWidth;
  useBackDismiss(shown, onClose);
  const setTab = (next: WorkspaceTab) => {
    if (next === "workspaces") {
      setPickingWorkspace(true);
      return;
    }
    setPickingWorkspace(false);
    if (controlledSection === undefined) setInnerSection(next);
    onSectionChange?.(next);
  };
  const setDetailState = (next: WorkbenchDetail | null) => {
    if (controlledDetail === undefined) setInnerDetail(next);
    onDetailChange?.(next);
  };
  const openDetail = (next: WorkbenchDetail, activate = true) => {
    setDetailState(next);
    if (activate) setTab("detail");
  };
  const tabProps = { instance, workspace, session, openDetail, notify };
  // Back from a file or diff leads to the list it was opened from.
  const detailFrom = useRef<WorkspaceTab>("overview");
  useEffect(() => {
    if (tab !== "detail" && tab !== "workspaces") detailFrom.current = tab === "changes" || tab === "files" || tab === "bg" ? tab : "overview";
  }, [tab]);
  const lastSettings = useRef<WorkspacePanelSection>("general");
  useEffect(() => {
    if (SETTINGS.has(tab as WorkspacePanelSection)) lastSettings.current = tab as WorkspacePanelSection;
  }, [tab]);
  const back = () => setTab(tab === "detail" ? detailFrom.current : "overview");
  useBackDismiss(shown && tab !== "overview", back);
  const name = row.label || row.id || "default";
  const elsewhere = !!activeWorkspaceId && activeWorkspaceId !== workspace;
  const [visitedTabs, setVisitedTabs] = useState<Set<WorkspaceTab>>(() => new Set([tab]));

  useEffect(() => {
    setVisitedTabs(new Set([tab]));
  }, [instance.id, workspace]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, [tab]);

  useEffect(() => {
    if (!open) {
      setShown(false);
      setPickingWorkspace(false);
      return;
    }
    const id = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const start = drag.current;
      if (!start) return;
      resizeRef.current(clampRailWidth(start.width + (start.x - e.clientX)));
    };
    const up = () => { drag.current = null; setDragging(false); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  // Width caps track the viewport so an enlarged rail plus the left sidebar
  // can never push the chat column (or this rail's own close button) off the
  // 800px-min window.
  const widthClasses = shown
    ? "md:w-[var(--workbench-width)] md:min-w-[min(320px,45vw)] md:max-w-[min(640px,46vw)]"
    : "max-md:hidden md:w-0 md:min-w-0 md:max-w-0 md:border-l-0 md:overflow-hidden";

  return (
    <aside
      data-testid="workspace-panel"
      aria-label={tr("Workspace")}
      style={{
        "--workbench-width": `${railWidth}px`,
        transition: dragging
          ? "none"
          : "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
      } as CSSProperties}
      className={`absolute inset-0 z-40 flex w-full flex-col border-l border-subtle bg-surface font-mono text-xs md:relative md:z-auto md:shrink-0 ${widthClasses}`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workspace panel"
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, width: railWidth };
          setDragging(true);
          e.preventDefault();
        }}
        className={`absolute left-0 top-0 z-20 hidden h-full w-2 cursor-col-resize hover:bg-strong ${shown ? "md:block" : "md:hidden"}`}
      />
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-strong px-2">
        {tab === "overview" ? null : (
          <button type="button" onClick={back} data-testid="workspace-panel-back" aria-label={tr("Back")} title={tr("Back")} className={iconBtn}>
            <ArrowLeft className="h-4 w-4" />
          </button>
        )}
        <div className="min-w-0 flex-1 px-1">
          {tab === "overview" ? (
            narrowMobile ? (
              <button
                type="button"
                data-testid="workspace-panel-picker"
                title={tr("Show another workspace")}
                onClick={() => setPickingWorkspace(true)}
                className="flex h-11 max-w-full items-center gap-1.5 rounded-md px-2 text-left hover:bg-hover"
              >
                <span className="truncate text-[14px] font-semibold text-ink-primary">{name}</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
              </button>
            ) : (
            <AdaptivePopover
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              title={tr("Workspaces")}
              widthClass="w-64"
              align="start"
              trigger={
                <button type="button" data-testid="workspace-panel-picker" title={tr("Show another workspace")} className="flex h-9 max-w-full items-center gap-1.5 rounded-md px-2 text-left hover:bg-hover max-md:h-11">
                  <span className="truncate text-[14px] font-semibold text-ink-primary">{name}</span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
                </button>
              }
            >
              {({ close }) => (
                <div className="py-1" role="list">
                  {workspaces.map((w) => (
                    <button key={w.id} type="button" role="listitem" data-testid={`workspace-panel-pick-${w.id}`} onClick={() => { close(); onSelectWorkspace?.(w.id); }} className={pickRow}>
                      <Check className={`h-3.5 w-3.5 shrink-0 ${w.id === workspace ? "text-ink-primary" : "opacity-0"}`} />
                      <span className="min-w-0 flex-1 truncate">{w.label || w.id}</span>
                      {w.id === activeWorkspaceId ? <span className="shrink-0 text-[10px] text-ink-muted">{tr("this chat")}</span> : null}
                    </button>
                  ))}
                  <div className="my-1 border-t border-subtle" />
                  {onNewWorkspace ? <button type="button" onClick={() => { close(); onNewWorkspace(); }} className={pickRow}><Plus className="h-3.5 w-3.5 shrink-0" />{tr("New workspace")}</button> : null}
                  {onJoinWorkspace ? <button type="button" onClick={() => { close(); onJoinWorkspace(); }} className={pickRow}><UserPlus className="h-3.5 w-3.5 shrink-0" />{tr("Join workspace")}</button> : null}
                </div>
              )}
            </AdaptivePopover>
            )
          ) : (
            <>
              <div className="truncate text-[13px] font-semibold text-ink-primary">{tr(TITLES[tab])}</div>
              <div className="truncate text-[11px] text-ink-secondary">{name}</div>
            </>
          )}
        </div>
        <button type="button" onClick={onClose} aria-label={tr("Close workspace panel")} title={tr("Close workspace panel")} className={iconBtn}>
          <X className="h-4 w-4" />
        </button>
      </header>
      {elsewhere ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-strong bg-hover px-3 py-2 text-[11px] text-ink-secondary" data-testid="workspace-panel-elsewhere">
          <span className="min-w-0">{tr("The open chat belongs to another workspace.")}</span>
          {onSwitchChat ? <button type="button" onClick={() => onSwitchChat(workspace)} className="shrink-0 rounded-md border border-strong px-2 py-1 text-ink-primary hover:bg-elevated max-md:min-h-11">{tr("Switch chat")}</button> : null}
        </div>
      ) : null}
      <div key={`${instance.id}:${workspace}`} className="min-h-0 flex-1 overflow-hidden">
        {tab === "workspaces" ? (
          <div className="h-full overflow-y-auto overscroll-y-contain py-1" role="list" data-testid="workspace-panel-picker-page">
            {workspaces.map((w) => (
              <button key={w.id} type="button" role="listitem" data-testid={`workspace-panel-pick-${w.id}`} onClick={() => { onSelectWorkspace?.(w.id); setTab("overview"); }} className={`${pickRow} min-h-11`}>
                <Check className={`h-3.5 w-3.5 shrink-0 ${w.id === workspace ? "text-ink-primary" : "opacity-0"}`} />
                <span className="min-w-0 flex-1 truncate">{w.label || w.id}</span>
                {w.id === activeWorkspaceId ? <span className="shrink-0 text-[10px] text-ink-muted">{tr("this chat")}</span> : null}
              </button>
            ))}
            <div className="my-1 border-t border-subtle" />
            {onNewWorkspace ? <button type="button" onClick={() => { setTab("overview"); onNewWorkspace(); }} className={`${pickRow} min-h-11`}><Plus className="h-3.5 w-3.5 shrink-0" />{tr("New workspace")}</button> : null}
            {onJoinWorkspace ? <button type="button" onClick={() => { setTab("overview"); onJoinWorkspace(); }} className={`${pickRow} min-h-11`}><UserPlus className="h-3.5 w-3.5 shrink-0" />{tr("Join workspace")}</button> : null}
          </div>
        ) : null}
        {tab === "overview" ? (
          <WorkspaceOverview instance={instance} workspace={row} hosts={hosts} session={session} unread={unread} onOpen={setTab} />
        ) : null}
        {settings && [...visitedTabs].some((s) => SETTINGS.has(s as WorkspacePanelSection)) ? (
          <div hidden={!SETTINGS.has(tab as WorkspacePanelSection)} className="h-full min-h-0 overflow-hidden" data-testid="workspace-pane-settings">
            <Suspense fallback={null}>
              <WorkspaceSettings {...settings} instance={instance} workspace={row} section={(SETTINGS.has(tab as WorkspacePanelSection) ? tab : lastSettings.current) as WorkspaceSection} />
            </Suspense>
          </div>
        ) : null}
        {(visitedTabs.has("changes") || tab === "changes") && (
          <div hidden={tab !== "changes"} className="h-full min-h-0 overflow-hidden" data-testid="workspace-pane-changes">
            <ChangesTab {...tabProps} active={tab === "changes"} openDetail={openDetail} notify={notify} />
          </div>
        )}
        {(visitedTabs.has("files") || tab === "files") && (
          <div hidden={tab !== "files"} className="h-full min-h-0 overflow-hidden" data-testid="workspace-pane-files">
            <FilesTab {...tabProps} active={tab === "files"} openDetail={openDetail} notify={notify} />
          </div>
        )}
        {(visitedTabs.has("bg") || tab === "bg") && (
          <div hidden={tab !== "bg"} className="h-full min-h-0 overflow-hidden" data-testid="workspace-pane-bg">
            <BgTab {...tabProps} active={tab === "bg"} openDetail={openDetail} notify={notify} />
          </div>
        )}
        {(visitedTabs.has("detail") || tab === "detail") && (
          <div hidden={tab !== "detail"} className="h-full min-h-0 overflow-hidden" data-testid="workspace-pane-detail">
            <DetailTab detail={detail} />
          </div>
        )}
      </div>
    </aside>
  );
}

function DetailTab({ detail }: { detail: WorkbenchDetail | null }) {
  if (!detail) return <div className="p-4 text-ink-dim">select a file or diff to inspect it here</div>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-subtle px-3 py-2">
        <div className="truncate text-[11px] font-semibold text-ink-primary" title={detail.title}>{detail.title}</div>
        {detail.truncated && <div className="text-[9px] uppercase tracking-wider text-amber-500">truncated</div>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {detail.diff ? (
          <div className="workbench-diff text-[12px]">
            <UnifiedDiffView patch={detail.diff} />
          </div>
        ) : (
          <pre className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink-secondary">{detail.body || "(empty)"}</pre>
        )}
      </div>
    </div>
  );
}
