import React, { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { DesktopSettings, KlankerInstance } from "../types/klanker";
import { getPushSubscription, pushUnavailableReason, subscribePush, unsubscribePush } from "../push";
import { api, caps } from "../services/api";
import { swrKey, useSWR, writeSWR } from "../services/swrCache";
import { getQuickAskConfig, quickAskShortcutFormatError, setQuickAskConfig, type QuickAskConfig } from "../services/desktopApi";
import { ThemeSwitcher } from "./ui/ThemeSwitcher";
import { UpdaterSection } from "./UpdaterSection";
import { ProvidersPanel } from "./ProvidersPanel";
import { DevicesPanel, type DevicesPanelProps } from "./DevicesPanel";
import { ArchivePanel } from "./ArchivePanel";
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
  /** Device/pairing management surface (klanker#188 W15-06) — the former
   *  header devices sheet embedded as a tab. Absent only when no instance
   *  exists at all. */
  devices?: DevicesPanelProps;
  /** Open directly on a tab (the degraded header indicator deep-links to
   *  the devices tab). */
  initialTab?: SettingsTab;
  onClose: () => void;
  onSave: (settings: DesktopSettings) => void;
  /** Open the first-launch steps again. The host record is the source. */
  onRestartStart?: () => void;
  onProvidersChanged?: () => void;
}

export type SettingsTab = "providers" | "host" | "devices" | "archive" | "notifications";

type Tab = SettingsTab;

const TABS: { id: Tab; label: string }[] = [
  { id: "providers", label: "Providers & Agents" },
  { id: "host", label: "Host & Desktop" },
  { id: "devices", label: "Devices" },
  { id: "archive", label: "Archive" },
  { id: "notifications", label: "Notifications" },
];

/** Tabbed host settings (klanker#160 U05): providers & agents, host/desktop
 *  surface, devices & pairing (klanker#188 W15-06), notifications. The
 *  legacy INSTANCES list is gone — ops remotes live under Devices →
 *  Advanced / Ops remotes only. */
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
  devices,
  initialTab,
  onClose,
  onSave,
  onRestartStart,
  onProvidersChanged,
}) => {
  const [tab, setTab] = useState<Tab>(initialTab ?? "providers");
  // A deep-link landing while the dialog is already open (palette → "Open
  // devices and presence") never remounts — follow the prop instead.
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  const [draft, setDraft] = useState<DesktopSettings>({ ...settings });
  const [pushBusy, setPushBusy] = useState(false);
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const [pushNote, setPushNote] = useState<string | null>(null);
  const [pushNoteError, setPushNoteError] = useState(false);
  const hostInfoKey = swrKey("local", "host-info");
  const hostInfoSwr = useSWR(hostInfoKey, () => api.fetchHostInfo(), { ttlMs: 30_000, persist: "session" });
  const [hostLabel, setHostLabel] = useState<string | null>(() => hostInfoSwr.data?.host_label || null);
  const [hostLabelDraft, setHostLabelDraft] = useState(() => hostInfoSwr.data?.host_label || "");
  const [hostNote, setHostNote] = useState<string | null>(null);
  // Desktop app version + update flow (klanker#169 U15): api.checkAppUpdates
  // / installAppUpdate / klankerVersion were already wired in services but
  // never surfaced anywhere.
  const [appVersion, setAppVersion] = useState("");
  const [updateInfo, setUpdateInfo] = useState<{ available: boolean; version?: string } | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const [quickAsk, setQuickAsk] = useState<QuickAskConfig>({ enabled: true, shortcut: "Alt+Space" });
  const [quickAskShortcut, setQuickAskShortcut] = useState("Alt+Space");
  const [quickAskBusy, setQuickAskBusy] = useState(false);
  const [quickAskError, setQuickAskError] = useState<string | null>(null);
  const [relayRestartBusy, setRelayRestartBusy] = useState(false);
  const [relayRestartNote, setRelayRestartNote] = useState<string | null>(null);
  const [relayStopBusy, setRelayStopBusy] = useState(false);
  const [relayStopNote, setRelayStopNote] = useState<string | null>(null);
  const desktop = typeof window !== "undefined" && ("__TAURI__" in window || "__TAURI_INTERNALS__" in window);
  const pushBlockedReason = pushUnavailableReason();

  // Desktop truth wins over the stored flag (user may have toggled the OS
  // setting outside the app). Hydrate once per open.
  useEffect(() => {
    if (!desktop) return;
    void api.autostartIsEnabled().then((on) => {
      setDraft((d) => (d.autostart === on ? d : { ...d, autostart: on }));
    });
    void api
      .klankerVersion()
      .then((v) => setAppVersion(v.klanker_version || ""))
      .catch(() => {});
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

  // Reflect the real browser subscription — the button is a state toggle,
  // not a one-shot "enable" that looks identical before and after.
  useEffect(() => {
    if (!instance || pushUnavailableReason()) return;
    void getPushSubscription()
      .then((sub) => setPushOn(!!sub))
      .catch(() => setPushOn(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const togglePush = async () => {
    if (!instance) return;
    if (pushBlockedReason) {
      setPushNote(`Push off: ${pushBlockedReason}`);
      setPushNoteError(true);
      return;
    }
    setPushBusy(true);
    setPushNote(null);
    setPushNoteError(false);
    try {
      if (pushOn) {
        const dropped = await unsubscribePush();
        setPushOn(false);
        setPushNote(
          dropped
            ? "Push off on this device — the relay drops the stored endpoint on the next send."
            : "Push was already off."
        );
        return;
      }
      const r = await subscribePush(instance, workspace, persona);
      if (r.ok) {
        setPushOn(true);
        setPushNote("Push enabled — reminders and approvals reach this device while the app is closed.");
      } else {
        setPushNote(`Push off: ${r.reason}`);
        setPushNoteError(true);
      }
    } catch (e) {
      setPushNote(`Push failed: ${e instanceof Error ? e.message : e}`);
      setPushNoteError(true);
    } finally {
      setPushBusy(false);
    }
  };

  // Save is wired to exactly what this panel owns: host_label (PATCH
  // /v1/host) plus the desktop settings draft (autostart/hub_mode).
  const checkUpdate = async () => {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateNote(null);
    try {
      const info = await api.checkAppUpdates();
      setUpdateInfo({ available: !!info.available, version: info.version || undefined });
      if (!info.available) setUpdateNote("up to date");
    } catch (e) {
      setUpdateNote(e instanceof Error ? e.message : String(e));
    } finally {
      setUpdateBusy(false);
    }
  };

  const installUpdate = async () => {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateNote(null);
    try {
      await api.installAppUpdate();
      setUpdateNote("update installing — the app restarts when ready");
    } catch (e) {
      setUpdateNote(e instanceof Error ? e.message : String(e));
    } finally {
      setUpdateBusy(false);
    }
  };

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
    onSave({ ...draft, workspace: draft.workspace.trim() });
  };

  return (
    <Dialog open onClose={onClose} title="SETTINGS" wide fixedHeight>
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as typeof tab)}
          ariaLabel="settings sections"
          tabs={TABS.map((t) => ({ value: t.id, label: t.label }))}
        />

        {tab === "providers" && (
          instance ? (
            <ProvidersPanel instance={instance} onChanged={onProvidersChanged} />
          ) : (
            <p className="p-4 text-[10px] text-ink-dim">no instance selected.</p>
          )
        )}

        {tab === "host" && (
          <form onSubmit={save} className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-4">
            <div className="border border-subtle rounded-md p-3">
              <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">Appearance</div>
              <ThemeSwitcher />
              <p className="text-[10px] text-ink-dim mt-1">
                Dark is the klanker default — White inverts the same monochrome slots, System follows the OS.
              </p>
            </div>
            <UpdaterSection />
            <div className="border border-subtle rounded-md p-3">
              <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">This device</div>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-wider text-ink-dim">Host name</span>
                <input
                  value={hostLabelDraft}
                  onChange={(e) => setHostLabelDraft(e.target.value)}
                  placeholder="how paired devices see this machine"
                  className="w-full bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-ink-primary outline-none"
                />
              </label>
              {hostNote && <p className="text-[10px] text-red-400 mt-1">{hostNote}</p>}
            </div>

            <details open className="border border-subtle rounded-md p-3" data-testid="settings-desktop-advanced">
              <summary className="text-[10px] text-ink-muted uppercase tracking-wider cursor-pointer select-none">Desktop &amp; advanced</summary>
              <div className="pt-3 space-y-4">
            {onRestartStart && (
              <div>
                <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">Start</div>
                <button
                  type="button"
                  onClick={() => onRestartStart()}
                  className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                >
                  Show the start steps again
                </button>
                <p className="text-[10px] text-ink-dim mt-1">This shows the start steps from the first page.</p>
              </div>
            )}

            {desktop && (
              <div>
                <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">Desktop</div>
                <div className="space-y-1">
                  <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                    <Switch checked={draft.autostart} onCheckedChange={(v) => setDraft({ ...draft, autostart: v })} ariaLabel="Launch klanker on login" />
                    Launch klanker on login
                  </label>
                  <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                    <Switch checked={!!draft.hub_mode} onCheckedChange={(v) => setDraft({ ...draft, hub_mode: v })} ariaLabel="Hub mode — serve on LAN" />
                    Hub mode — serve on LAN (0.0.0.0)
                  </label>
                  <p className="text-[10px] text-ink-dim">
                    On: the local serve binds 0.0.0.0 so tailnet/LAN peers can reach the hub. Off: 127.0.0.1 only.
                    Applies to the next spawn/restart.
                  </p>
                  {(desktop || caps.spawn) ? (
                    <div className="pt-1 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void restartLocalRelay()}
                        disabled={relayRestartBusy || relayStopBusy}
                        className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
                      >
                        {relayRestartBusy ? "restarting…" : "Restart local relay"}
                      </button>
                      <button
                        type="button"
                        data-testid="settings-stop-serve"
                        onClick={() => void stopLocalRelay()}
                        disabled={relayStopBusy || relayRestartBusy}
                        className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
                      >
                        {relayStopBusy ? "stopping…" : "Stop serve"}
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
                      ariaLabel="Quick-Ask overlay"
                      disabled={quickAskBusy}
                    />
                    Quick-Ask overlay
                  </label>
                  <div className="space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-ink-dim">Global hotkey</div>
                    <div className="flex items-center gap-2">
                      <input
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
                        {quickAskBusy ? "saving…" : "apply"}
                      </button>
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
                    {quickAskError && <p className="text-[10px] text-danger">{quickAskError}</p>}
                    <p className="text-[10px] text-ink-dim">
                      Live-registers without restart. When Quick-Ask is off, the same hotkey raises the main window composer.
                    </p>
                  </div>
                </div>
                <div className="mt-2 border-t border-subtle pt-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-ink-secondary">
                      App version{appVersion ? `: ${appVersion}` : ""}
                    </span>
                    <button
                      type="button"
                      disabled={updateBusy}
                      onClick={() => void checkUpdate()}
                      className="inline-flex min-h-7 items-center px-2.5 py-1 bg-surface border border-subtle rounded-md text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary hover:bg-elevated disabled:opacity-50"
                      aria-label="Check for app updates"
                    >
                      {updateBusy ? "checking…" : "check for updates"}
                    </button>
                    {updateInfo?.available && (
                      <button
                        type="button"
                        disabled={updateBusy}
                        onClick={() => void installUpdate()}
                        className="inline-flex min-h-7 items-center px-2.5 py-1 bg-accent text-accent-ink border border-accent rounded-md text-[10px] hover:bg-accent-hover disabled:opacity-50"
                        aria-label={`Install update ${updateInfo.version || ""}`}
                      >
                        install {updateInfo.version || "update"}
                      </button>
                    )}
                  </div>
                  {updateNote && <p className="text-[10px] text-ink-dim mt-1">{updateNote}</p>}
                </div>
              </div>
            )}
              </div>
            </details>

            {onToggleVoice && (
              <div className="border border-subtle rounded-md p-3">
                <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">Web</div>
                <label className="inline-flex min-h-9 items-center gap-2 px-3 py-1.5 bg-surface border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary cursor-pointer">
                  <Switch checked={!!voiceEnabled} onCheckedChange={() => onToggleVoice()} ariaLabel="Browser read-aloud" />
                  Browser read-aloud (experimental)
                </label>
              </div>
            )}

            <div className="flex items-center justify-end space-x-2">
              <button type="button" onClick={onClose} className="inline-flex min-h-9 items-center px-3 py-1.5 text-ink-muted hover:text-ink-primary">
                Cancel
              </button>
              <button type="submit" className="inline-flex min-h-9 items-center gap-1 px-4 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md">
                <Check className="w-3.5 h-3.5" />
                Save
              </button>
            </div>
          </form>
        )}

        {tab === "devices" && (
          devices ? (
            <DevicesPanel {...devices} />
          ) : (
            <p className="p-4 text-[10px] text-ink-dim">no instance selected.</p>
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
            <p className="p-4 text-[10px] text-ink-dim">no instance selected.</p>
          )
        )}

        {tab === "notifications" && (
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-3">
            {instance && !pushBlockedReason ? (
              <>
                <button
                  type="button"
                  disabled={pushBusy || pushOn === null}
                  onClick={() => void togglePush()}
                  className={`inline-flex min-h-9 items-center px-3 py-1.5 border rounded-md text-[11px] transition-colors disabled:opacity-50 ${
                    pushOn
                      ? "bg-accent text-accent-ink border-accent hover:bg-accent-hover"
                      : "bg-surface border-subtle text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary"
                  }`}
                >
                  {pushBusy ? "…" : pushOn ? "Push on — disable" : "Enable push on this relay"}
                </button>
                {pushOn && !pushNote && (
                  <p className="text-[10px] text-ink-dim">Push enabled — reminders and approvals reach this device while the app is closed.</p>
                )}
                {pushNote && (
                  <p aria-live="polite" className={`rounded-md border px-2.5 py-2 text-[11px] ${pushNoteError ? "border-danger/50 text-danger" : "border-subtle text-ink-dim"}`}>
                    {pushNote}
                  </p>
                )}
              </>
            ) : (
              <p className="rounded-md border border-subtle px-2.5 py-2 text-[11px] text-ink-dim">
                {instance ? pushBlockedReason : "no instance selected."}
              </p>
            )}
          </div>
        )}
    </Dialog>
  );
};
