import type {
  NotificationChannel,
  NotificationItem,
  NotificationPrefs,
  NotificationType,
} from "./types/klanker";

export const NOTIFICATION_CHANNELS: NotificationChannel[] = ["in_app", "web_push", "desktop", "telegram", "discord"];

export const NOTIFICATION_TYPE_ORDER: NotificationType[] = [
  "approval",
  "reminder",
  "routine",
  "alert",
  "failure",
  "webhook",
  "bg_job",
  "handoff",
];

const KNOWN_TYPES = new Set<string>([...NOTIFICATION_TYPE_ORDER, "system", "turn"]);

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function bool(v: unknown, fallback = false): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function num(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const asNum = Number(v);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return 0;
}

export function defaultNotificationPrefs(timezone = ""): NotificationPrefs {
  return {
    channels: {
      in_app: true,
      web_push: true,
      desktop: true,
      telegram: false,
      discord: false,
    },
    types: {},
    targets: { telegram: "", discord: "" },
    quiet_hours: {
      enabled: false,
      start: "22:00",
      end: "08:00",
      timezone,
      allow_urgent: true,
    },
  };
}

function normalizeChannelMap(raw: unknown, fallback: Record<NotificationChannel, boolean>): Record<NotificationChannel, boolean> {
  const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    in_app: bool(row.in_app, fallback.in_app),
    web_push: bool(row.web_push, fallback.web_push),
    desktop: bool(row.desktop, fallback.desktop),
    telegram: bool(row.telegram, fallback.telegram),
    discord: bool(row.discord, fallback.discord),
  };
}

export function normalizeNotificationPrefs(raw: unknown): NotificationPrefs {
  const outer = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const source = (
    outer.prefs && typeof outer.prefs === "object" ? outer.prefs : outer
  ) as Record<string, unknown>;
  const base = defaultNotificationPrefs(str((source.quiet_hours as Record<string, unknown> | undefined)?.timezone));
  const channels = normalizeChannelMap(source.channels, base.channels);
  const rawTypes = (source.types && typeof source.types === "object" ? source.types : {}) as Record<string, unknown>;
  const types: NotificationPrefs["types"] = {};
  for (const [type, value] of Object.entries(rawTypes)) {
    types[type] = normalizeChannelMap(value, channels);
  }
  const targets = (source.targets && typeof source.targets === "object" ? source.targets : {}) as Record<string, unknown>;
  const quiet = (source.quiet_hours && typeof source.quiet_hours === "object" ? source.quiet_hours : {}) as Record<string, unknown>;
  return {
    channels,
    types,
    targets: {
      telegram: str(targets.telegram),
      discord: str(targets.discord),
    },
    quiet_hours: {
      enabled: bool(quiet.enabled),
      start: str(quiet.start) || "22:00",
      end: str(quiet.end) || "08:00",
      timezone: str(quiet.timezone),
      allow_urgent: bool(quiet.allow_urgent, true),
    },
  };
}

export function notificationChannelEnabled(prefs: NotificationPrefs | null, type: string, channel: NotificationChannel): boolean {
  if (!prefs) return true;
  return prefs.types[type]?.[channel] ?? prefs.channels[channel] ?? true;
}

export function normalizeNotificationItem(raw: unknown): NotificationItem | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = str(row.id);
  if (!id) return null;
  const created = str(row.created_at) || str(row.createdAt) || "";
  let ts = num(row.ts);
  if (!ts && created) ts = num(created);
  const typeRaw = str(row.type) || "system";
  const type = (KNOWN_TYPES.has(typeRaw) ? typeRaw : "system") as NotificationType;
  const body = str(row.body);
  return {
    id,
    ts,
    created_at: created || (ts ? new Date(ts * 1000).toISOString() : ""),
    type,
    severity: str(row.severity) || "info",
    title: str(row.title) || body || "Notification",
    body,
    url: str(row.url),
    workspace: str(row.workspace),
    ...(str(row.scope) === "user" || str(row.scope) === "workspace" ? { scope: str(row.scope) as "user" | "workspace" } : {}),
    persona: str(row.persona) || undefined,
    session: str(row.session) || undefined,
    source: str(row.source) || undefined,
    dedupe_key: str(row.dedupe_key) || undefined,
    ref_id: str(row.ref_id) || str(row.refId) || undefined,
    read: bool(row.read, Boolean(str(row.read_at))),
    read_at: str(row.read_at) || undefined,
    dismissed: bool(row.dismissed),
    resolved_at: str(row.resolved_at) || undefined,
  };
}

export function upsertNotification(items: NotificationItem[], next: NotificationItem): NotificationItem[] {
  const idx = items.findIndex((item) => item.id === next.id);
  if (idx < 0) return [next, ...items];
  const copy = [...items];
  copy[idx] = { ...copy[idx], ...next };
  return copy;
}

/** Approvals, questions and failed turns count under "Needs you" as long as
 *  they are open there, so their entry in the activity never counts again. */
export function unreadNotificationCount(items: NotificationItem[]): number {
  return items.filter((item) => !item.read && !item.dismissed && item.type !== "approval" && !item.dedupe_key?.startsWith("waiting:")).length;
}

export function notificationEventItem(payload: Record<string, unknown>): NotificationItem | null {
  const nested = payload.notification ?? payload.item ?? payload.notif;
  return normalizeNotificationItem(nested ?? payload);
}
