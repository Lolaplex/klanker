import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";

const NotificationSettings = lazy(() => import("./NotificationSettings").then((m) => ({ default: m.NotificationSettings })));
const OnboardingWizard = lazy(() => import("./OnboardingWizard").then((m) => ({ default: m.OnboardingWizard })));
const DevicesSyncTab = lazy(() => import("./DevicesSyncTab").then((m) => ({ default: m.DevicesSyncTab })));
import { DesktopSettings, KlankerInstance, WorkspaceRow } from "../types/klanker";
import { api, caps, MANAGEMENT_REQUEST_TIMEOUT_MS } from "../services/api";
import { swrKey, useSWR, writeSWR } from "../services/swrCache";
import {
  devicesHostInfoKey,
  devicesHubDevicesKey,
  devicesHubLeasesKey,
  devicesHubLinksKey,
  devicesOwnerFleetKey,
  devicesWorkspacesKey,
  fetchSWR,
  prefetchSWR,
  profileMemberKey,
  profileMemoryIndexKey,
  profileUserKey,
  syncStatusKey,
} from "../hooks/useSWR";
import { providerCatalogKey, providerRowsKey } from "../services/sessionCache";
import { getQuickAskConfig, quickAskShortcutFormatError, setQuickAskConfig, type QuickAskConfig } from "../services/desktopApi";
import { ThemeSwitcher } from "./ui/ThemeSwitcher";
import { LanguageSwitcher } from "./ui/LanguageSwitcher";
import { useI18n } from "../i18n";
import { useShellMode } from "../shellMode";
import { readAlwaysShowTelemetry, writeAlwaysShowTelemetry } from "../telemetryPref";
import { UpdaterSection } from "./UpdaterSection";
import { ProvidersPanel } from "./ProvidersPanel";
import { ArchivePanel } from "./ArchivePanel";
import { UserProfileSettings } from "./UserProfileSettings";
import { Dialog } from "./ui/Dialog";
import { Tabs } from "./ui/Tabs";
import { Switch } from "./ui/Switch";

interface SettingsPanelProps {
  settings: DesktopSettings;
  instance?: KlankerInstance | null;
  workspace?: string;
  workspaceLabel?: string;
  persona?: string;
  onWorkspaceRestored?: () => void;
  onPersonaRestored?: (workspace: string) => void;
  /** Browser read-aloud (speechSynthesis) — lives here, not the topbar
   *  (klanker#160 U05). */
  voiceEnabled?: boolean;
  onToggleVoice?: () => void;
  devicesInstance?: KlankerInstance | null;
  onDevicesChanged?: () => void;
  /** Workspace rows used for per-device exclusion controls. */
  workspaces?: WorkspaceRow[];
  /** Open directly on a tab (the degraded header indicator deep-links to
   *  the devices tab). */
  initialTab?: SettingsTab;
  onClose: () => void;
  onSave: (settings: DesktopSettings) => void | Promise<void>;
  /** Open the first-launch steps again. The host record is the source. */
  onRestartStart?: () => void;
  onProvidersChanged?: () => void;
  /** Reflect a successful Main-Klanker rename in the surrounding shell. */
  onMainClientNamed?: (name: string) => void;
  /** First-launch handoff note pinned above the settings sections. */
  onboardingHint?: string | null;
}

export type SettingsTab = "providers" | "profile" | "host" | "devices" | "archive" | "notifications";

type Tab = SettingsTab;

const SETTINGS_LAST_TAB_KEY = "klanker.settings.lastTab";
const SETTINGS_TABS: readonly SettingsTab[] = ["notifications", "host", "profile", "devices", "providers", "archive"];

function readLastSettingsTab(): SettingsTab | null {
  try {
    const raw = localStorage.getItem(SETTINGS_LAST_TAB_KEY);
    return raw && SETTINGS_TABS.includes(raw as SettingsTab) ? (raw as SettingsTab) : null;
  } catch {
    return null;
  }
}

function writeLastSettingsTab(tab: SettingsTab): void {
  try {
    localStorage.setItem(SETTINGS_LAST_TAB_KEY, tab);
  } catch {}
}

const managementOptions = { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS };

/** Settings organized by object ownership: providers/agents, account security,
 *  devices/replication, this host/desktop, preferences/notifications, archive.
 *  Device transport/hub visibility lives directly in the primary Devices tab. */
export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  settings,
  instance,
  workspace,
  workspaceLabel,
  persona,
  onWorkspaceRestored,
  onPersonaRestored,
  voiceEnabled,
  onToggleVoice,
  devicesInstance,
  onDevicesChanged,
  workspaces,
  initialTab,
  onClose,
  onSave,
  onRestartStart,
  onProvidersChanged,
  onMainClientNamed,
  onboardingHint = null,
}) => {
  const { t } = useI18n();
  const { mode: interfaceMode, setMode: setInterfaceMode } = useShellMode();
  const [tab, setTab] = useState<Tab>(() => initialTab ?? readLastSettingsTab() ?? "notifications");
  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    writeLastSettingsTab(next);
  }, []);
  // A deep-link landing while the dialog is already open (palette → "Open
  // devices and presence") never remounts — follow the prop instead.
  useEffect(() => {
    if (initialTab) selectTab(initialTab);
  }, [initialTab, selectTab]);
  const [draft, setDraft] = useState<DesktopSettings>({ ...settings });
  const hostInfoKey = swrKey("local", "host-info");
  const hostInfoSwr = useSWR(hostInfoKey, () => api.fetchHostInfo(), { ttlMs: 30_000, persist: "session" });
  const [hostLabel, setHostLabel] = useState<string | null>(() => hostInfoSwr.data?.host_label || null);
  const [hostLabelDraft, setHostLabelDraft] = useState(() => hostInfoSwr.data?.host_label || "");
  const [hostNote, setHostNote] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [alwaysTelemetry, setAlwaysTelemetry] = useState(readAlwaysShowTelemetry);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [quickAsk, setQuickAsk] = useState<QuickAskConfig>({ enabled: true, shortcut: "Alt+Space" });
  const [quickAskShortcut, setQuickAskShortcut] = useState("Alt+Space");
  const [quickAskBusy, setQuickAskBusy] = useState(false);
  const [quickAskError, setQuickAskError] = useState<string | null>(null);
  const quickAskShortcutInputRef = useRef<HTMLInputElement | null>(null);
  const [relayRestartBusy, setRelayRestartBusy] = useState(false);
  const [relayRestartNote, setRelayRestartNote] = useState<string | null>(null);
  const [relayStopBusy, setRelayStopBusy] = useState(false);
  const [relayStopNote, setRelayStopNote] = useState<string | null>(null);
  const desktop = typeof window !== "undefined" && ("__TAURI__" in window || "__TAURI_INTERNALS__" in window);
  const deviceMgmtInstance = devicesInstance ?? instance ?? null;
  const deviceMgmtWorkspaces = deviceMgmtInstance && instance && deviceMgmtInstance.id === instance.id ? workspaces : undefined;

  // Warm peer settings lanes as soon as the dialog opens. The calls share
  // the same SWR keys as the tab components, so tab switches paint the warm
  // memory snapshot synchronously while freshness revalidation stays in the
  // background.
  useEffect(() => {
    if (!instance) return;
    const userKey = profileUserKey(instance.id);
    const userFetcher = () => api.fetchUserProfile(instance, "", managementOptions);
    prefetchSWR(userKey, userFetcher, { ttlMs: 30_000, persist: "session" });
    prefetchSWR(
      profileMemoryIndexKey(instance.id),
      async () => {
        const user = await fetchSWR(userKey, userFetcher, { ttlMs: 30_000, persist: "session" });
        return api.listUserMemory(instance, user.id, "", managementOptions);
      },
      { ttlMs: 30_000, persist: "session" },
    );
    const ws = (workspace || instance.workspace || "default").trim() || "default";
    prefetchSWR(
      profileMemberKey(instance.id, ws, "self"),
      () => api.fetchMemberProfile(instance, ws, "self", managementOptions),
      { ttlMs: 30_000, persist: "session" },
    );
    prefetchSWR(providerRowsKey(instance.id), () => api.listProviders(instance), { ttlMs: 60_000, persist: "session" });
    prefetchSWR(providerCatalogKey(instance.id), () => api.listProviderAgents(instance), { ttlMs: 300_000, persist: "local" });

    const devicesInst = deviceMgmtInstance;
    if (!devicesInst) return;
    prefetchSWR(devicesOwnerFleetKey(devicesInst.id), () => api.listOwnerDeviceFleet(devicesInst, managementOptions), { ttlMs: 15_000, persist: "session" });
    prefetchSWR(devicesHubLinksKey(devicesInst.id), () => api.fetchHubLinksState(devicesInst, managementOptions), { ttlMs: 15_000, persist: "session" });
    prefetchSWR(devicesHubDevicesKey(devicesInst.id), () => api.fetchHubDevices(devicesInst, managementOptions), { ttlMs: 15_000, persist: "session" });
    prefetchSWR(devicesHubLeasesKey(devicesInst.id), () => api.fetchHubLeases(devicesInst, managementOptions), { ttlMs: 10_000, persist: "session" });
    prefetchSWR(devicesHostInfoKey(devicesInst.id), () => api.fetchHostInfo(devicesInst, managementOptions), { ttlMs: 60_000, persist: "session" });
    prefetchSWR(syncStatusKey(devicesInst.id), () => api.fetchSyncStatus(devicesInst, managementOptions), { ttlMs: 10_000, persist: "session" });
    if (!deviceMgmtWorkspaces) {
      prefetchSWR(devicesWorkspacesKey(devicesInst.id), () => api.listWorkspaces(devicesInst, managementOptions), { ttlMs: 60_000, persist: "session" });
    }
  }, [instance, deviceMgmtInstance, deviceMgmtWorkspaces, workspace]);

  // Desktop truth wins over the stored flag (user may have toggled the OS
  // setting outside the app). Hydrate once per open.
  useEffect(() => {
    if (!desktop) return;
    void api.autostartIsEnabled().then((on) => {
      setDraft((d) => (d.autostart === on ? d : { ...d, autostart: on }));
    });
    void getQuickAskConfig()
      .then((cfg) => {
        setQuickAsk(cfg);
        setQuickAskShortcut(cfg.shortcut);
      })
      .catch((e) => setQuickAskError(e instanceof Error ? e.message : String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // This host's friendly name (U01 GET /v1/host contract).
  useEffect(() => {
    const info = hostInfoSwr.data;
    if (!info) return;
    setHostLabel((cur) => cur ?? (info.host_label || ""));
    setHostLabelDraft((cur) => cur || info.host_label || "");
  }, [hostInfoSwr.data]);

  // Save is wired to exactly what this panel owns: host_label (PATCH
  // /v1/host) plus the desktop settings draft (autostart/hub_mode).
  const saveQuickAsk = async (enabled = quickAsk.enabled, shortcut = quickAskShortcut) => {
    if (quickAskBusy) return;
    const formatError = quickAskShortcutFormatError(shortcut);
    if (formatError) {
      setQuickAskError(formatError);
      return;
    }
    setQuickAskBusy(true);
    setQuickAskError(null);
    try {
      const next = await setQuickAskConfig(enabled, shortcut.trim());
      setQuickAsk(next);
      setQuickAskShortcut(next.shortcut);
    } catch (e) {
      setQuickAskError(e instanceof Error ? e.message : String(e));
    } finally {
      setQuickAskBusy(false);
    }
  };

  const quickAskRegistrationError = quickAsk.registration_error?.trim() ? quickAsk.registration_error.trim() : null;
  const quickAskConflict = quickAsk.enabled && (Boolean(quickAskRegistrationError) || quickAsk.registered === false);
  const quickAskActive = quickAsk.enabled && quickAsk.registered === true && !quickAskRegistrationError;
  const quickAskConflictReason = quickAskRegistrationError
    ? quickAskRegistrationError.replace(/^register global shortcut [^:]+:\s*/, "")
    : `${quickAsk.shortcut} is not registered`;
  const focusQuickAskShortcut = () => {
    const input = quickAskShortcutInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  };

  const restartLocalRelay = async () => {
    if (relayRestartBusy) return;
    setRelayRestartBusy(true);
    setRelayRestartNote(null);
    try {
      await api.serveRestart(draft.hub_mode);
      setRelayRestartNote("local relay restarted");
    } catch (e) {
      setRelayRestartNote(`restart failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      setRelayRestartBusy(false);
    }
  };

  const stopLocalRelay = async () => {
    if (relayStopBusy) return;
    setRelayStopBusy(true);
    setRelayStopNote(null);
    try {
      await api.serveStop();
      setRelayStopNote("local relay stopped — it stays off until started again");
    } catch (e) {
      setRelayStopNote(`stop failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      setRelayStopBusy(false);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setHostNote(null);
    setSaveNote(null);
    const nextLabel = hostLabelDraft.trim();
    if (nextLabel && nextLabel !== (hostLabel || "")) {
      try {
        const info = await api.setHostLabel(nextLabel);
        writeSWR(hostInfoKey, info, { persist: "session" });
        setHostLabel(info.host_label || nextLabel);
      } catch (e) {
        setHostNote(`host name: ${e instanceof Error ? e.message : e}`);
        return;
      }
    }
    try {
      await onSave({ ...draft, workspace: draft.workspace.trim() });
      setSaveNote(t("savedClose"));
    } catch (e) {
      setHostNote(e instanceof Error ? e.message : String(e));
      return;
    }
  };

  const translatedTabs: { value: Tab; label: string }[] = [
    { value: "notifications", label: t("tabNotifications") },
    { value: "host", label: t("tabHost") },
    { value: "profile", label: t("tabProfile") },
    { value: "devices", label: t("tabDevices") },
    { value: "providers", label: t("tabProviders") },
    { value: "archive", label: t("tabArchive") },
  ];

  return (
    <Dialog open onClose={onClose} title={t("settingsTitle")} wide fixedHeight mobileFullScreen>
        {onboardingHint ? (
          <div className="bg-elevated border-b border-subtle px-4 py-2 flex items-center justify-between gap-2 text-[11px]" data-testid="settings-onboarding-hint">
            <span className="min-w-0 text-ink-secondary">{onboardingHint}</span>
            <button
              type="button"
              onClick={onClose}
              className="shrink-0 rounded-md border border-subtle bg-surface px-2.5 py-1 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary"
            >
              {t("Continue to Klanker")}
            </button>
          </div>
        ) : null}
        <Tabs
          value={tab}
          onValueChange={(v) => selectTab(v as typeof tab)}
          ariaLabel={t("settingsSectionsAria")}
          tabs={translatedTabs}
        />

        {tab === "providers" && (
          instance ? (
            <ProvidersPanel instance={instance} onChanged={onProvidersChanged} />
          ) : (
            <p className="p-4 text-[10px] text-ink-dim">{t("noInstanceSelected")}</p>
          )
        )}

        {tab === "profile" && (
          instance ? (
            <UserProfileSettings instance={instance} workspace={workspace} workspaceLabel={workspaceLabel} />
          ) : (
            <p className="p-4 text-[10px] text-ink-dim">{t("noInstanceSelected")}</p>
          )
        )}

        {tab === "host" && (
          <form onSubmit={save} className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-4">
            <UpdaterSection />
            <div className="border border-subtle rounded-md p-3" data-testid="app-language-card">
              <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{t("languageTitle")}</div>
              <LanguageSwitcher />
              <p className="text-[10px] text-ink-dim mt-1">{t("languageBlurb")}</p>
            </div>
            <div className="border border-subtle rounded-md p-3">
              <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{t("thisDeviceTitle")}</div>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-wider text-ink-dim">{t("hostNameLabel")}</span>
                <input
                  value={hostLabelDraft}
                  onChange={(e) => setHostLabelDraft(e.target.value)}
                  placeholder={t("hostNamePlaceholder")}
                  className="w-full bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-ink-primary outline-none"
                />
              </label>
              {hostNote && <p className="text-[10px] text-red-400 mt-1">{hostNote}</p>}
            </div>

            <details open className="border border-subtle rounded-md p-3" data-testid="settings-desktop-advanced">
              <summary className="text-[10px] text-ink-muted uppercase tracking-wider cursor-pointer select-none">{t("desktopAdvancedSummary")}</summary>
              <div className="pt-3 space-y-4">
            {onRestartStart && (
              <div>
                <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{t("startTitle")}</div>
                <button
                  type="button"
                  onClick={() => onRestartStart()}
                  className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                >
                  {t("showStartSteps")}
                </button>
                <p className="text-[10px] text-ink-dim mt-1">{t("showStartStepsBlurb")}</p>
              </div>
            )}

            <div>
              <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{t("capabilitySetupTitle")}</div>
              <button
                type="button"
                onClick={() => setWizardOpen(true)}
                data-testid="open-capability-wizard"
                className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
              >
                {t("openCapabilityWizard")}
              </button>
              <p className="text-[10px] text-ink-dim mt-1">{t("openCapabilityWizardBlurb")}</p>
              {wizardOpen && (
                <Suspense fallback={null}>
                  <OnboardingWizard open={wizardOpen} instance={instance} onClose={() => setWizardOpen(false)} onLaunch={(state) => { onMainClientNamed?.(state.herderName); setWizardOpen(false); }} />
                </Suspense>
              )}
            </div>

            {desktop && (
              <div>
                <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{t("desktopTitle")}</div>
                <div className="space-y-1">
                  <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                    <Switch checked={draft.autostart} onCheckedChange={(v) => setDraft({ ...draft, autostart: v })} ariaLabel={t("launchOnLogin")} />
                    {t("launchOnLogin")}
                  </label>
                  <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                    <Switch checked={!!draft.hub_mode} onCheckedChange={(v) => setDraft({ ...draft, hub_mode: v })} ariaLabel={t("hubModeLabel")} />
                    {t("hubModeLabel")}
                  </label>
                  <p className="text-[10px] text-ink-dim">
                    {t("hubModeBlurb")}
                  </p>
                  {(desktop || caps.spawn) ? (
                    <div className="pt-1 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void restartLocalRelay()}
                        disabled={relayRestartBusy || relayStopBusy}
                        className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
                      >
                        {relayRestartBusy ? t("restarting") : t("restartLocalRelay")}
                      </button>
                      <button
                        type="button"
                        data-testid="settings-stop-serve"
                        onClick={() => void stopLocalRelay()}
                        disabled={relayStopBusy || relayRestartBusy}
                        className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
                      >
                        {relayStopBusy ? t("stopping") : t("stopServe")}
                      </button>
                      {relayRestartNote ? <p className="w-full pt-1 text-[10px] text-ink-dim">{relayRestartNote}</p> : null}
                      {relayStopNote ? <p className="w-full pt-1 text-[10px] text-ink-dim">{relayStopNote}</p> : null}
                    </div>
                  ) : null}
                </div>
                <div className="mt-2 space-y-2 border-t border-subtle pt-2">
                  <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                    <Switch
                      checked={quickAsk.enabled}
                      onCheckedChange={(v) => void saveQuickAsk(v, quickAsk.shortcut)}
                      ariaLabel={t("quickAskOverlay")}
                      disabled={quickAskBusy}
                    />
                    {t("quickAskOverlay")}
                  </label>
                  <div className="space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-ink-dim">{t("globalHotkey")}</div>
                    <div className="flex items-center gap-2">
                      <input
                        ref={quickAskShortcutInputRef}
                        value={quickAskShortcut}
                        onChange={(e) => setQuickAskShortcut(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void saveQuickAsk();
                          }
                        }}
                        placeholder="Alt+Space"
                        aria-label="Quick-Ask global hotkey"
                        className="w-44 bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-[11px] text-ink-primary outline-none"
                      />
                      <button
                        type="button"
                        disabled={quickAskBusy || quickAskShortcut.trim() === quickAsk.shortcut}
                        onClick={() => void saveQuickAsk()}
                        className="inline-flex min-h-8 items-center px-2.5 py-1 bg-surface border border-subtle rounded-md text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary hover:bg-elevated disabled:opacity-50"
                      >
                        {quickAskBusy ? t("saving") : t("apply")}
                      </button>
                      {quickAskActive && (
                        <span data-testid="quick-ask-hotkey-active" className="text-[10px] text-ink-dim">
                          {t("active")}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {["Alt+Space", "Ctrl+Shift+K", "Alt+K"].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={quickAskBusy}
                          onClick={() => {
                            setQuickAskShortcut(preset);
                            void saveQuickAsk(quickAsk.enabled, preset);
                          }}
                          className={`inline-flex min-h-7 items-center px-2 py-0.5 border rounded-md text-[10px] ${
                            quickAsk.shortcut === preset
                              ? "bg-accent text-accent-ink border-accent"
                              : "bg-surface border-subtle text-ink-secondary hover:border-strong hover:text-ink-primary"
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                    {quickAskConflict && (
                      <div className="rounded-md border border-danger/50 bg-main px-2.5 py-2" data-testid="quick-ask-hotkey-conflict">
                        <div className="text-[10px] uppercase tracking-wider text-danger">{t("hotkeyNotActive")}</div>
                        <p className="mt-1 text-[10px] text-danger">
                          {quickAsk.shortcut} could not be registered: {quickAskConflictReason}
                        </p>
                        <button
                          type="button"
                          onClick={focusQuickAskShortcut}
                          className="mt-2 inline-flex min-h-7 items-center rounded-md border border-danger/50 bg-surface px-2.5 py-1 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary hover:bg-elevated"
                        >
                          {t("changeShortcut")}
                        </button>
                      </div>
                    )}
                    {quickAskError && <p className="text-[10px] text-danger">{quickAskError}</p>}
                    <p className="text-[10px] text-ink-dim">
                      {t("quickAskBlurb")}
                    </p>
                  </div>
                </div>
              </div>
            )}
              </div>
            </details>

            <div className="flex items-center justify-end space-x-2">
              {saveNote && <span className="text-[10px] text-ink-dim">{saveNote}</span>}
              <button type="button" onClick={onClose} className="inline-flex min-h-9 items-center px-3 py-1.5 text-ink-muted hover:text-ink-primary">
                {t("cancel")}
              </button>
              <button type="submit" className="inline-flex min-h-9 items-center gap-1 px-4 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md">
                <Check className="w-3.5 h-3.5" />
                {t("save")}
              </button>
            </div>
          </form>
        )}

        {tab === "devices" && (
          deviceMgmtInstance ? (
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain" data-testid="settings-devices-scroll">
              <Suspense fallback={<p className="p-4 text-[10px] text-ink-dim">{t("loadingDevices")}</p>}>
                <DevicesSyncTab instance={deviceMgmtInstance} workspaces={deviceMgmtWorkspaces} onChanged={onDevicesChanged} />
              </Suspense>
            </div>
          ) : (
            <p className="p-4 text-[10px] text-ink-dim">{t("noInstanceSelected")}</p>
          )
        )}

        {tab === "archive" && (
          instance ? (
            <ArchivePanel
              instance={instance}
              workspace={workspace || "default"}
              workspaceLabel={workspaceLabel}
              onWorkspaceRestored={onWorkspaceRestored}
              onPersonaRestored={onPersonaRestored}
            />
          ) : (
            <p className="p-4 text-[10px] text-ink-dim">{t("noInstanceSelected")}</p>
          )
        )}

        {tab === "notifications" && (
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-4" data-testid="settings-notifications-scroll">
            <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="settings-preferences">
              <div>
                <div className="text-[10px] text-ink-muted uppercase tracking-wider">{t("preferencesTitle")}</div>
                <p className="mt-1 text-[10px] text-ink-dim">{t("preferencesBlurb")}</p>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-ink-dim mb-1">{t("languageTitle")}</div>
                <LanguageSwitcher />
                <p className="text-[10px] text-ink-dim mt-1">
                  {t("languageBlurb")}
                </p>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-ink-dim mb-1">{t("themeTitle")}</div>
                <ThemeSwitcher />
                <p className="text-[10px] text-ink-dim mt-1">
                  {t("themeBlurb")}
                </p>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-ink-dim mb-1">{t("Interface mode")}</div>
                <div className="grid w-56 grid-cols-2 rounded-lg border border-subtle bg-surface p-0.5 text-[11px]" data-testid="settings-shell-mode-switch">
                  {(["chat", "orchestrator"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={interfaceMode === mode}
                      onClick={() => setInterfaceMode(mode)}
                      className={`rounded-md px-2 py-1 transition-colors ${interfaceMode === mode ? "bg-elevated text-ink-primary font-medium shadow-sm" : "text-ink-dim hover:text-ink-primary"}`}
                    >
                      {mode === "chat" ? t("Chat") : t("Orchestrator")}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-ink-dim mt-1">{t("Mode")}</p>
              </div>
              <div>
                <label className="inline-flex min-h-9 items-center gap-2 text-[11px] text-ink-secondary cursor-pointer">
                  <Switch
                    checked={alwaysTelemetry}
                    onCheckedChange={(v) => {
                      writeAlwaysShowTelemetry(v);
                      setAlwaysTelemetry(v);
                    }}
                    ariaLabel={t("alwaysTelemetryLabel")}
                  />
                  {t("alwaysTelemetryLabel")}
                </label>
                <p className="text-[10px] text-ink-dim mt-1">
                  {t("alwaysTelemetryBlurb")}
                </p>
              </div>
              {onToggleVoice && (
                <div>
                  <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                    <Switch checked={!!voiceEnabled} onCheckedChange={() => onToggleVoice()} ariaLabel={t("browserReadAloudLabel")} />
                    {t("browserReadAloudLabel")}
                  </label>
                </div>
              )}
            </section>

            <section className="space-y-2" data-testid="settings-notifications-section" aria-label={t("notificationsTitle")}>
              <div>
                <div className="text-[10px] text-ink-muted uppercase tracking-wider">{t("notificationsTitle")}</div>
                <p className="mt-1 text-[10px] text-ink-dim">{t("notificationsBlurb")}</p>
              </div>
              <Suspense fallback={null}>
                <NotificationSettings instance={instance} workspace={workspace} persona={persona} />
              </Suspense>
            </section>
          </div>
        )}
    </Dialog>
  );
};
