import { useEffect, useMemo, useState } from "react";
import type { KlankerInstance, NotificationChannel, NotificationPrefs } from "../types/klanker";
import { api } from "../services/api";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TYPE_ORDER,
  defaultNotificationPrefs,
  notificationChannelEnabled,
} from "../notifications";
import { getPushSubscription, isIosNeedsHomeScreen, isTauriDesktop, pushUnavailableReason, subscribePush, unsubscribePush } from "../push";
import { Switch } from "./ui/Switch";
import { inputClass, labelClass } from "./ui/inputClass";

const CHANNEL_LABEL: Record<NotificationChannel, string> = {
  in_app: "In-App",
  web_push: "Web Push",
  desktop: "Desktop OS",
  telegram: "Telegram",
  discord: "Discord",
};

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

/** Unified notification preferences plus the honest per-device Web Push
 *  control. Relay prefs are server-side delivery policy; the push toggle only
 *  controls this browser's endpoint. */
export function NotificationSettings({
  instance,
  workspace,
  persona,
}: {
  instance?: KlankerInstance | null;
  workspace?: string;
  persona?: string;
}) {
  const fallbackPrefs = useMemo(() => defaultNotificationPrefs(localTimezone()), []);
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [prefsLoading, setPrefsLoading] = useState(false);
  const [prefsUnsupported, setPrefsUnsupported] = useState(false);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [prefsNote, setPrefsNote] = useState<string | null>(null);
  const [prefsNoteError, setPrefsNoteError] = useState(false);
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNote, setPushNote] = useState<string | null>(null);
  const [pushNoteError, setPushNoteError] = useState(false);
  const desktop = isTauriDesktop();
  const pushBlockedReason = pushUnavailableReason();

  useEffect(() => {
    if (!instance) {
      setPrefs(null);
      setPrefsUnsupported(false);
      return;
    }
    let stop = false;
    setPrefsLoading(true);
    setPrefsNote(null);
    setPrefsNoteError(false);
    void api.getNotificationPrefs(instance)
      .then((row) => {
        if (stop) return;
        if (row) {
          setPrefs({
            ...row,
            quiet_hours: {
              ...row.quiet_hours,
              timezone: row.quiet_hours.timezone || localTimezone(),
            },
          });
          setPrefsUnsupported(false);
        } else {
          setPrefs(null);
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

  const savePrefs = async (next: NotificationPrefs, successNote = "notification preferences saved") => {
    if (!instance || !prefs) return;
    const before = prefs;
    setPrefs(next);
    setPrefsBusy(true);
    setPrefsNote(null);
    setPrefsNoteError(false);
    try {
      const saved = await api.saveNotificationPrefs(instance, next);
      setPrefs({
        ...saved,
        quiet_hours: {
          ...saved.quiet_hours,
          timezone: saved.quiet_hours.timezone || next.quiet_hours.timezone || localTimezone(),
        },
      });
      setPrefsNote(successNote);
    } catch (e) {
      setPrefs(before);
      setPrefsNote(`save failed: ${e instanceof Error ? e.message : e}`);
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

  const updateTypeChannel = (type: string, channel: NotificationChannel, checked: boolean) => {
    const next = clonePrefs(effectivePrefs);
    next.types[type] = {
      ...next.channels,
      ...(next.types[type] || {}),
      [channel]: checked,
    };
    void savePrefs(next);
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
      setPushNote(`Web Push off: ${pushBlockedReason}`);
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
            ? "Web Push off — removed from this device and relay."
            : "Web Push was already off on this device."
        );
        return;
      }
      const result = await subscribePush(instance, workspace, persona);
      if (result.ok) {
        setPushOn(true);
        setPushNote("Web Push is active on this browser — enabled notification categories reach this device while the app is closed.");
      } else {
        setPushOn(false);
        setPushNote(`Web Push off: ${result.reason}`);
        setPushNoteError(true);
      }
    } catch (e) {
      setPushNote(`Web Push failed: ${e instanceof Error ? e.message : e}`);
      setPushNoteError(true);
    } finally {
      setPushBusy(false);
    }
  };

  if (!instance) {
    return <p className="p-4 text-[10px] text-ink-dim">no instance selected.</p>;
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-3" data-testid="notification-settings">
      <section className="rounded-md border border-subtle p-3" data-testid="notification-channels-card">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-[10px] uppercase tracking-wider text-ink-muted">Delivery Channels</h3>
            <p className="mt-1 text-[10px] text-ink-dim">One notification event — pick which channels deliver it.</p>
          </div>
          {prefsBusy && <span className="text-[10px] text-ink-dim">saving…</span>}
        </div>
        {prefsLoading && <p className="mt-3 text-[10px] text-ink-dim">loading notification preferences…</p>}
        {prefsUnsupported && (
          <p className="mt-3 rounded-md border border-subtle px-2.5 py-2 text-[11px] text-ink-dim" data-testid="notification-prefs-unsupported">
            Notification preferences are unavailable on this relay — older relay or workspace guest access.
          </p>
        )}
        <div className="mt-3 grid gap-1.5 sm:grid-cols-2">
          {NOTIFICATION_CHANNELS.map((channel) => (
            <label
              key={channel}
              className="flex min-h-11 items-center justify-between gap-3 rounded-md border border-subtle bg-surface px-3 py-2 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary md:min-h-9"
            >
              <span>{CHANNEL_LABEL[channel]}</span>
              <Switch
                checked={effectivePrefs.channels[channel]}
                onCheckedChange={(checked) => updateChannel(channel, checked)}
                disabled={prefsDisabled}
                ariaLabel={`${CHANNEL_LABEL[channel]} notification channel`}
              />
            </label>
          ))}
        </div>
      </section>

      <details open className="rounded-md border border-subtle p-3" data-testid="notification-categories-card">
        <summary className="cursor-pointer select-none text-[10px] uppercase tracking-wider text-ink-muted">Event Categories</summary>
        <p className="mt-1 text-[10px] text-ink-dim">Per-category delivery switches for each channel.</p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[31rem] border-collapse text-left text-[10px]">
            <thead>
              <tr className="text-ink-dim">
                <th className="py-1 pr-2 font-normal uppercase tracking-wider">Event</th>
                {NOTIFICATION_CHANNELS.map((channel) => (
                  <th key={channel} className="px-1 py-1 text-center font-normal uppercase tracking-wider">
                    {CHANNEL_LABEL[channel]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {NOTIFICATION_TYPE_ORDER.map((type) => (
                <tr key={type} className="border-t border-subtle" data-testid={`notification-type-${type}`}>
                  <th className="py-1.5 pr-2 font-normal text-ink-secondary">{TYPE_LABEL[type] || type}</th>
                  {NOTIFICATION_CHANNELS.map((channel) => (
                    <td key={channel} className="px-1 py-1.5 text-center">
                      <Switch
                        checked={channelRow(effectivePrefs, type, channel)}
                        onCheckedChange={(checked) => updateTypeChannel(type, channel, checked)}
                        disabled={prefsDisabled}
                        ariaLabel={`${TYPE_LABEL[type] || type} on ${CHANNEL_LABEL[channel]}`}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <section className="rounded-md border border-subtle p-3" data-testid="notification-quiet-card">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[10px] uppercase tracking-wider text-ink-muted">Quiet Hours</h3>
            <p className="mt-1 text-[10px] text-ink-dim">
              Silence non-urgent delivery outside your attention window{effectivePrefs.quiet_hours.timezone ? ` (${effectivePrefs.quiet_hours.timezone})` : ""}.
            </p>
          </div>
          <Switch
            checked={effectivePrefs.quiet_hours.enabled}
            onCheckedChange={(checked) => saveQuiet({ enabled: checked })}
            disabled={prefsDisabled}
            ariaLabel="Quiet hours"
          />
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className={labelClass}>Start</span>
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
            <span className={labelClass}>End</span>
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
        <label className="mt-3 flex min-h-11 items-center justify-between gap-3 rounded-md border border-subtle bg-surface px-3 py-2 text-[11px] text-ink-secondary md:min-h-9">
          <span>Allow urgent &amp; approvals during quiet hours</span>
          <Switch
            checked={effectivePrefs.quiet_hours.allow_urgent}
            onCheckedChange={(checked) => saveQuiet({ allow_urgent: checked })}
            disabled={prefsDisabled}
            ariaLabel="Allow urgent and approvals during quiet hours"
          />
        </label>
      </section>

      <section className="rounded-md border border-subtle p-3" data-testid="notification-push-card">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[10px] uppercase tracking-wider text-ink-muted">This Device — Web Push (PWA)</h3>
            <p className="mt-1 text-[10px] text-ink-dim">
              {pushOn
                ? "Web Push is active on this browser — enabled notification categories reach this device while the app is closed."
                : "Web Push is off on this browser. Enable it to receive enabled categories while the app is closed."}
            </p>
          </div>
          <Switch
            checked={!!pushOn}
            onCheckedChange={(checked) => void togglePush(checked)}
            disabled={pushBusy || pushOn === null || !!pushBlockedReason}
            ariaLabel="Web Push on this device"
          />
        </div>
        {desktop ? (
          <p className="mt-2 rounded-md border border-subtle px-2.5 py-2 text-[10px] text-ink-dim" data-testid="notification-tauri-note">
            Desktop uses native OS notifications directly — browser Web Push isn't needed here.
          </p>
        ) : (
          <p className="mt-2 rounded-md border border-subtle px-2.5 py-2 text-[10px] text-ink-dim" data-testid="notification-ios-hint">
            iOS Safari: add Klanker to your Home Screen first (iOS 16.4+), then open the installed app to enable Web Push.
          </p>
        )}
        {!desktop && pushBlockedReason && (
          <p className="mt-2 text-[10px] text-danger">{pushBlockedReason}</p>
        )}
        {isIosNeedsHomeScreen() && !desktop && (
          <p className="mt-2 text-[10px] text-ink-muted">This device is not running as an installed Home Screen app yet.</p>
        )}
        {(pushNote || prefsNote) && (
          <div aria-live="polite" className="mt-2 space-y-1">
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
      </section>
    </div>
  );
}
