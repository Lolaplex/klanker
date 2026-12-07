import React from "react";
import { Copy, Download, Map, Menu, Minus, MoreHorizontal, PanelRight, Search, Settings, Square, WifiOff, X } from "lucide-react";
import { AdaptivePopover } from "./ui/AdaptivePopover";
import { KlankerInstance, ProcessStatus } from "../types/klanker";
import { visibleWorkspaceLabel } from "../wsTree";

interface HeaderProps {
  activeInstance: KlankerInstance | null;
  selWs: string;
  workspaceLabel?: string;
  selPersona?: string;
  personaLabel?: string;
  chatTitle?: string;
  status?: ProcessStatus | null;
  /** Selected workspace's hub link dropped (klanker#188 W15-06) — same
   *  /v1/workspaces/<ws>/hosts payload the sidebar badges read. */
  hubOffline?: boolean;
  /** Open the devices surface (Settings → Devices) — wired to the degraded
   *  indicator's click. */
  onOpenDevices?: () => void;
  onOpenSettings: () => void;
  onOpenWorkspace: () => void;
  onOpenNav: () => void;
  onOpenPalette: () => void;
  onToggleWorkbench: () => void;
  workbenchOpen?: boolean;
  /** Workshop map toggle (docs/plans/klanker-workshop.md) — the home room. */
  onToggleWorkshop?: () => void;
  workshopOpen?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  workspaceUnread?: number;
  pendingApprovals?: number;
  /** Host/provider pickers and turn controls moved out of the chat stream. */
  controls?: React.ReactNode;
  /** Persona cube for the open chat. The shell owns the state. */
  personaMark?: React.ReactNode;
  /** Unified notification center trigger/popover. Kept distinct from the
   *  workspace handoff count and the approval count above. */
  notificationCenter?: React.ReactNode;
  /** Mobile-accessible transcript export/copy menu for the open chat. */
  exportMenu?: { disabled?: boolean; onExport: (format: "md" | "json", action: "download" | "copy") => void };
}

type TauriWindow = { minimize(): Promise<void>; toggleMaximize(): Promise<void>; close(): Promise<void> };

function tauriWindow(): TauriWindow | null {
  const w = window as unknown as { __TAURI__?: { window?: { getCurrentWindow?: () => TauriWindow } } };
  return w.__TAURI__?.window?.getCurrentWindow?.() ?? null;
}

function statusLabel(status: ProcessStatus | null | undefined): string {
  if (status?.state === "incompatible") return "incompatible relay";
  if (status?.detail === "unauthorized") return "auth";
  switch (status?.state) {
    case "running":
    case "not_owned":
      return "online";
    case "starting":
      return "starting";
    case "warming":
      return "warming";
    case "port_busy":
      return "port busy";
    default:
      return status?.state === "lost" ? "lost" : "offline";
  }
}

/** Inverse of the retired green "online" pill (klanker#188 W15-06): the
 *  link is healthy exactly when the pill would have glowed green. An
 *  unknown status (first poll still in flight) counts as healthy — the
 *  degraded indicator must never flash on boot. */
export function linkDegraded(status: ProcessStatus | null | undefined): boolean {
  if (!status) return false;
  if (status.state === "incompatible") return true;
  if (status.detail === "unauthorized") return true;
  if (status.state === "starting" || status.state === "warming") return false;
  return status.state !== "running" && status.state !== "not_owned";
}

const iconBtn =
  "inline-flex h-10 min-w-10 items-center justify-center gap-1 rounded-md border border-subtle bg-transparent px-2 text-[11px] font-mono text-ink-secondary transition-colors hover:bg-hover hover:border-strong hover:text-ink-primary md:h-8 md:min-w-8";

const ghostBtn =
  "inline-flex h-10 w-10 items-center justify-center rounded-md border border-transparent bg-transparent text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:w-8";

/** Unified 44px shell header (klanker#171): one navigation row, breadcrumb
 *  context in the center, chat/host controls and shell commands on the right. */
export const Header: React.FC<HeaderProps> = ({
  activeInstance,
  selWs,
  workspaceLabel,
  selPersona,
  personaLabel,
  chatTitle,
  status,
  hubOffline = false,
  onOpenDevices,
  onOpenSettings,
  onOpenWorkspace,
  onOpenNav,
  onOpenPalette,
  onToggleWorkbench,
  workbenchOpen = false,
  onToggleWorkshop,
  workshopOpen = false,
  workspaceUnread = 0,
  pendingApprovals = 0,
  controls,
  personaMark,
  notificationCenter,
  exportMenu,
}) => {
  const win = tauriWindow();
  const run = (fn: (w: TauriWindow) => Promise<void>) => () => {
    if (win) void fn(win).catch(() => undefined);
  };
  const label = statusLabel(status);
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || "");
  // Degraded-only sync indicator: renders nothing while the relay link and
  // the workspace hub link are healthy (klanker#188 W15-06).
  const relayDown = linkDegraded(status);
  const degradedReasons: string[] = [];
  if (relayDown) degradedReasons.push(status?.detail ? `${label}: ${status.detail}` : label);
  if (hubOffline) degradedReasons.push("hub offline — synced members unreachable");
  const degraded = Boolean(activeInstance) && degradedReasons.length > 0;
  const [exportOpen, setExportOpen] = React.useState(false);
  const workspaceCrumb = visibleWorkspaceLabel(selWs, workspaceLabel);

  return (
    <header
      data-tauri-drag-region
      className="h-11 shrink-0 select-none border-b border-subtle bg-main z-30 touch-none"
      style={{ height: "calc(2.75rem + env(safe-area-inset-top, 0px))" }}
    >
      <div className="grid h-11 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1 px-2 md:gap-2" data-tauri-drag-region>
        <div className="flex min-w-0 items-center gap-1">
          <button
            onClick={onOpenNav}
            className="md:hidden inline-flex h-10 w-10 items-center justify-center text-ink-secondary hover:text-ink-primary"
            aria-label="Open navigation"
          >
            <Menu className="w-4 h-4" />
          </button>
        </div>

        <nav aria-label="Current context" className="flex min-w-0 items-center justify-center gap-1 font-mono text-[11px]" data-tauri-drag-region>
          {activeInstance ? (
            <>
              {workspaceCrumb && (
                <button type="button" onClick={onOpenWorkspace} className="max-w-32 truncate rounded px-1 py-1 text-left font-semibold text-ink-primary hover:bg-hover" title="Workspace settings">
                  {workspaceCrumb}
                </button>
              )}
              {workspaceUnread > 0 && (
                <span className="rounded-full bg-accent px-1 text-[9px] text-accent-ink" aria-label={`${workspaceUnread} open handoffs`}>
                  {workspaceUnread}
                </span>
              )}
              {selPersona && (
                <>
                  {workspaceCrumb && <span className="text-ink-dim">/</span>}
                  <span className="inline-flex min-w-0 items-center gap-1">
                    {personaMark}
                    <span className="max-w-24 truncate text-ink-secondary">{personaLabel || selPersona}</span>
                  </span>
                </>
              )}
              {chatTitle && (
                <>
                  {(workspaceCrumb || selPersona) && <span className="hidden md:inline text-ink-dim">/</span>}
                  <span className="hidden md:inline max-w-64 truncate text-ink-dim">{chatTitle}</span>
                </>
              )}
            </>
          ) : (
            <span className="text-ink-dim">no relay connected</span>
          )}
        </nav>

        <div className="flex max-w-[48vw] items-center gap-1 overflow-x-auto no-scrollbar md:max-w-none">
          {pendingApprovals > 0 && (
            <span className="rounded-full border border-strong bg-accent px-1.5 py-0.5 font-mono text-[9px] text-accent-ink" title="Pending approvals">
              {pendingApprovals}
            </span>
          )}
          {controls}
          {notificationCenter}
          {exportMenu ? (
            <AdaptivePopover
              open={exportOpen}
              onOpenChange={setExportOpen}
              title="Chat export"
              widthClass="w-56"
              trigger={
                <button type="button" aria-label="Chat export menu" title="Export or copy chat" disabled={exportMenu.disabled} className={iconBtn}>
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              }
            >
              {({ close }) => (
                <div className="py-1" data-testid="header-export-menu">
                  {([
                    ["download", "md", "Export Markdown", Download],
                    ["download", "json", "Export JSON", Download],
                    ["copy", "md", "Copy as Markdown", Copy],
                    ["copy", "json", "Copy as JSON", Copy],
                  ] as const).map(([action, fmt, label, Icon]) => (
                    <button
                      key={`${action}-${fmt}`}
                      type="button"
                      disabled={exportMenu.disabled}
                      onClick={() => {
                        close();
                        exportMenu.onExport(fmt, action);
                      }}
                      className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left font-mono text-[11px] text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-40"
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </AdaptivePopover>
          ) : null}
          <button type="button" onClick={onOpenPalette} aria-label="Open command palette" title="Command palette (Ctrl/⌘ K)" className={iconBtn}>
            <Search className="h-3.5 w-3.5" />
            <kbd className="hidden lg:inline font-mono text-[10px] text-ink-dim">{isMac ? "⌘K" : "Ctrl K"}</kbd>
          </button>
          {degraded && (
            <button
              type="button"
              onClick={onOpenDevices}
              aria-label="Connection degraded"
              title={`${degradedReasons.join(" · ")} — open Settings → Devices`}
              className={iconBtn}
            >
              <WifiOff className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleWorkshop}
            aria-label="Toggle workshop map"
            aria-pressed={workshopOpen}
            title="Workshop (Ctrl/⌘ M)"
            className={`${ghostBtn} ${workshopOpen ? "border-subtle bg-elevated text-ink-primary" : ""}`}
          >
            <Map className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onToggleWorkbench}
            aria-label="Toggle workbench"
            aria-pressed={workbenchOpen}
            title="Workbench (Ctrl/⌘ J)"
            className={`${ghostBtn} ${workbenchOpen ? "border-subtle bg-elevated text-ink-primary" : ""}`}
          >
            <PanelRight className="h-3.5 w-3.5" />
          </button>
          <button type="button" onClick={onOpenSettings} aria-label="Settings" title="Settings" className={ghostBtn}>
            <Settings className="h-3.5 w-3.5" />
          </button>
          {win && (
            <div className="hidden md:flex items-center">
              <div className="mx-1 h-4 w-px bg-hover" />
              <button onClick={run((w) => w.minimize())} aria-label="Minimize" className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-elevated hover:text-ink-primary">
                <Minus className="h-3 w-3" />
              </button>
              <button onClick={run((w) => w.toggleMaximize())} aria-label="Maximize" className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-elevated hover:text-ink-primary">
                <Square className="h-2.5 w-2.5" />
              </button>
              <button onClick={run((w) => w.close())} aria-label="Close" className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink-primary">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
