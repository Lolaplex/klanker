import { useEffect, useMemo, useState } from "react";
import { Pencil, Play, RefreshCw } from "lucide-react";
import type {
  KlankerInstance,
  NotificationChannel,
  NotificationChannelStatusEntry,
  NotificationHostMeta,
  NotificationPrefs,
} from "../types/klanker";
import { api } from "../services/api";
import {
  NOTIFICATION_TYPE_ORDER,
  defaultNotificationPrefs,
  notificationChannelEnabled,
} from "../notifications";
import {
  getPushSubscription,
  isIosNeedsHomeScreen,
  isTauriDesktop,
  pushUnavailableReason,
  subscribePush,
  unsubscribePush,
} from "../push";
import { Switch } from "./ui/Switch";
import { inputClass, labelClass } from "./ui/inputClass";
import { t as tr, useI18n } from "../i18n";

type ExternalMessenger = "telegram" | "discord";

const EXTERNAL_MESSENGERS: {
  id: ExternalMessenger;
  label: string;
  targetLabel: string;
  targetPlaceholder: string;
  tokenPlaceholder: string;
  setupHint: string;
}[] = [
  {
    id: "telegram",
    label: "Telegram",
    targetLabel: "Chat ID",
    targetPlaceholder: "e.g. 123456789",
    tokenPlaceholder: "Bot token from @BotFather",
    setupHint: "Outbound alerts start immediately. Interactive bot replies poll on one host only (recommended: VPS) after serve restart.",
  },
  {
    id: "discord",
    label: "Discord",
    targetLabel: "Channel ID",
    targetPlaceholder: "e.g. 123456789012345678",
    tokenPlaceholder: "Discord bot token",
    setupHint: "Outbound alerts start immediately. Interactive bot replies require serve restart on the host running the Discord bot.",
  },
];

const TYPE_LABEL: Record<string, string> = {
  approval: "Approval",
  reminder: "Reminder",
  routine: "Routine",
  alert: "Alert",
  failure: "Failure",
  webhook: "Webhook",
  bg_job: "Background job",
  handoff: "Handoff",
};

function clonePrefs(prefs: NotificationPrefs): NotificationPrefs {
  return JSON.parse(JSON.stringify(prefs)) as NotificationPrefs;
}

function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function channelRow(
  prefs: NotificationPrefs,
  type: string,
  channel: NotificationChannel
): boolean {
  return notificationChannelEnabled(prefs, type, channel);
}

/** Unified notification preferences grouped cleanly by mental model:
 *  1) Klanker (in-app + system notifications for this app & your devices)
 *  2) External Messengers (Telegram / Discord with inline Configure + Test)
 *  3) Event Categories & Quiet Hours. */
export function NotificationSettings({
  instance,
  workspace,
  persona,
}: {
  instance?: KlankerInstance | null;
  workspace?: string;
  persona?: string;
}) {
  useI18n();
  const fallbackPrefs = useMemo(() => defaultNotificationPrefs(localTimezone()), []);
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [channelStatus, setChannelStatus] = useState<
    Partial<Record<NotificationChannel, NotificationChannelStatusEntry>> | undefined
  >(undefined);
  const [hostMeta, setHostMeta] = useState<NotificationHostMeta | undefined>(undefined);
  const [prefsLoading, setPrefsLoading] = useState(false);
  const [prefsUnsupported, setPrefsUnsupported] = useState(false);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [prefsNote, setPrefsNote] = useState<string | null>(null);
  const [prefsNoteError, setPrefsNoteError] = useState(false);

  const [configuring, setConfiguring] = useState<ExternalMessenger | "">("");
  const [tokenInput, setTokenInput] = useState("");
  const [targetInput, setTargetInput] = useState("");
  const [channelBusy, setChannelBusy] = useState<ExternalMessenger | "">("");
  const [testingChannel, setTestingChannel] = useState<ExternalMessenger | "">("");
  const [channelFeedback, setChannelFeedback] = useState<
    Partial<Record<ExternalMessenger, { text: string; error?: boolean }>>
  >({});

  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNote, setPushNote] = useState<string | null>(null);
  const [pushNoteError, setPushNoteError] = useState(false);
  const desktop = isTauriDesktop();
  const pushBlockedReason = pushUnavailableReason();

  const applyBundle = (bundle: {
    prefs: NotificationPrefs;
    channel_status?: Partial<Record<NotificationChannel, NotificationChannelStatusEntry>>;
    host?: NotificationHostMeta;
  }) => {
    setPrefs({
      ...bundle.prefs,
      quiet_hours: {
        ...bundle.prefs.quiet_hours,
        timezone: bundle.prefs.quiet_hours.timezone || localTimezone(),
      },
    });
    if (bundle.channel_status) setChannelStatus(bundle.channel_status);
    if (bundle.host) setHostMeta(bundle.host);
  };

  useEffect(() => {
    if (!instance) {
      setPrefs(null);
      setChannelStatus(undefined);
      setHostMeta(undefined);
      setPrefsUnsupported(false);
      return;
    }
    let stop = false;
    setPrefsLoading(true);
    setPrefsNote(null);
    setPrefsNoteError(false);
    setConfiguring("");
    setChannelFeedback({});
    void api.getNotificationSettings(instance)
      .then((bundle) => {
        if (stop) return;
        if (bundle) {
          applyBundle(bundle);
          setPrefsUnsupported(false);
        } else {
          setPrefs(null);
          setChannelStatus(undefined);
          setHostMeta(undefined);
          setPrefsUnsupported(true);
        }
      })
      .catch((e) => {
        if (stop) return;
        setPrefs(null);
        setPrefsUnsupported(false);
        setPrefsNote(e instanceof Error ? e.message : String(e));
        setPrefsNoteError(true);
      })
      .finally(() => {
        if (!stop) setPrefsLoading(false);
      });
    return () => {
      stop = true;
    };
  }, [instance?.id, instance]);

  useEffect(() => {
    if (!instance || pushUnavailableReason()) {
      setPushOn(false);
      return;
    }
    let stop = false;
    void getPushSubscription()
      .then((sub) => {
        if (!stop) setPushOn(!!sub);
      })
      .catch(() => {
        if (!stop) setPushOn(false);
      });
    return () => {
      stop = true;
    };
  }, [instance?.id, instance]);

  const effectivePrefs = prefs || fallbackPrefs;
  const prefsDisabled = !instance || prefsLoading || prefsBusy || prefsUnsupported || !prefs;
  const hostDisplay = hostMeta?.label || instance?.name || "this host";
  const webPushRelayReason = channelStatus?.web_push?.configured === false
    ? channelStatus.web_push.reason || ""
    : "";

  const savePrefs = async (next: NotificationPrefs, successNote = "Notification preferences saved") => {
    if (!instance || !prefs) return;
    const before = prefs;
    setPrefs(next);
    setPrefsBusy(true);
    setPrefsNote(null);
    setPrefsNoteError(false);
    try {
      const saved = await api.saveNotificationSettings(instance, next);
      applyBundle(saved);
      setPrefsNote(successNote);
    } catch (e) {
      setPrefs(before);
      setPrefsNote(`Save failed: ${e instanceof Error ? e.message : e}`);
      setPrefsNoteError(true);
    } finally {
      setPrefsBusy(false);
    }
  };

  const updateChannel = (channel: NotificationChannel, checked: boolean) => {
    const next = clonePrefs(effectivePrefs);
    next.channels[channel] = checked;
    void savePrefs(next);
  };

  const updateSystemChannel = (checked: boolean) => {
    const next = clonePrefs(effectivePrefs);
    next.channels.desktop = checked;
    next.channels.web_push = checked;
    void savePrefs(next);
  };

  const updateTypeChannel = (type: string, channel: NotificationChannel, checked: boolean) => {
    const next = clonePrefs(effectivePrefs);
    next.types[type] = {
      ...next.channels,
      ...(next.types[type] || {}),
      [channel]: checked,
    };
    void savePrefs(next);
  };

  const updateTypeSystem = (type: string, checked: boolean) => {
    const next = clonePrefs(effectivePrefs);
    next.types[type] = {
      ...next.channels,
      ...(next.types[type] || {}),
      desktop: checked,
      web_push: checked,
    };
    void savePrefs(next);
  };

  const openConfigure = (platform: ExternalMessenger) => {
    if (configuring === platform) {
      setConfiguring("");
      setTokenInput("");
      setTargetInput("");
      return;
    }
    const st = channelStatus?.[platform];
    setConfiguring(platform);
    setTokenInput("");
    setTargetInput(st?.target_saved || st?.target || effectivePrefs.targets[platform] || "");
    setChannelFeedback((prev) => ({ ...prev, [platform]: undefined }));
  };

  const toggleExternalChannel = (platform: ExternalMessenger, checked: boolean) => {
    const st = channelStatus?.[platform];
    if (checked && st && !st.configured) {
      setConfiguring(platform);
      setTokenInput("");
      setTargetInput(st.target_saved || st.target || effectivePrefs.targets[platform] || "");
      const noun = platform === "telegram" ? "Bot Token and Chat ID" : "Bot Token and Channel ID";
      setChannelFeedback((prev) => ({
        ...prev,
        [platform]: { text: `Add a ${noun} below to enable ${platform === "telegram" ? "Telegram" : "Discord"}.` },
      }));
      return;
    }
    updateChannel(platform, checked);
  };

  const saveExternalConfig = async (platform: ExternalMessenger, opts: { clearToken?: boolean } = {}) => {
    if (!instance) return;
    setChannelBusy(platform);
    setChannelFeedback((prev) => ({ ...prev, [platform]: undefined }));
    try {
      const bundle = await api.configureNotificationChannel(instance, platform, {
        ...(opts.clearToken ? { clear_token: true } : tokenInput.trim() ? { bot_token: tokenInput.trim() } : {}),
        target: targetInput.trim(),
        ...(opts.clearToken ? { enabled: false } : { enabled: true }),
      });
      applyBundle(bundle);
      setTokenInput("");
      const st = bundle.channel_status?.[platform];
      if (opts.clearToken) {
        setChannelFeedback((prev) => ({
          ...prev,
          [platform]: { text: tr("Saved bot token removed from host vault.") },
        }));
      } else if (st?.configured) {
        setConfiguring("");
        setChannelFeedback((prev) => ({
          ...prev,
          [platform]: {
            text: st.restart_required
              ? tr("Saved — outbound alerts are active now (restart serve for interactive bot replies).")
              : tr("Saved and connected."),
          },
        }));
      } else {
        const missing = !st?.token_configured
          ? tr("bot token")
          : platform === "telegram"
            ? tr("chat ID")
            : tr("channel ID");
        setChannelFeedback((prev) => ({
          ...prev,
          [platform]: { text: tr("Saved, but still needs a {missing} to deliver alerts.", { missing }) },
        }));
      }
    } catch (e) {
      setChannelFeedback((prev) => ({
        ...prev,
        [platform]: { text: e instanceof Error ? e.message : String(e), error: true },
      }));
    } finally {
      setChannelBusy("");
    }
  };

  const testExternalChannel = async (platform: ExternalMessenger) => {
    if (!instance) return;
    setTestingChannel(platform);
    setChannelFeedback((prev) => ({ ...prev, [platform]: undefined }));
    try {
      const out = await api.testNotificationChannel(instance, platform);
      if (out.result.status === "sent") {
        setChannelFeedback((prev) => ({
          ...prev,
          [platform]: { text: tr("Test notification sent.") },
        }));
      } else {
        setChannelFeedback((prev) => ({
          ...prev,
          [platform]: { text: out.result.error || tr("Test failed ({status}).", { status: out.result.status }), error: true },
        }));
      }
    } catch (e) {
      setChannelFeedback((prev) => ({
        ...prev,
        [platform]: { text: e instanceof Error ? e.message : String(e), error: true },
      }));
    } finally {
      setTestingChannel("");
    }
  };

  const updateQuietLocal = (patch: Partial<NotificationPrefs["quiet_hours"]>) => {
    const next = clonePrefs(effectivePrefs);
    next.quiet_hours = { ...next.quiet_hours, ...patch };
    setPrefs(next);
  };

  const saveQuiet = (patch: Partial<NotificationPrefs["quiet_hours"]>) => {
    const next = clonePrefs(effectivePrefs);
    next.quiet_hours = { ...next.quiet_hours, ...patch };
    void savePrefs(next);
  };

  const togglePush = async (checked: boolean) => {
    if (!instance || pushBusy) return;
    if (pushBlockedReason) {
      setPushNote(tr("Web Push off: {reason}", { reason: pushBlockedReason }));
      setPushNoteError(true);
      return;
    }
    setPushBusy(true);
    setPushNote(null);
    setPushNoteError(false);
    try {
      if (!checked) {
        const dropped = await unsubscribePush(instance, workspace);
        setPushOn(false);
        setPushNote(
          dropped
            ? tr("Web Push off — removed from this device and relay.")
            : tr("Web Push was already off on this device.")
        );
        return;
      }
      const result = await subscribePush(instance, workspace, persona);
      if (result.ok) {
        setPushOn(true);
        setPushNote(tr("Web Push is active on this browser — enabled notification categories reach this device while the app is closed."));
      } else {
        setPushOn(false);
        setPushNote(tr("Web Push off: {reason}", { reason: result.reason }));
        setPushNoteError(true);
      }
    } catch (e) {
      setPushNote(tr("Web Push failed: {message}", { message: e instanceof Error ? e.message : String(e) }));
      setPushNoteError(true);
    } finally {
      setPushBusy(false);
    }
  };

  if (!instance) {
    return <p className="p-4 text-[10px] text-ink-dim">{tr("no instance selected.")}</p>;
  }

  const systemChannelOn = desktop ? effectivePrefs.channels.desktop : effectivePrefs.channels.web_push;

  return (
    <div className="space-y-4" data-testid="notification-settings">
      {prefsLoading && <p className="text-[10px] text-ink-dim">{tr("loading notification preferences…")}</p>}
      {prefsUnsupported && (
        <p className="rounded-md border border-subtle px-2.5 py-2 text-[11px] text-ink-dim" data-testid="notification-prefs-unsupported">
          {tr("Notification preferences are unavailable on this relay — older relay or workspace guest access.")}
        </p>
      )}

      <section className="space-y-2" data-testid="notification-app-card">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Klanker Notifications")}</h3>
            <p className="mt-0.5 text-[10px] text-ink-dim">{tr("One unified feed across your desktop app and browser.")}</p>
          </div>
          {prefsBusy && <span className="text-[10px] text-ink-dim">{tr("saving…")}</span>}
        </div>
        <div className="overflow-hidden rounded-xl border border-strong bg-surface divide-y divide-subtle">
          <label className="flex min-h-11 items-center justify-between gap-3 px-3 py-2.5 text-[11px] text-ink-secondary hover:text-ink-primary">
            <span className="min-w-0">
              <span className="block text-[12px] font-medium text-ink-primary">{tr("In-App")}</span>
              <span className="block text-[10px] text-ink-dim">{tr("Notification bell, unread badge, and focused toasts")}</span>
            </span>
            <Switch
              checked={effectivePrefs.channels.in_app}
              onCheckedChange={(checked) => updateChannel("in_app", checked)}
              disabled={prefsDisabled}
              ariaLabel={tr("In-App notification channel")}
            />
          </label>
          <div className="px-3 py-2.5 space-y-2">
            <label className="flex min-h-9 items-center justify-between gap-3 text-[11px] text-ink-secondary hover:text-ink-primary">
              <span className="min-w-0">
                <span className="block text-[12px] font-medium text-ink-primary">{tr("System Notifications")}</span>
                <span className="block text-[10px] text-ink-dim">
                  {desktop
                    ? tr("Native OS banners when Klanker is in the background")
                    : tr("OS & browser alerts while Klanker is unfocused or closed")}
                </span>
              </span>
              <Switch
                checked={systemChannelOn}
                onCheckedChange={(checked) => updateSystemChannel(checked)}
                disabled={prefsDisabled}
                ariaLabel={tr("System notification channel")}
              />
            </label>
            {desktop ? (
              <p className="text-[10px] text-ink-dim" data-testid="notification-tauri-note">
                {tr("Desktop uses native OS notifications directly — browser Web Push isn't needed here.")}
              </p>
            ) : (
              <div className="rounded-lg border border-subtle bg-main p-2.5 space-y-1.5" data-testid="notification-push-card">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-ink-primary">{tr("This browser (Web Push)")}</div>
                    <div className="text-[10px] text-ink-dim">
                      {pushOn
                        ? tr("Active on this browser — alerts arrive even when the tab is closed.")
                        : tr("Off on this browser — enable to receive alerts while the app is closed.")}
                    </div>
                  </div>
                  <Switch
                    checked={!!pushOn}
                    onCheckedChange={(checked) => void togglePush(checked)}
                    disabled={pushBusy || pushOn === null || !!pushBlockedReason}
                    ariaLabel={tr("Web Push on this device")}
                  />
                </div>
                {webPushRelayReason && (
                  <p className="text-[10px] text-ink-muted">{webPushRelayReason}</p>
                )}
                <p className="text-[10px] text-ink-dim" data-testid="notification-ios-hint">
                  {tr("iOS Safari: add Klanker to your Home Screen first (iOS 16.4+), then open the installed app to enable Web Push.")}
                </p>
                {pushBlockedReason && (
                  <p className="text-[10px] text-danger">{pushBlockedReason}</p>
                )}
                {isIosNeedsHomeScreen() && (
                  <p className="text-[10px] text-ink-muted">{tr("This device is not running as an installed Home Screen app yet.")}</p>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="space-y-2" data-testid="notification-messengers-card">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("External Messengers")}</h3>
            <p className="mt-0.5 text-[10px] text-ink-dim">{tr("Optional bot delivery configured on")} {hostDisplay}.</p>
          </div>
          <span className="rounded-md border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim" data-testid="notification-host-chip">
            {hostDisplay}
          </span>
        </div>
        <div className="overflow-hidden rounded-xl border border-strong bg-surface divide-y divide-subtle">
          {EXTERNAL_MESSENGERS.map((m) => {
            const st = channelStatus?.[m.id];
            const configured = st ? st.configured : effectivePrefs.channels[m.id];
            const expanded = configuring === m.id;
            const feedback = channelFeedback[m.id];
            const isBusy = channelBusy === m.id;
            const isTesting = testingChannel === m.id;
            const enabled = st ? (st.configured && effectivePrefs.channels[m.id]) : effectivePrefs.channels[m.id];
            return (
              <article key={m.id} className="p-3" data-notif-channel={m.id}>
                <div className="flex flex-col gap-3 min-[480px]:flex-row min-[480px]:items-center min-[480px]:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12px] font-medium text-ink-primary">{m.label}</span>
                      {configured ? (
                        <span className="whitespace-nowrap shrink-0 rounded-md border border-success/50 px-1.5 py-0.5 text-[9px] uppercase text-success">
                          {tr("CONFIGURED")}
                        </span>
                      ) : (
                        <span className="whitespace-nowrap shrink-0 rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">
                          {tr("NOT CONFIGURED")}
                        </span>
                      )}
                      {st?.configured && st.target ? (
                        <span className="text-[10px] text-ink-dim font-mono truncate">{st.target}</span>
                      ) : null}
                    </div>
                    {feedback ? (
                      <div className={`mt-1 text-[10px] ${feedback.error ? "text-danger" : "text-ink-dim"}`}>
                        {feedback.text}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {st?.configured ? (
                      <button
                        type="button"
                        onClick={() => void testExternalChannel(m.id)}
                        disabled={isTesting || isBusy}
                        className="inline-flex min-h-[40px] items-center gap-1 rounded-md border border-strong px-2 text-[10px] min-[480px]:h-8 min-[480px]:min-h-0 text-ink-secondary hover:text-ink-primary disabled:opacity-40"
                      >
                        {isTesting ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                        {tr("Test")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => openConfigure(m.id)}
                      aria-expanded={expanded}
                      className="inline-flex min-h-[40px] items-center gap-1 rounded-md border border-strong px-2 text-[10px] min-[480px]:h-8 min-[480px]:min-h-0 text-ink-secondary hover:text-ink-primary"
                    >
                      <Pencil className="h-3 w-3" />
                      {tr("Configure")}
                    </button>
                    <Switch
                      checked={enabled}
                      onCheckedChange={(checked) => toggleExternalChannel(m.id, checked)}
                      disabled={prefsDisabled || isBusy}
                      ariaLabel={tr("{label} notification channel", { label: m.label })}
                    />
                  </div>
                </div>
                {expanded ? (
                  <div className="mt-2.5 space-y-2 rounded-lg border border-subtle bg-main p-2.5" data-testid={`inline-configure-channel-${m.id}`}>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="block space-y-1">
                        <span className={labelClass}>{tr("Bot Token")}</span>
                        <input
                          type="password"
                          autoFocus
                          value={tokenInput}
                          onChange={(e) => setTokenInput(e.target.value)}
                          placeholder={
                            st?.token_configured
                              ? tr("Saved ({source}) — leave blank to keep", { source: st.token_source || tr("host") })
                              : tr(m.tokenPlaceholder)
                          }
                          aria-label={tr("{label} bot token", { label: m.label })}
                          spellCheck={false}
                          className={inputClass}
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className={labelClass}>{tr(m.targetLabel)}</span>
                        <input
                          value={targetInput}
                          onChange={(e) => setTargetInput(e.target.value)}
                          placeholder={tr(m.targetPlaceholder)}
                          aria-label={tr("{label} {targetLabel}", { label: m.label, targetLabel: tr(m.targetLabel) })}
                          spellCheck={false}
                          className={inputClass}
                        />
                      </label>
                    </div>
                    <p className="text-[9px] text-ink-dim">
                      {tr("Stored in host vault on")} {hostDisplay}. {tr(m.setupHint)}
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <div>
                        {st?.token_source === "vault" ? (
                          <button
                            type="button"
                            onClick={() => void saveExternalConfig(m.id, { clearToken: true })}
                            disabled={isBusy}
                            className="rounded-md px-2 py-1 text-[10px] text-ink-muted hover:text-danger disabled:opacity-40"
                          >
                            {tr("Remove token")}
                          </button>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfiguring("")}
                          className="rounded-md px-3 py-1.5 text-[10px] text-ink-muted hover:text-ink-primary"
                        >
                          {tr("Cancel")}
                        </button>
                        <button
                          type="button"
                          onClick={() => void saveExternalConfig(m.id)}
                          disabled={isBusy || (!tokenInput.trim() && !st?.token_configured && !targetInput.trim())}
                          className="rounded-md bg-accent px-3 py-1.5 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim"
                        >
                          {isBusy ? tr("saving…") : tr("Save")}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      </section>

      <details className="rounded-xl border border-subtle bg-surface p-3" data-testid="notification-categories-card">
        <summary className="cursor-pointer select-none text-[10px] uppercase tracking-wider text-ink-muted">{tr("Event Categories")}</summary>
        <p className="mt-1 text-[10px] text-ink-dim">{tr("Choose which event types trigger each channel.")}</p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[26rem] border-collapse text-left text-[10px]">
            <thead>
              <tr className="text-ink-dim">
                <th className="py-1 pr-2 font-normal uppercase tracking-wider">{tr("Event")}</th>
                <th className="px-1 py-1 text-center font-normal uppercase tracking-wider">{tr("In-App")}</th>
                <th className="px-1 py-1 text-center font-normal uppercase tracking-wider">{tr("System")}</th>
                <th className="px-1 py-1 text-center font-normal uppercase tracking-wider">{tr("Telegram")}</th>
                <th className="px-1 py-1 text-center font-normal uppercase tracking-wider">{tr("Discord")}</th>
              </tr>
            </thead>
            <tbody>
              {NOTIFICATION_TYPE_ORDER.map((type) => {
                const sysOn = desktop
                  ? channelRow(effectivePrefs, type, "desktop")
                  : channelRow(effectivePrefs, type, "web_push");
                return (
                  <tr key={type} className="border-t border-subtle" data-testid={`notification-type-${type}`}>
                    <th className="py-1.5 pr-2 font-normal text-ink-secondary">{tr(TYPE_LABEL[type] || type)}</th>
                    <td className="px-1 py-1.5 text-center">
                      <Switch
                        checked={channelRow(effectivePrefs, type, "in_app")}
                        onCheckedChange={(checked) => updateTypeChannel(type, "in_app", checked)}
                        disabled={prefsDisabled}
                        ariaLabel={tr("{type} on In-App", { type: tr(TYPE_LABEL[type] || type) })}
                      />
                    </td>
                    <td className="px-1 py-1.5 text-center">
                      <Switch
                        checked={sysOn}
                        onCheckedChange={(checked) => updateTypeSystem(type, checked)}
                        disabled={prefsDisabled}
                        ariaLabel={tr("{type} on System", { type: tr(TYPE_LABEL[type] || type) })}
                      />
                    </td>
                    <td className="px-1 py-1.5 text-center">
                      <Switch
                        checked={channelRow(effectivePrefs, type, "telegram")}
                        onCheckedChange={(checked) => updateTypeChannel(type, "telegram", checked)}
                        disabled={prefsDisabled}
                        ariaLabel={tr("{type} on Telegram", { type: tr(TYPE_LABEL[type] || type) })}
                      />
                    </td>
                    <td className="px-1 py-1.5 text-center">
                      <Switch
                        checked={channelRow(effectivePrefs, type, "discord")}
                        onCheckedChange={(checked) => updateTypeChannel(type, "discord", checked)}
                        disabled={prefsDisabled}
                        ariaLabel={tr("{type} on Discord", { type: tr(TYPE_LABEL[type] || type) })}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>

      <section className="rounded-xl border border-subtle bg-surface p-3" data-testid="notification-quiet-card">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Quiet Hours")}</h3>
            <p className="mt-1 text-[10px] text-ink-dim">
              {tr("Silence non-urgent delivery outside your attention window")}{effectivePrefs.quiet_hours.timezone ? ` (${effectivePrefs.quiet_hours.timezone})` : ""}.
            </p>
          </div>
          <Switch
            checked={effectivePrefs.quiet_hours.enabled}
            onCheckedChange={(checked) => saveQuiet({ enabled: checked })}
            disabled={prefsDisabled}
            ariaLabel={tr("Quiet hours")}
          />
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className={labelClass}>{tr("Start")}</span>
            <input
              type="time"
              value={effectivePrefs.quiet_hours.start}
              disabled={prefsDisabled}
              data-testid="quiet-start"
              onChange={(event) => updateQuietLocal({ start: event.target.value })}
              onBlur={(event) => saveQuiet({ start: event.target.value })}
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className={labelClass}>{tr("End")}</span>
            <input
              type="time"
              value={effectivePrefs.quiet_hours.end}
              disabled={prefsDisabled}
              data-testid="quiet-end"
              onChange={(event) => updateQuietLocal({ end: event.target.value })}
              onBlur={(event) => saveQuiet({ end: event.target.value })}
              className={inputClass}
            />
          </label>
        </div>
        <label className="mt-3 flex min-h-11 items-center justify-between gap-3 rounded-md border border-subtle bg-main px-3 py-2 text-[11px] text-ink-secondary md:min-h-9">
          <span>{tr("Allow urgent & approvals during quiet hours")}</span>
          <Switch
            checked={effectivePrefs.quiet_hours.allow_urgent}
            onCheckedChange={(checked) => saveQuiet({ allow_urgent: checked })}
            disabled={prefsDisabled}
            ariaLabel={tr("Allow urgent and approvals during quiet hours")}
          />
        </label>
      </section>

      {(pushNote || prefsNote) && (
        <div aria-live="polite" className="space-y-1">
          {pushNote && (
            <p className={`rounded-md border px-2.5 py-2 text-[11px] ${pushNoteError ? "border-danger/50 text-danger" : "border-subtle text-ink-dim"}`}>
              {pushNote}
            </p>
          )}
          {prefsNote && (
            <p className={`rounded-md border px-2.5 py-2 text-[11px] ${prefsNoteError ? "border-danger/50 text-danger" : "border-subtle text-ink-dim"}`}>
              {prefsNote}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
