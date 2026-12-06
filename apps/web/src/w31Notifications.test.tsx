import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { NotificationCenter } from "./components/NotificationCenter.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import { useNotifications } from "./hooks/useNotifications.ts";
import { api, notify } from "./services/api.ts";
import { defaultNotificationPrefs } from "./notifications.ts";
import { unsubscribePush } from "./push.ts";
import type { KlankerInstance, NotificationItem, NotificationPrefs } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

function rawNotification(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "n1",
    ts: Math.floor(Date.now() / 1000),
    created_at: new Date().toISOString(),
    type: "reminder",
    severity: "info",
    title: "Reminder title",
    body: "Reminder body",
    url: "",
    workspace: "alpha",
    read: false,
    ...overrides,
  };
}

function item(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: "n1",
    ts: Math.floor(Date.now() / 1000),
    created_at: new Date().toISOString(),
    type: "reminder",
    severity: "info",
    title: "Reminder title",
    body: "Reminder body",
    url: "",
    workspace: "alpha",
    read: false,
    ...overrides,
  };
}

function prefsFixture(): NotificationPrefs {
  const prefs = defaultNotificationPrefs("Europe/Berlin");
  prefs.types = {
    bg_job: { ...prefs.channels, telegram: false },
  };
  return prefs;
}

async function flush(ms = 50): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  await flush();
  return {
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

function installPushEnvironment(endpoint = "https://push.example/sub/1") {
  let unsubscribed = false;
  const sub = {
    endpoint,
    unsubscribe: async () => {
      unsubscribed = true;
      return true;
    },
    toJSON: () => ({ endpoint, keys: {} }),
  };
  const registration = {
    pushManager: {
      getSubscription: async () => sub,
      subscribe: async () => sub,
    },
  };
  Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true });
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "serviceWorker", {
    value: {
      getRegistration: async () => registration,
      register: async () => registration,
      ready: Promise.resolve(registration),
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "Notification", {
    value: { permission: "granted", requestPermission: async () => "granted" },
    configurable: true,
    writable: true,
  });
  return {
    sub,
    wasUnsubscribed: () => unsubscribed,
  };
}

function text(): string {
  return document.body.textContent || "";
}

describe("W31 notification relay API", () => {
  it("lists workspace notifications, degrades older-relay 404 to an empty feed, and writes lifecycle actions", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes("/v1/workspaces/alpha/notifications?")) {
        return new Response(JSON.stringify({ items: [rawNotification()], unread_count: 1, total: 1 }), { status: 200 });
      }
      if (url.endsWith("/notifications/n1/read")) return new Response(JSON.stringify({ item: rawNotification({ read: true }) }), { status: 200 });
      if (url.endsWith("/notifications/n1/dismiss")) return new Response(JSON.stringify({ item: rawNotification({ dismissed: true }) }), { status: 200 });
      if (url.endsWith("/notifications/read-all")) return new Response(JSON.stringify({ count: 2 }), { status: 200 });
      return new Response("missing", { status: 404 });
    };
    try {
      const feed = await api.listNotifications(inst, { workspace: "alpha", limit: 50 });
      assert.equal(feed.unread_count, 1);
      assert.equal(feed.items[0]?.title, "Reminder title");
      assert.ok(calls[0]?.url.includes("/v1/workspaces/alpha/notifications?limit=50"), calls[0]?.url);

      const read = await api.markNotificationRead(inst, "n1", true, "alpha");
      assert.equal(read?.read, true);
      const readCall = calls.find((c) => c.url.endsWith("/notifications/n1/read"));
      assert.deepEqual(readCall?.body, { read: true });

      const dismissed = await api.dismissNotification(inst, "n1", "alpha");
      assert.equal(dismissed?.dismissed, true);
      assert.equal(await api.markAllNotificationsRead(inst, "alpha"), 2);

      const missing = await api.listNotifications({ ...inst, endpoint: { base_url: "http://127.0.0.1:8787" } } as KlankerInstance, { workspace: "missing" });
      assert.deepEqual(missing, { items: [], unread_count: 0, total: 0 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("GETs and PUTs notification prefs and posts push unsubscribe to the relay route", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith("/v1/notifications/prefs") && method === "GET") {
        return new Response(JSON.stringify(prefsFixture()), { status: 200 });
      }
      if (url.endsWith("/v1/notifications/prefs") && method === "PUT") {
        return new Response(JSON.stringify(prefsFixture()), { status: 200 });
      }
      if (url.endsWith("/v1/push/unsubscribe")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response("missing", { status: 404 });
    };
    try {
      const prefs = await api.getNotificationPrefs(inst);
      assert.equal(prefs?.channels.in_app, true);
      assert.equal(prefs?.types.bg_job?.telegram, false);
      const patch = { channels: { ...prefsFixture().channels, telegram: true } };
      const saved = await api.saveNotificationPrefs(inst, patch);
      assert.equal(saved.channels.in_app, true);
      const put = calls.find((c) => c.method === "PUT");
      assert.deepEqual(put?.body, patch);
      await api.pushUnsubscribe(inst, "https://push.example/sub/1", "alpha");
      const unsub = calls.find((c) => c.url.endsWith("/v1/push/unsubscribe"));
      assert.equal(unsub?.method, "POST");
      assert.deepEqual(unsub?.body, { endpoint: "https://push.example/sub/1", workspace: "alpha" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("browser notify passes tag so duplicate notifications collapse", async () => {
    const seen: { title: string; options?: NotificationOptions }[] = [];
    const OriginalNotification = globalThis.Notification;
    class FakeNotification {
      static permission = "granted";
      constructor(title: string, options?: NotificationOptions) {
        seen.push({ title, options });
      }
    }
    Object.defineProperty(globalThis, "Notification", { value: FakeNotification, configurable: true, writable: true });
    try {
      await notify("title", "body", { tag: "notif:n1" });
      assert.deepEqual(seen[0]?.options, { body: "body", tag: "notif:n1" });
    } finally {
      Object.defineProperty(globalThis, "Notification", { value: OriginalNotification, configurable: true, writable: true });
    }
  });
});

describe("W31 push client", () => {
  it("unsubscribePush drops the browser subscription and invokes server POST /v1/push/unsubscribe", async () => {
    installPushEnvironment();
    const original = api.pushUnsubscribe;
    const calls: { endpoint: string; workspace?: string }[] = [];
    api.pushUnsubscribe = (async (_inst: KlankerInstance, endpoint: string, workspace?: string) => {
      calls.push({ endpoint, workspace });
    }) as typeof api.pushUnsubscribe;
    try {
      const dropped = await unsubscribePush(inst, "alpha", 20);
      assert.equal(dropped, true);
      assert.deepEqual(calls, [{ endpoint: "https://push.example/sub/1", workspace: "alpha" }]);
    } finally {
      api.pushUnsubscribe = original;
    }
  });
});

describe("W31 NotificationCenter", () => {
  it("renders bell badge, filters, marks read/unread, dismisses, marks all and navigates", async () => {
    const rows = [
      item({ id: "n1", title: "Approval needed", type: "approval", read: false }),
      item({ id: "n2", title: "Routine finished", type: "routine", read: true }),
    ];
    const readCalls: [string, boolean][] = [];
    const dismissed: string[] = [];
    let markAll = 0;
    const navigated: string[] = [];
    let openedSettings = 0;
    const r = await renderInDom(
      <NotificationCenter
        items={rows}
        unreadCount={1}
        onMarkRead={(id, read = true) => { readCalls.push([id, read]); }}
        onDismiss={(id) => { dismissed.push(id); }}
        onMarkAllRead={() => { markAll += 1; }}
        onOpenSettings={() => { openedSettings += 1; }}
        onNavigate={(row) => { navigated.push(row.id); }}
      />
    );
    try {
      assert.ok(document.querySelector('[data-testid="notif-bell"]'), "bell missing");
      assert.equal(document.querySelector('[data-testid="notif-badge"]')?.textContent, "1");
      await click(document.querySelector('[data-testid="notif-bell"]') as Element);
      await flush(80);
      assert.ok(document.querySelector('[data-testid="notification-center"]'), "popover missing");
      assert.ok(text().includes("Approval needed"));
      assert.ok(text().includes("Routine finished"));

      await click(document.querySelector('[data-testid="notif-filter-unread"]') as Element);
      await flush(30);
      assert.ok(text().includes("Approval needed"));
      assert.ok(!text().includes("Routine finished"), "read row survived unread filter");
      await click(document.querySelector('[data-testid="notif-filter-all"]') as Element);
      await flush(30);

      await click(document.querySelector('[data-testid="notif-read-n1"]') as Element);
      await click(document.querySelector('[data-testid="notif-dismiss-n2"]') as Element);
      await click(document.querySelector('[data-testid="notif-mark-all"]') as Element);
      assert.deepEqual(readCalls, [["n1", true]]);
      assert.deepEqual(dismissed, ["n2"]);
      assert.equal(markAll, 1);

      await click(document.querySelector('[data-testid="notif-row-n1"]') as Element);
      await flush(30);
      assert.deepEqual(navigated, ["n1"]);
      assert.ok(readCalls.some(([id]) => id === "n1"), "row activation did not mark read");
    } finally {
      r.unmount();
    }
  });

  it("renders clean empty states for All and Unread", async () => {
    const r = await renderInDom(
      <NotificationCenter
        items={[]}
        unreadCount={0}
        onMarkRead={() => {}}
        onDismiss={() => {}}
        onMarkAllRead={() => {}}
        onOpenSettings={() => {}}
      />
    );
    try {
      await click(document.querySelector('[data-testid="notif-bell"]') as Element);
      await flush(80);
      assert.ok(text().includes("No notifications yet"));
      await click(document.querySelector('[data-testid="notif-filter-unread"]') as Element);
      await flush(30);
      assert.ok(text().includes("All caught up"));
      assert.ok((document.querySelector('[data-testid="notif-mark-all"]') as HTMLButtonElement).disabled, "mark-all should disable at zero unread");
    } finally {
      r.unmount();
    }
  });
});

describe("W31 useNotifications live feed", () => {
  it("fetches initial state, applies notif.created/read live, refreshes on SSE reconnect, and toasts focused arrivals", async () => {
    const originalList = api.listNotifications;
    const originalPrefs = api.getNotificationPrefs;
    let listCalls = 0;
    const feedItems: NotificationItem[] = [item({ id: "seed", title: "Seed", read: false })];
    api.listNotifications = (async () => {
      listCalls += 1;
      return { items: feedItems, unread_count: feedItems.filter((n) => !n.read).length, total: feedItems.length };
    }) as typeof api.listNotifications;
    api.getNotificationPrefs = (async () => prefsFixture()) as typeof api.getNotificationPrefs;

    const hookBox: { current: ReturnType<typeof useNotifications> | null } = { current: null };
    const toasts: string[] = [];
    function Harness() {
      hookBox.current = useNotifications({
        instance: inst,
        workspace: "alpha",
        enabled: true,
        onToast: (toast) => { toasts.push(toast.title); },
      });
      return null;
    }
    const originalHasFocus = document.hasFocus;
    Object.defineProperty(document, "hasFocus", { value: () => true, configurable: true });
    const r = await renderInDom(<Harness />);
    try {
      assert.equal(listCalls, 1);
      assert.equal(hookBox.current?.unreadCount, 1);

      await act(async () => {
        hookBox.current?.handleRelayEvent({
          id: 2,
          kind: "notif.created",
          workspace: "alpha",
          ts: Date.now() / 1000,
          payload: { notification: rawNotification({ id: "live", title: "Live arrival", read: false }) },
        });
      });
      assert.equal(hookBox.current?.unreadCount, 2);
      assert.deepEqual(toasts, ["Live arrival"]);

      await act(async () => {
        hookBox.current?.handleRelayEvent({
          id: 3,
          kind: "notif.read",
          workspace: "alpha",
          ts: Date.now() / 1000,
          payload: { id: "live", read: true },
        });
      });
      assert.equal(hookBox.current?.unreadCount, 1);

      await act(async () => {
        hookBox.current?.handleStreamHealth(true);
      });
      await flush(20);
      assert.equal(listCalls, 2, "SSE reconnect did not refresh");
      await act(async () => {
        hookBox.current?.handleStreamHealth(true);
      });
      await flush(20);
      assert.equal(listCalls, 2, "duplicate healthy signal refetched");
      await act(async () => {
        hookBox.current?.handleStreamHealth(false);
        hookBox.current?.handleStreamHealth(true);
      });
      await flush(20);
      assert.equal(listCalls, 3, "reconnect after drop did not refresh");
    } finally {
      Object.defineProperty(document, "hasFocus", { value: originalHasFocus, configurable: true });
      api.listNotifications = originalList;
      api.getNotificationPrefs = originalPrefs;
      r.unmount();
    }
  });
});

describe("W31 Settings notifications tab", () => {
  async function renderSettings(pushEnv = false) {
    if (pushEnv) installPushEnvironment();
    const originalPrefs = api.getNotificationPrefs;
    const originalSave = api.saveNotificationPrefs;
    const originalPushUnsub = api.pushUnsubscribe;
    const originalHost = api.fetchHostInfo;
    const saved: Partial<NotificationPrefs>[] = [];
    const serverUnsub: string[] = [];
    api.getNotificationPrefs = (async () => prefsFixture()) as typeof api.getNotificationPrefs;
    api.saveNotificationPrefs = (async (_inst: KlankerInstance, next: Partial<NotificationPrefs>) => {
      saved.push(JSON.parse(JSON.stringify(next)) as Partial<NotificationPrefs>);
      return { ...prefsFixture(), ...next } as NotificationPrefs;
    }) as typeof api.saveNotificationPrefs;
    api.pushUnsubscribe = (async (_inst: KlankerInstance, endpoint: string) => {
      serverUnsub.push(endpoint);
    }) as typeof api.pushUnsubscribe;
    api.fetchHostInfo = (async () => ({ host_id: "host", host_label: "host" })) as typeof api.fetchHostInfo;
    const r = await renderInDom(
      <SettingsPanel
        settings={{ workspace: "", autostart: false, hub_mode: false }}
        instance={inst}
        workspace="alpha"
        persona="default"
        initialTab="notifications"
        onClose={() => {}}
        onSave={() => {}}
      />
    );
    await flush(100);
    return {
      r,
      saved,
      serverUnsub,
      restore() {
        api.getNotificationPrefs = originalPrefs;
        api.saveNotificationPrefs = originalSave;
        api.pushUnsubscribe = originalPushUnsub;
        api.fetchHostInfo = originalHost;
      },
    };
  }

  it("renders channels, categories, quiet hours, honest PWA copy and saves matrix prefs", async () => {
    const session = await renderSettings(false);
    try {
      assert.ok(text().includes("Delivery Channels"), "channels card missing");
      assert.ok(text().includes("One notification event — pick which channels deliver it."), "channels subtitle missing");
      assert.ok(text().includes("Event Categories"), "categories card missing");
      assert.ok(text().includes("Background job"), "background job category missing");
      assert.ok(text().includes("Quiet Hours"), "quiet hours card missing");
      assert.ok(text().includes("This Device — Web Push (PWA)"), "push card missing");
      assert.ok(text().includes("iOS Safari: add Klanker to your Home Screen first (iOS 16.4+), then open the installed app to enable Web Push."), "iOS hint missing");

      await click(document.querySelector('[aria-label="Telegram notification channel"]') as Element);
      await flush(60);
      assert.equal(session.saved[0]?.channels?.telegram, true, "channel toggle did not PUT prefs");

      await click(document.querySelector('[aria-label="Approval on Discord"]') as Element);
      await flush(60);
      assert.equal(session.saved[1]?.types?.approval?.discord, true, "matrix toggle did not PUT prefs");

      await click(document.querySelector('[aria-label="Quiet hours"]') as Element);
      await flush(60);
      assert.equal(session.saved[2]?.quiet_hours?.enabled, true, "quiet-hours toggle did not PUT prefs");
      assert.ok(document.querySelector('[data-testid="quiet-start"]'), "quiet start input missing");
      assert.ok(document.querySelector('[aria-label="Allow urgent and approvals during quiet hours"]'), "urgent quiet switch missing");
    } finally {
      session.restore();
      session.r.unmount();
    }
  });

  it("unsubscribes this device through the server route and reports the honest removed state", async () => {
    const session = await renderSettings(true);
    try {
      await flush(80);
      const toggle = document.querySelector('[aria-label="Web Push on this device"]') as HTMLElement;
      assert.ok(toggle, "web push switch missing");
      assert.equal(toggle.getAttribute("aria-checked"), "true", "existing browser subscription was not reflected");
      await click(toggle);
      await flush(100);
      assert.deepEqual(session.serverUnsub, ["https://push.example/sub/1"]);
      assert.ok(text().includes("Web Push off — removed from this device and relay."), "honest removal copy missing");
    } finally {
      session.restore();
      session.r.unmount();
    }
  });

  it("keeps channel/category/quiet prefs visible on Tauri desktop while explaining native notifications", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    const session = await renderSettings(false);
    try {
      assert.ok(text().includes("Desktop uses native OS notifications directly — browser Web Push isn't needed here."), "Tauri honesty note missing");
      assert.ok(text().includes("Delivery Channels"), "channels hidden on desktop");
      assert.ok(text().includes("Event Categories"), "categories hidden on desktop");
      assert.ok(text().includes("Quiet Hours"), "quiet hours hidden on desktop");
    } finally {
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      session.restore();
      session.r.unmount();
    }
  });
});
