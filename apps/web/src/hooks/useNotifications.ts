import { useCallback, useEffect, useRef, useState } from "react";
import type { KlankerInstance, NotificationItem, NotificationPrefs, RelayEvent } from "../types/klanker";
import { api, notifyWhenUnfocused, unfocusedNow } from "../services/api";
import { getPushSubscription, isTauriDesktop } from "../push";
import {
  notificationChannelEnabled,
  notificationEventItem,
  unreadNotificationCount,
  upsertNotification,
} from "../notifications";
import { claimApprovalOsNotification } from "../approvalNotifyDedupe";

export interface NotificationToast {
  title: string;
  body: string;
  severity: string;
  notification: NotificationItem;
}

function visibleAndFocused(): boolean {
  try {
    return typeof document !== "undefined" && !document.hidden && document.hasFocus();
  } catch {
    return false;
  }
}

function eventString(payload: Record<string, unknown>, key: string): string {
  return typeof payload[key] === "string" ? String(payload[key]) : "";
}

/** Unified notification feed + live `/v1/events` reducer for one instance
 *  and workspace. The center list is deliberately independent from team-inbox
 *  handoff unread counts. */
export function useNotifications(args: {
  instance: KlankerInstance | null;
  workspace?: string;
  enabled?: boolean;
  limit?: number;
  onToast?: (toast: NotificationToast) => void;
}): {
  items: NotificationItem[];
  unreadCount: number;
  loading: boolean;
  error: string | null;
  prefs: NotificationPrefs | null;
  refresh: () => Promise<void>;
  markRead: (id: string, read?: boolean) => Promise<void>;
  dismiss: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  handleRelayEvent: (ev: RelayEvent) => void;
  handleStreamHealth: (healthy: boolean) => void;
} {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);

  const instanceRef = useRef(args.instance);
  const workspaceRef = useRef(args.workspace || "");
  const enabledRef = useRef(args.enabled !== false);
  const limitRef = useRef(args.limit || 100);
  const onToastRef = useRef(args.onToast);
  const itemsRef = useRef(items);
  const prefsRef = useRef(prefs);
  const streamHealthyRef = useRef(false);
  const fetchSeq = useRef(0);

  instanceRef.current = args.instance;
  workspaceRef.current = args.workspace || "";
  enabledRef.current = args.enabled !== false;
  limitRef.current = args.limit || 100;
  onToastRef.current = args.onToast;
  itemsRef.current = items;
  prefsRef.current = prefs;

  const applyItems = useCallback((next: NotificationItem[] | ((current: NotificationItem[]) => NotificationItem[])) => {
    const resolved = typeof next === "function" ? next(itemsRef.current) : next;
    itemsRef.current = resolved;
    setItems(resolved);
    setUnreadCount(unreadNotificationCount(resolved));
  }, []);

  const refresh = useCallback(async () => {
    const inst = instanceRef.current;
    if (!inst || !enabledRef.current) {
      applyItems([]);
      setPrefs(null);
      setError(null);
      setLoading(false);
      return;
    }
    const mine = ++fetchSeq.current;
    setLoading(true);
    try {
      const workspace = workspaceRef.current || undefined;
      const [feed, nextPrefs] = await Promise.all([
        api.listNotifications(inst, { workspace, limit: limitRef.current }),
        api.getNotificationPrefs(inst).catch(() => null),
      ]);
      if (mine !== fetchSeq.current) return;
      const visible = feed.items.filter((item) => !item.dismissed);
      applyItems(visible);
      setPrefs(nextPrefs);
      setError(null);
    } catch (e) {
      if (mine === fetchSeq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mine === fetchSeq.current) setLoading(false);
    }
  }, [applyItems]);

  useEffect(() => {
    streamHealthyRef.current = false;
    void refresh();
  }, [args.instance?.id, args.workspace, args.enabled, refresh]);

  const handleStreamHealth = useCallback((healthy: boolean) => {
    const wasHealthy = streamHealthyRef.current;
    streamHealthyRef.current = healthy;
    if (healthy && !wasHealthy) void refresh();
  }, [refresh]);

  const markRead = useCallback(async (id: string, read = true) => {
    const inst = instanceRef.current;
    if (!inst) return;
    applyItems((current) => current.map((item) => (
      item.id === id
        ? { ...item, read, read_at: read ? item.read_at || new Date().toISOString() : undefined }
        : item
    )));
    try {
      const updated = await api.markNotificationRead(inst, id, read, workspaceRef.current || undefined);
      if (updated) applyItems((current) => upsertNotification(current, updated));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    }
  }, [applyItems, refresh]);

  const dismiss = useCallback(async (id: string) => {
    const inst = instanceRef.current;
    if (!inst) return;
    applyItems((current) => current.filter((item) => item.id !== id));
    try {
      await api.dismissNotification(inst, id, workspaceRef.current || undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    }
  }, [applyItems, refresh]);

  const markAllRead = useCallback(async () => {
    const inst = instanceRef.current;
    if (!inst || unreadNotificationCount(itemsRef.current) === 0) return;
    const now = new Date().toISOString();
    applyItems((current) => current.map((item) => ({ ...item, read: true, read_at: item.read_at || now })));
    try {
      await api.markAllNotificationsRead(inst, workspaceRef.current || undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    }
  }, [applyItems, refresh]);

  const notifyForNewItem = useCallback((item: NotificationItem) => {
    const currentPrefs = prefsRef.current;
    if (visibleAndFocused()) {
      if (notificationChannelEnabled(currentPrefs, item.type, "in_app")) {
        onToastRef.current?.({
          title: item.title,
          body: item.body,
          severity: item.severity,
          notification: item,
        });
      }
      return;
    }

    if (!notificationChannelEnabled(currentPrefs, item.type, "desktop")) return;
    const tag = item.type === "approval"
      ? `approval:${item.ref_id || item.id}`
      : `notif:${item.id}`;
    const deliver = () => {
      if (item.type === "approval" && !claimApprovalOsNotification([item.ref_id, item.id])) return;
      void notifyWhenUnfocused(item.title, item.body, { tag });
    };

    if (isTauriDesktop()) {
      deliver();
      return;
    }
    // A live Web Push endpoint means sw.js receives the server push too.
    // Suppress the browser-local duplicate; Tauri above still uses native OS
    // notifications because browser push is unavailable there.
    const webPushWillDeliver = notificationChannelEnabled(currentPrefs, item.type, "web_push");
    void getPushSubscription(1200).then((sub) => {
      if ((!sub || !webPushWillDeliver) && unfocusedNow()) deliver();
    }).catch(() => {
      if (unfocusedNow()) deliver();
    });
  }, []);

  const handleRelayEvent = useCallback((ev: RelayEvent) => {
    if (!["notif.created", "notif.updated", "notif.read", "notif.changed"].includes(ev.kind)) return;

    if (ev.kind === "notif.read") {
      const id = eventString(ev.payload, "id");
      if (id) {
        const read = typeof ev.payload.read === "boolean" ? ev.payload.read : true;
        applyItems((current) => current.map((item) => item.id === id ? { ...item, read } : item));
        return;
      }
    }

    const nested = ev.payload.notification ?? ev.payload.item ?? ev.payload.notif;
    const fullWireItem = nested !== undefined || typeof ev.payload.title === "string" || typeof ev.payload.type === "string";
    const item = fullWireItem ? notificationEventItem(ev.payload) : null;
    if (!item) {
      // Partial lifecycle frames carry only ids/flags. Never normalize those
      // into fake rows that clobber titles; refresh preserves the visible list.
      void refresh();
      return;
    }
    if (!item.workspace && ev.workspace) item.workspace = ev.workspace;
    const selectedWorkspace = workspaceRef.current;
    if (selectedWorkspace && item.workspace && item.workspace !== selectedWorkspace) return;

    if (item.dismissed) {
      applyItems((current) => current.filter((row) => row.id !== item.id));
    } else {
      const existing = itemsRef.current.find((row) => row.id === item.id);
      const isNewUnread = ev.kind === "notif.created" && !existing && !item.read;
      applyItems((current) => upsertNotification(current, item));
      if (isNewUnread) notifyForNewItem(item);
    }

    // `changed` can carry partial lifecycle fields (resolved_at, type-specific
    // payloads). Refresh in the background without clearing visible rows.
    if (ev.kind === "notif.changed") void refresh();
  }, [applyItems, notifyForNewItem, refresh]);

  return {
    items,
    unreadCount,
    loading,
    error,
    prefs,
    refresh,
    markRead,
    dismiss,
    markAllRead,
    handleRelayEvent,
    handleStreamHealth,
  };
}
