import React from "react";
import { ChevronDown, Copy, Download, Minus, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PanelRight, Search, Settings, SlidersHorizontal, Square, WifiOff, X } from "lucide-react";
import { AdaptivePopover } from "./ui/AdaptivePopover";
import { BottomSheet } from "./ui/BottomSheet";
import type { HostBinding, HostRow } from "../hostPicker";
import { KlankerInstance, ProcessStatus } from "../types/klanker";
const HostPicker = React.lazy(() => import("./HostPicker").then((m) => ({ default: m.HostPicker })));
import { WorkspaceSwitcherMenu, type WorkspaceContextMenuProps } from "./WorkspaceSwitcherMenu";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { t as tr, useI18n } from "../i18n";
import type { ShellMode } from "../shellMode";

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
  /** Legacy compatibility prop retained for older shell tests; workspace switching lives in the sidebar footer. */
  onOpenWorkspace?: () => void;
  /** Legacy compatibility prop retained for older shell tests; no navigation chrome consumes it. */
  onOpenNav?: () => void;
  onOpenPalette: () => void;
  onToggleWorkbench: () => void;
  workbenchOpen?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  workspaceUnread?: number;
  pendingApprovals?: number;
  /** Host/provider pickers and turn controls moved out of the chat stream. */
  controls?: React.ReactNode;
  /** Workspace data/actions shared with the sidebar footer switcher. */
  workspaceMenu?: WorkspaceContextMenuProps;
  /** Mobile host-switch data behind the desktop host chip — the top bar
   *  gets a dedicated monitor button when a real choice exists. */
  mobileHost?: {
    rows: HostRow[];
    binding: HostBinding;
    switching: boolean;
    repoPinned?: boolean;
    note?: string | null;
    onSwitch: (deviceId: string) => void;
  } | null;
  /** Klanker identity and customization entry. */
  mainClientName?: string;
  mainClientActive?: boolean;
  onCustomizeMainClient?: () => void;
  /** Persona cube for the open chat. The shell owns the state. */
  personaMark?: React.ReactNode;
  /** Unified notification center trigger/popover. Kept distinct from the
   *  workspace handoff count and the approval count above. */
  notificationCenter?: React.ReactNode;
  /** Mobile-accessible transcript export/copy menu for the open chat. */
  exportMenu?: { disabled?: boolean; chatEmpty?: boolean; onExport: (format: "md" | "diagnostic", action: "download" | "copy") => void };
  shellMode?: ShellMode;
  onChangeShellMode?: (mode: ShellMode) => void;
  /** When provided, the mobile topbar workspace trigger opens the unified
   *  workspaces & chats sheet instead of the local workspace switcher. */
  onOpenMobileWorkspaces?: () => void;
}

type TauriWindow = {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isFullscreen?: () => Promise<boolean>;
  onResized?: (cb: () => void) => Promise<() => void>;
};

function tauriWindow(): TauriWindow | null {
  const w = window as unknown as { __TAURI__?: { window?: { getCurrentWindow?: () => TauriWindow } } };
  return w.__TAURI__?.window?.getCurrentWindow?.() ?? null;
}

export function isTauriMacDesktop(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!("__TAURI_INTERNALS__" in window)) return false;
  const platform = navigator.platform || "";
  const userAgent = navigator.userAgent || "";
  return /mac/i.test(platform) || /macintosh|mac os x/i.test(userAgent);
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
  "inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-subtle bg-transparent px-2 text-[11px] font-mono text-ink-secondary transition-colors hover:bg-hover hover:border-strong hover:text-ink-primary";

const ghostBtn =
  "inline-flex h-8 w-8 items-center justify-center rounded-md border border-transparent bg-transparent text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary";

const mobileIconBtn =
  "inline-flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary";

const sheetRow =
  "flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-45";

/** Shared export/copy action table — one source of truth for the desktop
 *  export popover and the mobile overflow sheet so labels, icons, order,
 *  and disabled wiring can never drift apart. */
const EXPORT_ACTIONS = [
  ["download", "md", "Save chat…", Download],
  ["download", "diagnostic", "Diagnostic export…", SlidersHorizontal],
  ["copy", "md", "Copy as Markdown", Copy],
] as const;

function SheetRow({
  icon,
  label,
  detail,
  onClick,
  expanded,
  disabled,
  testId,
}: {
  icon: React.ReactNode;
  label: string;
  detail?: string;
  onClick: () => void;
  expanded?: boolean;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-expanded={expanded} data-testid={testId} className={sheetRow}>
      <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-muted">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-ink-primary">{label}</span>
        {detail ? <span className="block truncate text-[10px] text-ink-dim">{detail}</span> : null}
      </span>
      {expanded !== undefined ? <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} /> : null}
    </button>
  );
}

/** Unified shell header (klanker#171). Mobile is a native four-target app
 *  bar; desktop keeps the dense command-row ergonomics unchanged. */
const HeaderBase: React.FC<HeaderProps> = ({
  activeInstance,
  selWs,
  workspaceLabel,
  selPersona,
  personaLabel,
  status,
  hubOffline = false,
  onOpenDevices,
  onOpenSettings,
  onOpenPalette,
  onToggleWorkbench,
  workbenchOpen = false,
  sidebarCollapsed = false,
  onToggleSidebar,
  pendingApprovals = 0,
  mainClientName,
  mainClientActive = false,
  onCustomizeMainClient,
  controls,
  workspaceMenu,
  mobileHost = null,
  personaMark,
  notificationCenter,
  exportMenu,
  shellMode,
  onChangeShellMode,
  onOpenMobileWorkspaces,
}) => {
  useI18n();
  const win = React.useMemo(() => tauriWindow(), []);
  const tauriMac = isTauriMacDesktop();
  const [macFullscreen, setMacFullscreen] = React.useState(false);

  React.useEffect(() => {
    if (!tauriMac) {
      setMacFullscreen(false);
      return;
    }
    let active = true;
    let unlistenResized: (() => void) | undefined;
    const queryFullscreen = () => {
      if (!win?.isFullscreen) return;
      void win.isFullscreen().then((fullscreen) => {
        if (active) setMacFullscreen(fullscreen);
      }).catch(() => undefined);
    };
    queryFullscreen();
    window.addEventListener("resize", queryFullscreen);
    if (win?.onResized) {
      void win.onResized(queryFullscreen).then((unlisten) => {
        if (active) unlistenResized = unlisten;
        else unlisten();
      }).catch(() => undefined);
    }
    return () => {
      active = false;
      window.removeEventListener("resize", queryFullscreen);
      unlistenResized?.();
    };
  }, [tauriMac, win]);

  const run = (fn: (w: TauriWindow) => Promise<void>) => () => {
    if (win) void fn(win).catch(() => undefined);
  };
  const label = statusLabel(status);
  // Degraded-only sync indicator: renders nothing while the relay link and
  // the workspace hub link are healthy (klanker#188 W15-06).
  const relayDown = linkDegraded(status);
  const degradedReasons: string[] = [];
  if (relayDown) degradedReasons.push(status?.detail ? `${tr(label)}: ${status.detail}` : tr(label));
  if (hubOffline) degradedReasons.push(tr("hub offline — synced members unreachable"));
  const degraded = Boolean(activeInstance) && degradedReasons.length > 0;
  const [exportOpen, setExportOpen] = React.useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [mobileWorkspaceOpen, setMobileWorkspaceOpen] = React.useState(false);
  const [mobileExportOpen, setMobileExportOpen] = React.useState(false);
  const { openMenu } = useContextMenu();

  const workspaceText = workspaceLabel || selWs || activeInstance?.name || "workspace";
  const klankerText = mainClientName || personaLabel || selPersona || "Klanker";
  const mobileAction = (fn: () => void) => () => {
    setMobileMenuOpen(false);
    fn();
  };
  // A one-row list (self only) carries no choice unless a repo pin makes
  // execution placement material — otherwise the button stays hidden.
  const showMobileHost = Boolean(mobileHost && (mobileHost.rows.length > 1 || mobileHost.repoPinned));
  // Desktop switching stays pinned to the sidebar footer; mobile reuses
  // the same menu data here because the footer is not part of the small-shell chrome.
  // Desktop surfaces the sidebar toggle in the identity menu; mobile chrome
  // has no sidebar, so the long-press menu would offer a dead action there.
  const identityMenuItems = (includeSidebarToggle: boolean): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [
      {
        id: "customize-klanker",
        label: tr("Customize Klanker"),
        icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
        disabled: !onCustomizeMainClient,
        onSelect: () => onCustomizeMainClient?.(),
      },
    ];
    if (includeSidebarToggle) {
      items.push({
        id: "toggle-sidebar",
        label: tr(sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"),
        icon: sidebarCollapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />,
        disabled: !onToggleSidebar,
        onSelect: () => onToggleSidebar?.(),
      });
    }
    return items;
  };
  const openIdentityMenuAt = (x: number, y: number) => {
    openMenu({ clientX: x, clientY: y, pointerType: "touch", preventDefault: () => {}, stopPropagation: () => {} }, identityMenuItems(false));
  };
  const bindIdentityLongPress = useLongPress<true>((_meta, point) => {
    openIdentityMenuAt(point.x, point.y);
  }, { ms: 450 });
  const identityLongPress = bindIdentityLongPress(true);
  const identityActiveDot = mainClientActive ? (
    <span aria-label={tr("background work active")} data-testid="herder-active-dot" className="absolute right-1 top-1 h-2 w-2 rounded-full bg-accent" />
  ) : null;
  const macTrafficInset = tauriMac && !macFullscreen;
  const topbarSidebarWidth = sidebarCollapsed ? (macTrafficInset ? 128 : 52) : 224;
  const topbarIdentityBorder = sidebarCollapsed && macTrafficInset ? "" : "border-r border-subtle";

  // One export/copy item renderer shared by the desktop popover and the
  // mobile overflow sheet — only the row chrome differs per variant.
  const renderExportItems = (variant: "desktop" | "mobile", onDone: () => void) => {
    if (!exportMenu) return null;
    return EXPORT_ACTIONS.map(([action, fmt, actionLabel, Icon]) => (
      <button
        key={`${variant}-${action}-${fmt}`}
        type="button"
        disabled={exportMenu.disabled || (fmt === "md" && !!exportMenu.chatEmpty)}
        onClick={() => {
          onDone();
          exportMenu.onExport(fmt, action);
        }}
        className={
          variant === "desktop"
            ? "flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left font-mono text-[11px] text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-40"
            : "flex min-h-[44px] w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
        }
      >
        <Icon className={variant === "desktop" ? "h-3.5 w-3.5" : "h-3.5 w-3.5 shrink-0"} />
        {tr(actionLabel)}
      </button>
    ));
  };

  const renderWorkspaceContext = () => {
    if (!workspaceMenu) {
      return (
        <span
          data-testid="workspace-context-label"
          className="flex min-h-[44px] min-w-0 items-center rounded-lg px-1 py-1"
        >
          <span className="min-w-0 truncate text-ink-secondary">{workspaceText}</span>
        </span>
      );
    }
    if (onOpenMobileWorkspaces) {
      return (
        <button
          type="button"
          onClick={onOpenMobileWorkspaces}
          aria-label={tr("Switch workspace")}
          data-testid="workspace-context-label"
          data-mobile-workspace-switcher="true"
          className="inline-flex min-h-[36px] max-w-[160px] items-center gap-1 rounded-md px-1.5 py-1 text-left text-[12px] font-medium transition-colors hover:bg-hover"
        >
          <span className="min-w-0 truncate text-ink-secondary">{workspaceText}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" aria-hidden="true" />
        </button>
      );
    }
    return (
      <AdaptivePopover
        open={mobileWorkspaceOpen}
        onOpenChange={setMobileWorkspaceOpen}
        title={tr("Switch workspace")}
        widthClass="w-64"
        trigger={
          <button
            type="button"
            aria-label={tr("Switch workspace")}
            data-testid="workspace-context-label"
            data-mobile-workspace-switcher="true"
            className="inline-flex min-h-[36px] max-w-[160px] items-center gap-1 rounded-md px-1.5 py-1 text-left text-[12px] font-medium transition-colors hover:bg-hover"
          >
            <span className="min-w-0 truncate text-ink-secondary">{workspaceText}</span>
            <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" aria-hidden="true" />
          </button>
        }
      >
        {({ close, isSheet }) => <WorkspaceSwitcherMenu {...workspaceMenu} onClose={close} touch={isSheet} />}
      </AdaptivePopover>
    );
  };

  return (
    <header data-tauri-drag-region className="app-header-shell shrink-0 select-none border-b border-subtle bg-main z-30">
      {/* Mobile native app bar: menu, context title, notifications, host
       *  switch (when a choice exists), overflow. */}
      <div
        className={`grid h-14 ${showMobileHost ? "grid-cols-[minmax(0,1fr)_auto_44px_44px]" : "grid-cols-[minmax(0,1fr)_auto_44px]"} items-center gap-1 ${macTrafficInset ? "pl-[76px] pr-2" : "px-2"} md:hidden`}
        data-tauri-drag-region
      >
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={onCustomizeMainClient}
            onContextMenu={(event) => openMenu(event, identityMenuItems(false))}
            {...identityLongPress}
            aria-label={tr("Customize Klanker")}
            data-testid="main-client-topbar-identity"
            className="flex min-h-[44px] min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-hover"
          >
            <span className="relative flex h-[26px] w-[26px] shrink-0 items-center justify-center">{personaMark}{identityActiveDot}</span>
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-semibold leading-5 text-ink-primary">{klankerText}</span>
            </span>
          </button>
          {renderWorkspaceContext()}
        </div>

        <div className="flex h-11 shrink-0 items-center justify-center gap-1" data-testid="mobile-notification-cluster">
          {pendingApprovals > 0 && (
            <span
              data-testid="mobile-pending-approvals"
              className="rounded-full border border-strong bg-accent px-1.5 py-0.5 font-mono text-[9px] text-accent-ink"
              title={tr("Pending approvals")}
            >
              {pendingApprovals}
            </span>
          )}
          {notificationCenter}
        </div>
        {showMobileHost && mobileHost ? (
          <div className="flex h-11 w-11 shrink-0 items-center justify-center">
            <React.Suspense fallback={null}>
              <HostPicker
                rows={mobileHost.rows}
                binding={mobileHost.binding}
                switching={mobileHost.switching}
                note={mobileHost.note}
                onSwitch={mobileHost.onSwitch}
                compact
              />
            </React.Suspense>
          </div>
        ) : null}
        <button
          type="button"
          onClick={() => setMobileMenuOpen(true)}
          className={mobileIconBtn}
          aria-label={tr("More actions")}
        >
          <MoreHorizontal className="h-5 w-5" />
        </button>
      </div>

      {/* Dense desktop command row (>=768px). Breadcrumb sits left so the
       *  workspace anchor stays visible when the controls squeeze the row —
       *  it truncates tail-first instead of colliding with pinned actions. */}
      <div className="hidden h-11 items-center gap-2 pl-0 pr-2 md:flex" data-tauri-drag-region data-testid="desktop-command-row">
        <div
          data-testid="topbar-identity-slot"
          data-tauri-drag-region
          style={{
            width: topbarSidebarWidth,
            minWidth: topbarSidebarWidth,
            maxWidth: topbarSidebarWidth,
            transition: "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), padding-left 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
          }}
          className={`box-border flex h-11 shrink-0 items-stretch ${topbarIdentityBorder} bg-main ${macTrafficInset ? "pl-[76px]" : "pl-0"}`}
        >
          <button
            type="button"
            onClick={() => onToggleSidebar?.()}
            onContextMenu={(event) => openMenu(event, identityMenuItems(true))}
            {...identityLongPress}
            title={tr(sidebarCollapsed ? "Expand sidebar (Ctrl/⌘ B)" : "Collapse sidebar (Ctrl/⌘ B)")}
            aria-label={tr(sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar")}
            data-testid="sidebar-collapse-toggle"
            className="flex h-11 min-w-0 flex-1 items-center outline-none transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong"
          >
            <span className="relative flex h-11 w-[52px] shrink-0 items-center justify-center">
              {personaMark}
              {identityActiveDot}
            </span>
            {!sidebarCollapsed ? (
              <span className="min-w-0 flex-1 truncate pr-2 text-left font-mono text-[12px] font-semibold text-ink-primary" data-testid="klanker-identity-name">
                {klankerText}
              </span>
            ) : null}
          </button>
        </div>
        <nav aria-label={tr("Current context")} className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden font-mono text-[11px]" data-tauri-drag-region>
          {!activeInstance ? <span className="text-ink-dim">{tr("no relay connected")}</span> : null}
        </nav>

        <div className="flex shrink-0 items-center gap-1">
          {pendingApprovals > 0 && (
            <span className="rounded-full border border-strong bg-accent px-1.5 py-0.5 font-mono text-[9px] text-accent-ink" title={tr("Pending approvals")}>
              {pendingApprovals}
            </span>
          )}
          {controls}
          {notificationCenter}
          {exportMenu ? (
            <AdaptivePopover
              open={exportOpen}
              onOpenChange={setExportOpen}
              title={tr("Chat export")}
              widthClass="w-56"
              trigger={
                <button type="button" aria-label={tr("Chat export menu")} title={tr("Export or copy chat")} disabled={exportMenu.disabled} className={iconBtn}>
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              }
            >
              {({ close }) => (
                <div className="py-1" data-testid="header-export-menu">
                  {renderExportItems("desktop", close)}
                </div>
              )}
            </AdaptivePopover>
          ) : null}
          <button type="button" onClick={onOpenPalette} aria-label={tr("Open command palette")} title={tr("Command palette (Ctrl/⌘ K)")} className={iconBtn}>
            <Search className="h-3.5 w-3.5" />
          </button>
          {degraded && (
            <button
              type="button"
              onClick={onOpenDevices}
              aria-label={tr("Connection degraded")}
              title={`${degradedReasons.join(" · ")} — ${tr("open Settings → Devices")}`}
              className={iconBtn}
            >
              <WifiOff className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleWorkbench}
            aria-label={tr("Toggle workbench")}
            aria-pressed={workbenchOpen}
            title={tr("Workbench (Ctrl/⌘ J)")}
            className={`${ghostBtn} ${workbenchOpen ? "border-subtle bg-elevated text-ink-primary" : ""}`}
          >
            <PanelRight className="h-3.5 w-3.5" />
          </button>
          <button type="button" onClick={onOpenSettings} aria-label={tr("App settings")} title={tr("App settings")} className={ghostBtn}>
            <Settings className="h-3.5 w-3.5" />
          </button>
          {win && !tauriMac && (
            <div className="hidden md:flex items-center">
              <div className="mx-1 h-4 w-px bg-hover" />
              <button onClick={run((w) => w.minimize())} aria-label={tr("Minimize")} className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-elevated hover:text-ink-primary">
                <Minus className="h-3 w-3" />
              </button>
              <button onClick={run((w) => w.toggleMaximize())} aria-label={tr("Maximize")} className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-elevated hover:text-ink-primary">
                <Square className="h-2.5 w-2.5" />
              </button>
              <button onClick={run((w) => w.close())} aria-label={tr("Close")} className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink-primary">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>

      <BottomSheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen} title={tr("More actions")}>
        <div className="px-2 pb-2" data-testid="mobile-overflow-menu">
          {onChangeShellMode ? (
            <div className="px-2 pb-2 pt-1">
              <div className="pb-1 text-[10px] uppercase tracking-wider text-ink-muted">{tr("Interface mode")}</div>
              <div role="tablist" aria-label={tr("Interface mode")} data-testid="mobile-shell-mode-switch" className="grid grid-cols-2 rounded-lg border border-subtle bg-main p-0.5 text-[12px]">
                {(["chat", "orchestrator"] as const).map((m) => {
                  const active = (shellMode ?? "chat") === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`mobile-shell-mode-${m}`}
                      onClick={() => {
                        onChangeShellMode(m);
                        setMobileMenuOpen(false);
                      }}
                      className={`min-h-[36px] rounded-md px-2 py-1 transition-colors ${active ? "bg-elevated text-ink-primary font-medium shadow-sm" : "text-ink-dim hover:text-ink-primary"}`}
                    >
                      {tr(m === "chat" ? "Chat" : "Orchestrator")}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">{tr("More actions")}</div>
          {degraded ? (
            <SheetRow
              icon={<WifiOff className="h-4 w-4" />}
              label={tr("Connection problem")}
              detail={degradedReasons.join(" · ")}
              onClick={mobileAction(() => onOpenDevices?.())}
              testId="mobile-action-devices"
            />
          ) : null}
          <SheetRow
            icon={<Search className="h-4 w-4" />}
            label={tr("Command palette / Search")}
            detail={tr("chats, actions, settings")}
            onClick={mobileAction(onOpenPalette)}
            testId="mobile-action-search"
          />
          {exportMenu && !exportMenu.disabled ? (
            <div>
              <SheetRow
                icon={<Download className="h-4 w-4" />}
                label={tr("Export chat")}
                detail={tr("download or copy transcript")}
                expanded={mobileExportOpen}
                onClick={() => setMobileExportOpen((v) => !v)}
                testId="mobile-action-export"
              />
              {mobileExportOpen ? (
                <div className="mx-2 mb-1 overflow-hidden rounded-lg border border-subtle bg-main">
                  {renderExportItems("mobile", () => setMobileMenuOpen(false))}
                </div>
              ) : null}
            </div>
          ) : null}
          <SheetRow
            icon={<PanelRight className="h-4 w-4" />}
            label={tr("Workbench")}
            detail={tr(workbenchOpen ? "currently open" : "changes, artifacts, traces")}
            onClick={mobileAction(onToggleWorkbench)}
            testId="mobile-action-workbench"
          />
          <SheetRow
            icon={<Settings className="h-4 w-4" />}
            label={tr("App settings")}
            detail={tr("providers, devices, notifications")}
            onClick={mobileAction(onOpenSettings)}
            testId="mobile-action-settings"
          />
        </div>
      </BottomSheet>
    </header>
  );
};

export const Header = React.memo(HeaderBase);
