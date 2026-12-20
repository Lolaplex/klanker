import React from "react";
import { AudioLines, Check, ChevronDown, Copy, Download, Map, Minus, Monitor, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PanelRight, Search, Settings, SlidersHorizontal, Square, WifiOff, X } from "lucide-react";
import { AdaptivePopover } from "./ui/AdaptivePopover";
import { BottomSheet } from "./ui/BottomSheet";
import { bindingText, type HostBinding, type HostRow } from "../hostPicker";
import { KlankerInstance, ProcessStatus } from "../types/klanker";
import type { RibbonEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/mounts";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";

export interface HeaderPluginEntry {
  entry: RibbonEntry;
  assetBase?: string;
}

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
  /** Workshop map toggle (docs/plans/klanker-workshop.md) — the home room. */
  onToggleWorkshop?: () => void;
  workshopOpen?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  workspaceUnread?: number;
  pendingApprovals?: number;
  /** Host/provider pickers and turn controls moved out of the chat stream. */
  controls?: React.ReactNode;
  /** Mobile host-switch data behind the desktop host chip — the top bar
   *  gets a dedicated monitor button when a real choice exists. */
  mobileHost?: {
    rows: HostRow[];
    binding: HostBinding;
    switching: boolean;
    repoPinned?: boolean;
    onSwitch: (deviceId: string) => void;
  } | null;
  /** Klanker identity and customization entry. */
  mainClientName?: string;
  mainClientActive?: boolean;
  onCustomizeMainClient?: () => void;
  onOpenLiveVoice?: () => void;
  /** Persona cube for the open chat. The shell owns the state. */
  personaMark?: React.ReactNode;
  /** Unified notification center trigger/popover. Kept distinct from the
   *  workspace handoff count and the approval count above. */
  notificationCenter?: React.ReactNode;
  /** Mobile-accessible transcript export/copy menu for the open chat. */
  exportMenu?: { disabled?: boolean; onExport: (format: "md" | "json", action: "download" | "copy") => void };
  /** Ordered plugin ribbon entries exposed through the mobile overflow sheet. */
  pluginEntries?: HeaderPluginEntry[];
  onPluginAction?: (entry: RibbonEntry) => void;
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
  "inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-subtle bg-transparent px-2 text-[11px] font-mono text-ink-secondary transition-colors hover:bg-hover hover:border-strong hover:text-ink-primary";

const ghostBtn =
  "inline-flex h-8 w-8 items-center justify-center rounded-md border border-transparent bg-transparent text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary";

const mobileIconBtn =
  "inline-flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary";

const sheetRow =
  "flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-45";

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
  onToggleWorkshop,
  workshopOpen = false,
  sidebarCollapsed = false,
  onToggleSidebar,
  pendingApprovals = 0,
  mainClientName,
  mainClientActive = false,
  onCustomizeMainClient,
  onOpenLiveVoice,
  controls,
  mobileHost = null,
  personaMark,
  notificationCenter,
  exportMenu,
  pluginEntries = [],
  onPluginAction,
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
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [mobileHostPickerOpen, setMobileHostPickerOpen] = React.useState(false);
  const [mobileExportOpen, setMobileExportOpen] = React.useState(false);
  const { openMenu } = useContextMenu();

  const workspaceText = workspaceLabel || selWs || activeInstance?.name || "workspace";
  const klankerText = mainClientName || personaLabel || selPersona || "Klanker";
  const hostText = mobileHost?.binding.label || "";
  const mobileMeta = hostText ? `${workspaceText} · ${hostText}` : workspaceText;
  const mobileAction = (fn: () => void) => () => {
    setMobileMenuOpen(false);
    fn();
  };
  const hostSwitchLocked = mobileHost?.binding.kind === "locked" || mobileHost?.switching;
  // A one-row list (self only) carries no choice unless a repo pin makes
  // execution placement material — otherwise the button stays hidden.
  const showMobileHost = Boolean(mobileHost && (mobileHost.rows.length > 1 || mobileHost.repoPinned));
  // Workspace switching has exactly one home: the picker pinned to the
  // bottom of the sidebar. The topbar keeps the current workspace as passive
  // context so the control can never duplicate that picker.
  const identityMenuItems = (): ContextMenuItem[] => [
    {
      id: "customize-klanker",
      label: "Customize Klanker",
      icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
      disabled: !onCustomizeMainClient,
      onSelect: () => onCustomizeMainClient?.(),
    },
    {
      id: "toggle-sidebar",
      label: sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
      icon: sidebarCollapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />,
      disabled: !onToggleSidebar,
      onSelect: () => onToggleSidebar?.(),
    },
  ];
  const openIdentityMenuAt = (x: number, y: number) => {
    openMenu({ clientX: x, clientY: y, pointerType: "touch", preventDefault: () => {}, stopPropagation: () => {} }, identityMenuItems());
  };
  const bindIdentityLongPress = useLongPress<true>((_meta, point) => {
    openIdentityMenuAt(point.x, point.y);
  }, { ms: 450 });
  const identityLongPress = bindIdentityLongPress(true);
  const identityActiveDot = mainClientActive ? (
    <span aria-label="background work active" data-testid="herder-active-dot" className="absolute right-1 top-1 h-2 w-2 rounded-full bg-accent" />
  ) : null;
  const topbarSidebarWidth = sidebarCollapsed ? 52 : 224;

  const renderWorkspaceContext = () => (
    <span
      data-testid="workspace-context-label"
      className="flex min-h-[44px] min-w-0 items-center rounded-lg px-1 py-1"
    >
      <span className="min-w-0 truncate text-ink-secondary">{mobileMeta}</span>
    </span>
  );

  return (
    <header data-tauri-drag-region className="app-header-shell shrink-0 select-none border-b border-subtle bg-main z-30">
      {/* Mobile native app bar: menu, context title, notifications, host
       *  switch (when a choice exists), overflow. */}
      <div
        className={`grid h-14 ${showMobileHost ? "grid-cols-[minmax(0,1fr)_44px_44px_44px_44px]" : "grid-cols-[minmax(0,1fr)_44px_44px_44px]"} items-center gap-1 px-2 md:hidden`}
        data-tauri-drag-region
      >
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={onCustomizeMainClient}
            onContextMenu={(event) => openMenu(event, identityMenuItems())}
            {...identityLongPress}
            aria-label="Customize Klanker"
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

        <button
          type="button"
          onClick={onOpenLiveVoice}
          className={mobileIconBtn}
          aria-label="Open live voice"
          data-testid="topbar-live-voice"
        >
          <AudioLines className="h-5 w-5" />
        </button>
        <div className="flex h-11 w-11 items-center justify-center">{notificationCenter}</div>
        {showMobileHost && mobileHost ? (
          <AdaptivePopover
            open={mobileHostPickerOpen}
            onOpenChange={setMobileHostPickerOpen}
            title="Switch host"
            widthClass="w-64"
            trigger={
              <button
                type="button"
                aria-label="Switch host"
                title={bindingText(mobileHost.binding)}
                className={mobileIconBtn}
              >
                <Monitor className="h-5 w-5" />
              </button>
            }
          >
            {({ close }) => (
              <div className="px-2 pb-2" data-testid="mobile-host-menu">
                <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">
                  chat host · {bindingText(mobileHost.binding)}
                </div>
                {mobileHost.rows.map((row) => {
                  const selected = mobileHost.binding.kind !== "unbound" && row.deviceId === mobileHost.binding.host;
                  return (
                    <button
                      key={row.deviceId}
                      type="button"
                      disabled={hostSwitchLocked || selected}
                      onClick={() => {
                        close();
                        mobileHost.onSwitch(row.deviceId);
                      }}
                      aria-label={`Switch host to ${row.label}`}
                      className="flex min-h-[44px] w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-45"
                    >
                      <span className="flex w-4 shrink-0 justify-center">{selected ? <Check className="h-3.5 w-3.5" /> : null}</span>
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${row.online ? "bg-accent" : "bg-hover"}`} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{row.label}</span>
                      <span className="shrink-0 text-[9px] uppercase tracking-wider text-ink-dim">
                        {row.self ? "self" : row.online ? row.role : "offline"}{row.leased ? " · run" : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </AdaptivePopover>
        ) : null}
        <button
          type="button"
          onClick={() => setMobileMenuOpen(true)}
          className={mobileIconBtn}
          aria-label="More actions"
        >
          <MoreHorizontal className="h-5 w-5" />
        </button>
      </div>

      {/* Dense desktop command row (>=768px). Breadcrumb sits left so the
       *  workspace anchor stays visible when the controls squeeze the row —
       *  it truncates tail-first instead of colliding with pinned actions. */}
      <div className="hidden h-11 items-center gap-2 pl-0 pr-2 md:flex" data-tauri-drag-region>
        <div
          data-testid="topbar-identity-slot"
          style={{
            width: topbarSidebarWidth,
            minWidth: topbarSidebarWidth,
            maxWidth: topbarSidebarWidth,
            transition: "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
          }}
          className="flex h-11 shrink-0 items-stretch border-r border-subtle bg-main"
        >
          <button
            type="button"
            onClick={() => onToggleSidebar?.()}
            onContextMenu={(event) => openMenu(event, identityMenuItems())}
            {...identityLongPress}
            title={sidebarCollapsed ? "Expand sidebar (Ctrl/⌘ B)" : "Collapse sidebar (Ctrl/⌘ B)"}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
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
        <nav aria-label="Current context" className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden font-mono text-[11px]" data-tauri-drag-region>
          {!activeInstance ? <span className="text-ink-dim">no relay connected</span> : null}
        </nav>

        <div className="flex shrink-0 items-center gap-1">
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
          <button
            type="button"
            onClick={onOpenLiveVoice}
            aria-label="Open live voice"
            title="Live voice"
            data-testid="topbar-live-voice-desktop"
            className={iconBtn}
          >
            <AudioLines className="h-3.5 w-3.5" />
          </button>
          <button type="button" onClick={onOpenPalette} aria-label="Open command palette" title="Command palette (Ctrl/⌘ K)" className={iconBtn}>
            <Search className="h-3.5 w-3.5" />
            <kbd className="hidden lg:inline whitespace-nowrap font-mono text-[10px] text-ink-dim">{isMac ? "⌘K" : "Ctrl K"}</kbd>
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

      <BottomSheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen} title="More actions">
        <div className="px-2 pb-2" data-testid="mobile-overflow-menu">
          <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">More actions</div>
          {degraded ? (
            <SheetRow
              icon={<WifiOff className="h-4 w-4" />}
              label="Connection problem"
              detail={degradedReasons.join(" · ")}
              onClick={mobileAction(() => onOpenDevices?.())}
              testId="mobile-action-devices"
            />
          ) : null}
          <SheetRow
            icon={<AudioLines className="h-4 w-4" />}
            label="Live voice"
            detail="voice overlay for Klanker"
            onClick={mobileAction(() => onOpenLiveVoice?.())}
            testId="mobile-action-live-voice"
          />
          <SheetRow
            icon={<Search className="h-4 w-4" />}
            label="Command palette / Search"
            detail="chats, actions, settings"
            onClick={mobileAction(onOpenPalette)}
            testId="mobile-action-search"
          />
          {exportMenu && !exportMenu.disabled ? (
            <div>
              <SheetRow
                icon={<Download className="h-4 w-4" />}
                label="Export chat"
                detail="download or copy transcript"
                expanded={mobileExportOpen}
                onClick={() => setMobileExportOpen((v) => !v)}
                testId="mobile-action-export"
              />
              {mobileExportOpen ? (
                <div className="mx-2 mb-1 overflow-hidden rounded-lg border border-subtle bg-main">
                  {([
                    ["download", "md", "Export Markdown", Download],
                    ["download", "json", "Export JSON", Download],
                    ["copy", "md", "Copy as Markdown", Copy],
                    ["copy", "json", "Copy as JSON", Copy],
                  ] as const).map(([action, fmt, rowLabel, Icon]) => (
                    <button
                      key={`mobile-${action}-${fmt}`}
                      type="button"
                      onClick={mobileAction(() => exportMenu.onExport(fmt, action))}
                      className="flex min-h-[44px] w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      {rowLabel}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <SheetRow
            icon={<Map className="h-4 w-4" />}
            label="Workshop map"
            detail={workshopOpen ? "currently open" : "rooms and workspaces"}
            onClick={mobileAction(() => onToggleWorkshop?.())}
            testId="mobile-action-workshop"
          />
          <SheetRow
            icon={<PanelRight className="h-4 w-4" />}
            label="Workbench"
            detail={workbenchOpen ? "currently open" : "changes, artifacts, traces"}
            onClick={mobileAction(onToggleWorkbench)}
            testId="mobile-action-workbench"
          />
          <SheetRow
            icon={<Settings className="h-4 w-4" />}
            label="Settings"
            detail="providers, devices, notifications"
            onClick={mobileAction(onOpenSettings)}
            testId="mobile-action-settings"
          />
          {pluginEntries.length ? (
            <div data-testid="mobile-plugin-section">
              <div className="px-3 pb-1 pt-3 text-[10px] uppercase tracking-wider text-ink-muted">Apps &amp; Plugins</div>
              {pluginEntries.map(({ entry, assetBase }) => (
                <SheetRow
                  key={entry.key}
                  icon={<RibbonGlyph icon={entry.icon} assetBase={assetBase} />}
                  label={entry.label}
                  detail={entry.pluginId}
                  onClick={mobileAction(() => onPluginAction?.(entry))}
                  testId={`mobile-plugin-${entry.key}`}
                />
              ))}
            </div>
          ) : null}
        </div>
      </BottomSheet>
    </header>
  );
};

export const Header = React.memo(HeaderBase);
