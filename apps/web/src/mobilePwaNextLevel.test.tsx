import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  OFFLINE_META_KEY,
  readOfflineMetadata,
  resolveConnectionState,
  useReconnectRefresh,
  writeOfflineMetadata,
} from "./lib/connectionState.ts";
import { isNeverCachePath, isShellCacheableRequest, isStaticShellPath } from "./lib/swCachePolicy.ts";
import { hapticSuccess, hapticTap, hapticWarning } from "./lib/haptics.ts";
import { backDismissDepth, resetBackDismissForTests, useBackDismiss } from "./hooks/useBackDismiss.ts";
import { usePullToRefresh } from "./hooks/usePullToRefresh.ts";
import { OfflineBanner } from "./components/OfflineBanner.tsx";
import { PullToRefreshIndicator } from "./components/PullToRefreshIndicator.tsx";
import { Select } from "./components/ui/Select.tsx";

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    html: () => host.innerHTML,
    text: () => host.textContent || "",
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function src(path: string): string {
  return readFileSync(path, "utf-8");
}

function setVibrate(fn: ((pattern: number | number[]) => boolean) | undefined): void {
  Object.defineProperty(window.navigator, "vibrate", { value: fn, configurable: true, writable: true });
}

function setReducedMotion(reduced: boolean): void {
  const impl = (query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }) as MediaQueryList;
  Object.defineProperty(window, "matchMedia", { value: impl, configurable: true, writable: true });
}

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { value, configurable: true, writable: true });
}

async function flush(ms = 25): Promise<void> {
  await act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
}

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  setVibrate(undefined);
  setReducedMotion(false);
  setOnline(true);
  resetBackDismissForTests();
});

describe("connection state model", () => {
  it("distinguishes all four honest states", () => {
    assert.equal(resolveConnectionState({ deviceOnline: true, status: { state: "running" } }), "online");
    assert.equal(resolveConnectionState({ deviceOnline: false, status: { state: "running" } }), "device_offline");
    assert.equal(resolveConnectionState({ deviceOnline: true, status: { state: "warming" } }), "relay_starting");
    assert.equal(resolveConnectionState({ deviceOnline: true, error: "503: backend_starting" }), "relay_starting");
    assert.equal(resolveConnectionState({ deviceOnline: true, status: { state: "stopped", detail: "unreachable" } }), "relay_unreachable");
    assert.equal(resolveConnectionState({ deviceOnline: true, error: new TypeError("Failed to fetch") }), "relay_unreachable");
  });

  it("keeps unknown boot health quiet instead of flashing unreachable", () => {
    assert.equal(resolveConnectionState({ deviceOnline: true, status: null }), "online");
    assert.equal(resolveConnectionState({ deviceOnline: true, status: { state: "incompatible" } }), "online");
  });

  it("runs the reconnect callback only on the offline → online edge", async () => {
    let calls = 0;
    function Probe() {
      const online = useReconnectRefresh(() => { calls += 1; });
      return <div data-testid="online-probe">{online ? "online" : "offline"}</div>;
    }
    setOnline(true);
    const r = await renderInDom(<Probe />);
    try {
      assert.equal(calls, 0);
      setOnline(false);
      await act(async () => window.dispatchEvent(new window.Event("offline")));
      assert.equal(r.text(), "offline");
      setOnline(true);
      await act(async () => window.dispatchEvent(new window.Event("online")));
      assert.equal(r.text(), "online");
      assert.equal(calls, 1);
      await act(async () => window.dispatchEvent(new window.Event("online")));
      assert.equal(calls, 1);
    } finally {
      r.unmount();
    }
  });
});

describe("offline metadata cache boundary", () => {
  it("persists only workspace id/label and Klanker id/name", () => {
    const rows: Array<{ id: string; label: string } & Record<string, unknown>> = [
      { id: "alpha", label: "Alpha", workdir: "C:/secret/path", token: "tok", message: "do not cache" },
    ];
    const klankers = {
      alpha: [
        { id: "nova", name: "Nova", secret: "no", last_message: "never cache me" },
      ],
    };
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    };
    writeOfflineMetadata(rows, klankers, storage);
    const raw = stored.get(OFFLINE_META_KEY) || "";
    assert.ok(raw.includes("Alpha"));
    for (const forbidden of ["C:/secret/path", "tok", "do not cache", "never cache me", "secret", "last_message", "workdir", "token"]) {
      assert.equal(raw.includes(forbidden), false, `offline metadata leaked ${forbidden}`);
    }
    assert.deepEqual(readOfflineMetadata(storage), {
      v: 1,
      workspaces: [{ id: "alpha", label: "Alpha" }],
      klankers: { alpha: [{ id: "nova", name: "Nova" }] },
    });
  });

  it("drops malformed or extra-bearing stored payloads instead of trusting them", () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    };
    stored.set(OFFLINE_META_KEY, JSON.stringify({
      v: 1,
      workspaces: [{ id: "alpha", label: "Alpha", secret: "bad" }, { id: "" }],
      klankers: { alpha: [{ id: "nova", name: "Nova", messages: ["bad"] }] },
    }));
    assert.deepEqual(readOfflineMetadata(storage), {
      v: 1,
      workspaces: [{ id: "alpha", label: "Alpha" }],
      klankers: { alpha: [{ id: "nova", name: "Nova" }] },
    });
    stored.set(OFFLINE_META_KEY, "not json");
    assert.equal(readOfflineMetadata(storage), null);
  });
});

describe("OfflineBanner", () => {
  it("is hidden online, shows exact degraded copy, and exposes a 44px retry only for unreachable relay", async () => {
    const online = await renderInDom(<OfflineBanner state="online" />);
    try {
      assert.equal(online.html(), "");
    } finally {
      online.unmount();
    }

    let retries = 0;
    const meta = {
      v: 1 as const,
      workspaces: [{ id: "alpha", label: "Alpha" }],
      klankers: { alpha: [{ id: "nova", name: "Nova" }] },
    };
    const r = await renderInDom(<OfflineBanner state="relay_unreachable" cachedMeta={meta} onRetry={() => { retries += 1; }} />);
    try {
      assert.ok(r.text().includes("Can't reach Klanker host"));
      assert.ok(r.text().includes("OFFLINE · CACHED"));
      assert.ok(r.text().includes("Alpha · Nova"));
      const retry = r.host.querySelector<HTMLButtonElement>('[data-testid="offline-retry"]');
      assert.ok(retry, "retry button missing");
      assert.ok(retry.className.includes("min-h-[44px]"), "retry is not a 44px touch target");
      retry.click();
      assert.equal(retries, 1);
    } finally {
      r.unmount();
    }

    const offline = await renderInDom(<OfflineBanner state="device_offline" cachedMeta={meta} />);
    try {
      assert.ok(offline.text().includes("You're offline — showing cached navigation"));
      assert.equal(offline.host.querySelector('[data-testid="offline-retry"]'), null);
    } finally {
      offline.unmount();
    }

    const starting = await renderInDom(<OfflineBanner state="relay_starting" />);
    try {
      assert.ok(starting.text().includes("Klanker host is starting up…"));
    } finally {
      starting.unmount();
    }
  });
});

describe("service worker static-shell cache boundary", () => {
  const origin = "https://klanker.example";

  it("allows only same-origin GET navigation and static shell assets", () => {
    assert.equal(isShellCacheableRequest({ url: `${origin}/assets/app.js`, method: "GET" }, origin), true);
    assert.equal(isShellCacheableRequest({ url: `${origin}/?share_text=x`, method: "GET", mode: "navigate" }, origin), false);
    assert.equal(isShellCacheableRequest({ url: `${origin}/icons/icon-192.png`, method: "GET" }, origin), true);
    assert.equal(isShellCacheableRequest({ url: `${origin}/v1/workspaces`, method: "GET" }, origin), false);
    assert.equal(isShellCacheableRequest({ url: `${origin}/health`, method: "GET" }, origin), false);
    assert.equal(isShellCacheableRequest({ url: `${origin}/assets/app.js`, method: "POST" }, origin), false);
    assert.equal(isShellCacheableRequest({ url: `${origin}/api-ish-dynamic`, method: "GET" }, origin), false);
    assert.equal(isShellCacheableRequest({ url: "https://evil.example/assets/app.js", method: "GET" }, origin), false);
  });

  it("never writes token, share, protocol, or query-bearing root URLs into static cache", () => {
    for (const path of [
      "/?token=SECRET",
      "/index.html?token=SECRET",
      "/?share_text=foo",
      "/?share_title=foo",
      "/?protocol=web+klanker%3A%2F%2Fx",
      "/?unrelated=1",
    ]) {
      assert.equal(isShellCacheableRequest({ url: `${origin}${path}`, method: "GET" }, origin), false, `${path} must bypass static cache`);
      assert.equal(isShellCacheableRequest({ url: `${origin}${path}`, method: "GET", mode: "navigate" }, origin), false, `${path} navigate must bypass static cache`);
    }
    assert.equal(isShellCacheableRequest({ url: `${origin}/icons/icon-192.png?token=SECRET`, method: "GET" }, origin), false);
    assert.equal(isShellCacheableRequest({ url: `${origin}/icons/icon-192.png?v=4`, method: "GET" }, origin), true);
  });

  it("keeps the mirror rules explicit in the unbundled worker", () => {
    assert.equal(isNeverCachePath("/v1/notifications"), true);
    assert.equal(isNeverCachePath("/health"), true);
    assert.equal(isStaticShellPath("/assets/index-a1b2.js"), true);
    assert.equal(isStaticShellPath("/v1x/file"), false);
    const sw = src("public/sw.js");
    for (const needle of [
      'pathname.startsWith("/v1/")',
      'pathname === "/health"',
      'request.method === "GET"',
      "staticShellPath(url.pathname)",
      "sensitiveQuery(url)",
      "url.origin === self.location.origin",
      "klanker-shell-v15",
      "refresh.catch(() => undefined)",
    ]) {
      assert.ok(sw.includes(needle), `service worker boundary missing ${needle}`);
    }
    assert.ok(sw.includes("cache.put(event.request, copy)"), "runtime static caching path missing");
  });
});

describe("haptics", () => {
  it("is a strict no-op when navigator.vibrate is absent", () => {
    setVibrate(undefined);
    setReducedMotion(false);
    assert.equal(hapticTap(), false);
    assert.equal(hapticSuccess(), false);
    assert.equal(hapticWarning(), false);
  });

  it("vibrates small patterns when supported", () => {
    const calls: (number | number[])[] = [];
    setVibrate((pattern) => { calls.push(pattern); return true; });
    setReducedMotion(false);
    assert.equal(hapticTap(), true);
    assert.equal(hapticSuccess(), true);
    assert.deepEqual(calls, [8, [10, 24, 10]]);
  });

  it("never vibrates under prefers-reduced-motion", () => {
    let calls = 0;
    setVibrate(() => { calls += 1; return true; });
    setReducedMotion(true);
    assert.equal(hapticTap(), false);
    assert.equal(calls, 0);
  });
});

function BackHarness() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  useBackDismiss(drawerOpen, () => setDrawerOpen(false), { enabled: true });
  useBackDismiss(modalOpen, () => setModalOpen(false), { enabled: true });
  return (
    <div>
      <button type="button" data-testid="open-drawer" onClick={() => setDrawerOpen(true)}>drawer</button>
      <button type="button" data-testid="open-modal" onClick={() => setModalOpen(true)}>modal</button>
      <button type="button" data-testid="close-modal" onClick={() => setModalOpen(false)}>close modal</button>
      <button type="button" data-testid="close-drawer" onClick={() => setDrawerOpen(false)}>close drawer</button>
      <span data-testid="back-state">{`${drawerOpen ? "drawer" : "-"}:${modalOpen ? "modal" : "-"}`}</span>
    </div>
  );
}

async function clickTestId(testId: string): Promise<void> {
  await act(async () => {
    const button = document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    button?.click();
  });
}

describe("useBackDismiss", () => {
  it("closes modal above drawer first, then drawer on the second browser Back", async () => {
    const r = await renderInDom(<BackHarness />);
    try {
      await clickTestId("open-drawer");
      await clickTestId("open-modal");
      assert.equal(backDismissDepth(), 2);
      assert.equal(r.text().includes("drawer:modal"), true);
      await act(async () => {
        window.history.back();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      assert.equal(r.text().includes("drawer:-"), true, "first Back did not close only the modal");
      assert.equal(backDismissDepth(), 1);
      await act(async () => {
        window.history.back();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      assert.equal(r.text().includes("-:-"), true, "second Back did not close the drawer");
      assert.equal(backDismissDepth(), 0);
    } finally {
      r.unmount();
    }
  });

  it("React StrictMode probe effects do not duplicate overlay history markers", async () => {
    const r = await renderInDom(<React.StrictMode><BackHarness /></React.StrictMode>);
    try {
      await clickTestId("open-drawer");
      await clickTestId("open-modal");
      await flush(0);
      assert.equal(backDismissDepth(), 2);
    } finally {
      r.unmount();
    }
  });

  it("out-of-order UI close preserves the upper overlay and reconciles both markers when it closes", async () => {
    const r = await renderInDom(<BackHarness />);
    try {
      await clickTestId("open-drawer");
      await clickTestId("open-modal");
      await clickTestId("close-drawer");
      await flush();
      assert.equal(r.text().includes("-:modal"), true, "closing the lower overlay disturbed the modal");
      assert.equal(backDismissDepth(), 2, "lower ghost marker must remain owned until the upper marker closes");
      await clickTestId("close-modal");
      await flush();
      assert.equal(r.text().includes("-:-"), true);
      assert.equal(backDismissDepth(), 0);
    } finally {
      r.unmount();
    }
  });

  it("UI close reconciles the top marker without closing the overlay underneath", async () => {
    const r = await renderInDom(<BackHarness />);
    try {
      await clickTestId("open-drawer");
      await clickTestId("open-modal");
      await clickTestId("close-modal");
      await flush();
      assert.equal(r.text().includes("drawer:-"), true, "UI close leaked into the drawer");
      assert.equal(backDismissDepth(), 1);
      await act(async () => {
        window.history.back();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      assert.equal(r.text().includes("-:-"), true);
      assert.equal(backDismissDepth(), 0);
    } finally {
      r.unmount();
    }
  });
});

function PullHarness({ onRefresh }: { onRefresh: () => void | Promise<void> }) {
  const pull = usePullToRefresh(onRefresh);
  return (
    <div
      data-testid="pull-lane"
      ref={pull.ref as React.Ref<HTMLDivElement>}
      style={{ overflowY: "auto", maxHeight: 120 }}
      {...pull.bind}
    >
      <PullToRefreshIndicator distance={pull.distance} armed={pull.armed} refreshing={pull.refreshing} />
      <div>lane rows</div>
    </div>
  );
}

function touch(type: "touchstart" | "touchmove" | "touchend", y: number, x = 0): Event {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
  Object.defineProperty(event, "changedTouches", { value: [{ clientX: x, clientY: y }] });
  return event;
}

async function dispatchTouch(el: Element, type: "touchstart" | "touchmove" | "touchend", y: number, x = 0): Promise<void> {
  await act(async () => {
    el.dispatchEvent(touch(type, y, x));
  });
}

describe("usePullToRefresh", () => {
  it("does not fire below the deliberate 64px resistance threshold", async () => {
    let calls = 0;
    const r = await renderInDom(<PullHarness onRefresh={() => { calls += 1; }} />);
    try {
      const lane = r.host.querySelector<HTMLElement>('[data-testid="pull-lane"]');
      assert.ok(lane);
      await dispatchTouch(lane, "touchstart", 100);
      await dispatchTouch(lane, "touchmove", 210); // 110px raw → 55px resisted.
      const indicator = r.host.querySelector<HTMLElement>('[data-testid="pull-refresh-indicator"]');
      assert.equal(indicator?.dataset.armed, "false");
      await dispatchTouch(lane, "touchend", 210);
      await flush(0);
      assert.equal(calls, 0);
    } finally {
      r.unmount();
    }
  });

  it("arms at threshold, taps haptics once, refreshes on release, then resets", async () => {
    let calls = 0;
    const vibrations: (number | number[])[] = [];
    setVibrate((pattern) => { vibrations.push(pattern); return true; });
    const r = await renderInDom(<PullHarness onRefresh={() => { calls += 1; }} />);
    try {
      const lane = r.host.querySelector<HTMLElement>('[data-testid="pull-lane"]');
      assert.ok(lane);
      await dispatchTouch(lane, "touchstart", 100);
      await dispatchTouch(lane, "touchmove", 260); // 160px raw → 80px resisted.
      const indicator = r.host.querySelector<HTMLElement>('[data-testid="pull-refresh-indicator"]');
      assert.equal(indicator?.dataset.armed, "true");
      assert.deepEqual(vibrations, [8]);
      await dispatchTouch(lane, "touchend", 260);
      await flush(0);
      assert.equal(calls, 1);
      assert.equal(indicator?.dataset.armed, "false");
      assert.equal(indicator?.dataset.refreshing, "false");
    } finally {
      r.unmount();
    }
  });

  it("aborts horizontal drawer swipes and never uses a passive-listener preventDefault", async () => {
    let calls = 0;
    const r = await renderInDom(<PullHarness onRefresh={() => { calls += 1; }} />);
    try {
      const lane = r.host.querySelector<HTMLElement>('[data-testid="pull-lane"]');
      assert.ok(lane);
      await dispatchTouch(lane, "touchstart", 100, 20);
      await dispatchTouch(lane, "touchmove", 150, 110);
      await dispatchTouch(lane, "touchmove", 320, 115);
      await dispatchTouch(lane, "touchend", 320, 115);
      await flush(0);
      assert.equal(calls, 0);
      const indicator = r.host.querySelector<HTMLElement>('[data-testid="pull-refresh-indicator"]');
      assert.equal(indicator?.dataset.armed, "false");
      assert.equal(lane.style.touchAction, "pan-y");
      const hookSource = src("src/hooks/usePullToRefresh.ts");
      assert.equal(hookSource.includes("preventDefault()"), false, "passive React touchmove must never preventDefault");
    } finally {
      r.unmount();
    }
  });

  it("never starts while the lane is scrolled down", async () => {
    let calls = 0;
    const r = await renderInDom(<PullHarness onRefresh={() => { calls += 1; }} />);
    try {
      const lane = r.host.querySelector<HTMLElement>('[data-testid="pull-lane"]');
      assert.ok(lane);
      lane.scrollTop = 12;
      await dispatchTouch(lane, "touchstart", 100);
      await dispatchTouch(lane, "touchmove", 300);
      await dispatchTouch(lane, "touchend", 300);
      await flush(0);
      assert.equal(calls, 0);
      const indicator = r.host.querySelector<HTMLElement>('[data-testid="pull-refresh-indicator"]');
      assert.equal(indicator?.dataset.armed, "false");
    } finally {
      r.unmount();
    }
  });

  it("never arms inside a nested scroll lane that is scrolled down while the outer lane sits at scrollTop 0", async () => {
    function NestedPullHarness({ onRefresh }: { onRefresh: () => void | Promise<void> }) {
      const pull = usePullToRefresh(onRefresh);
      return (
        <div
          data-testid="pull-lane"
          ref={pull.ref as React.Ref<HTMLDivElement>}
          style={{ overflowY: "auto", maxHeight: 120 }}
          {...pull.bind}
        >
          <PullToRefreshIndicator distance={pull.distance} armed={pull.armed} refreshing={pull.refreshing} />
          <div data-testid="nested-lane" data-persona-chat-scroll="true" style={{ overflowY: "auto", maxHeight: 60 }}>
            <div data-testid="nested-row">nested chat row</div>
          </div>
        </div>
      );
    }
    let calls = 0;
    const r = await renderInDom(<NestedPullHarness onRefresh={() => { calls += 1; }} />);
    try {
      const lane = r.host.querySelector<HTMLElement>('[data-testid="pull-lane"]');
      const nested = r.host.querySelector<HTMLElement>('[data-testid="nested-lane"]');
      const row = r.host.querySelector<HTMLElement>('[data-testid="nested-row"]');
      assert.ok(lane && nested && row);
      lane.scrollTop = 0;
      nested.scrollTop = 40;
      await dispatchTouch(row, "touchstart", 100);
      await dispatchTouch(row, "touchmove", 300);
      await dispatchTouch(row, "touchend", 300);
      await flush(0);
      assert.equal(calls, 0, "pull-to-refresh hijacked a nested lane scroll");
      const indicator = r.host.querySelector<HTMLElement>('[data-testid="pull-refresh-indicator"]');
      assert.equal(indicator?.dataset.armed, "false");

      // Control: same nested lane at scrollTop 0 must arm normally.
      nested.scrollTop = 0;
      await dispatchTouch(row, "touchstart", 100);
      await dispatchTouch(row, "touchmove", 300);
      assert.equal(indicator?.dataset.armed, "true", "nested lane at top must not block arming");
      await dispatchTouch(row, "touchmove", 100); // push back up before release
      await dispatchTouch(row, "touchend", 100);
    } finally {
      r.unmount();
    }
  });
});

describe("mobile PWA wiring contract", () => {
  it("registers share_target and web+klanker protocol ownership in the manifest", () => {
    const manifest = JSON.parse(src("public/manifest.webmanifest")) as {
      share_target?: { action?: string; method?: string; params?: Record<string, string> };
      protocol_handlers?: { protocol?: string; url?: string }[];
    };
    assert.equal(manifest.share_target?.action, "/share-target");
    assert.equal(manifest.share_target?.method, "GET");
    assert.deepEqual(manifest.share_target?.params, { title: "title", text: "text", url: "url" });
    assert.deepEqual(manifest.protocol_handlers, [{ protocol: "web+klanker", url: "/?klanker_uri=%s" }]);
  });

  it("wires pull-to-refresh only into live utility surfaces — never chat or retired legacy navigation", () => {
    assert.ok(src("src/components/NotificationCenter.tsx").includes("usePullToRefresh"), "notification pull wiring missing");
    assert.ok(src("src/components/WsInboxTab.tsx").includes("usePullToRefresh"), "inbox pull wiring missing");
    assert.equal(src("src/components/ChatConsole.tsx").includes("usePullToRefresh"), false, "chat message scroller must never pull-refresh");
    assert.equal(src("src/App.tsx").includes("<KlankerList"), false, "legacy sidebar must not be part of the mobile shell");
  });

  it("wires Back dismissal into bottom sheets and dialogs while the legacy drawer stays absent", () => {
    const app = src("src/App.tsx");
    assert.equal(app.includes("useBackDismiss(navOpen"), false, "retired mobile drawer Back wiring resurrected");
    assert.equal(app.includes("navOpen"), false, "retired mobile drawer state still present");
    assert.ok(app.includes("<MobileTabBar"), "mobile bottom navigation missing");
    assert.ok(src("src/components/ui/BottomSheet.tsx").includes("useBackDismiss(open"), "BottomSheet Back wiring missing");
    assert.ok(src("src/components/ui/Dialog.tsx").includes("useBackDismiss(open"), "Dialog Back wiring missing");
  });

  it("Select keeps w-full for min-w/max-w/responsive width classes and drops it only for bare w-*", async () => {
    const opts = [{ value: "a", label: "Alpha" }];
    for (const cls of ["min-w-40", "max-w-xs", "sm:w-48"]) {
      const r = await renderInDom(<Select value="a" onChange={() => {}} options={opts} className={cls} testId="sel" />);
      try {
        const trigger = r.host.querySelector<HTMLElement>('[data-testid="sel"]');
        assert.ok(trigger, `missing trigger for ${cls}`);
        assert.ok(trigger.className.split(/\s+/).includes("w-full"), `expected w-full when className="${cls}", got "${trigger.className}"`);
      } finally {
        r.unmount();
      }
    }
    const rFixed = await renderInDom(<Select value="a" onChange={() => {}} options={opts} className="w-28 shrink-0" testId="sel" />);
    try {
      const trigger = rFixed.host.querySelector<HTMLElement>('[data-testid="sel"]');
      assert.ok(trigger);
      assert.equal(trigger.className.split(/\s+/).includes("w-full"), false, "bare w-28 should suppress default w-full");
    } finally {
      rFixed.unmount();
    }
  });
});
