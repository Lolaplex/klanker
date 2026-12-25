import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { Header, linkDegraded } from "./components/Header.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import type { KlankerInstance } from "./types/klanker.ts";
import { clearSWRCache } from "./services/swrCache.ts";

// klanker#188 (W15-06) oracle: devices/pairing management moved out of the
// header into Settings → Devices. The header keeps no ambient status —
// only a degraded-only indicator that renders nothing while healthy.

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

const inst: KlankerInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const src = (path: string) => readFileSync(path, "utf-8");

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 30) => act(async () => new Promise((res) => setTimeout(res, ms)));

const waitFor = async (check: () => boolean, timeoutMs = 1200): Promise<boolean> => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await flush(25);
  }
  return true;
};

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? { ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

const hubPayloads = (url: string) => {
  if (url.endsWith("/v1/devices")) {
    return {
      uid: "u_owner",
      devices: [
        { device_id: "dev-laptop", label: "laptop", status: "active", online: true, sync_mode: "full", excluded_workspaces: [] },
      ],
    };
  }
  if (url.includes("/v1/hub/links")) {
    return { links: [{ hub_id: "hub1", hub_url: "https://hub.example", device_id: "dev-me", label: "vps", connected_at: 1, connected: true }] };
  }
  if (url.includes("/v1/hub/devices")) {
    return {
      devices: [
        { id: "dev-phone", label: "phone", host_id: "host-phone", role: "device", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: ["alpha"] },
      ],
    };
  }
  if (url.includes("/v1/hub/leases")) return { leases: [] };
  if (url.includes("/v1/host")) return { ok: true, host_id: "host-me", host_label: "devbox" };
  if (url.includes("/v1/workspaces")) return { workspaces: [{ id: "alpha", label: "Alpha" }] };
  if (url.includes("/v1/discover")) return { peers: [] };
  return { ok: true };
};

const settingsProps = (extra: Record<string, unknown> = {}) => ({
  settings: { workspace: "", autostart: false, hub_mode: false },
  instance: inst,
  workspace: "alpha",
  persona: "default",
  onClose: () => {},
  onSave: () => {},
  ...extra,
});

describe("Settings devices tab (klanker#188 W15-06)", () => {
  it("exposes a Devices tab next to the existing settings tabs", async () => {
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps() as never));
    try {
      const tabs = [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
      assert.ok(tabs.includes("Devices"), `devices tab missing: ${tabs.join(",")}`);
      assert.ok(tabs.includes("AI & Agents"), "providers tab missing");
      assert.ok(tabs.includes("Account"), "account tab missing");
      assert.ok(tabs.includes("App"), "host tab missing");
      assert.ok(tabs.includes("General"), "preferences/notifications tab missing");
    } finally {
      r.unmount();
    }
  });

  it("keeps the settings tab strip horizontally scrollable without a visible WebKit scrollbar", () => {
    const css = src("src/index.css");
    const tabs = src("src/components/ui/Tabs.tsx");
    const settings = src("src/components/SettingsPanel.tsx");
    assert.ok(/\.no-scrollbar\s*\{[^}]*-ms-overflow-style:\s*none;[^}]*scrollbar-width:\s*none;/.test(css), "standard no-scrollbar contract incomplete");
    assert.ok(/\.no-scrollbar::-webkit-scrollbar\s*\{[^}]*display:\s*none;[^}]*width:\s*0;[^}]*height:\s*0;[^}]*background:\s*transparent;/.test(css), "WebKit scrollbar is not fully collapsed");
    assert.ok(tabs.includes("overflow-x-auto"), "tab strip lost horizontal scrolling");
    assert.ok(tabs.includes("no-scrollbar"), "tab strip does not opt into hidden scrollbars");
    assert.ok(tabs.includes("min-w-0 max-w-full"), "tab strip is not constrained inside the dialog width");
    assert.ok(settings.includes("<Tabs"), "settings does not render the shared tab strip");
  });

  it("renders the primary two-sided pairing and device-management surface after tab click", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps() as never));
    try {
      const devicesTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Devices") as HTMLElement;
      assert.ok(devicesTab, "devices tab missing");
      await act(async () => devicesTab.click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="devices-sync-tab"]'))), "lazy devices surface did not mount");
      assert.ok(await waitFor(() => r.html().includes("phone")), "transport device row did not load");
      const html = r.html();
      assert.ok(document.querySelector('[data-testid="pair-device-btn"]'), "add-device action missing");
      assert.ok(document.querySelector('[data-testid="connect-device-btn"]'), "connect-device action missing");
      assert.ok(html.includes("Add Device"), "add-device label missing");
      assert.ok(html.includes("Connect Device"), "connect-device label missing");
      assert.ok(!html.includes("Link a device"), "split link action remains");
      assert.ok(!html.includes("Join a hub"), "split join action remains");
      assert.ok(html.includes("Refresh"), "manual refresh missing");
      assert.ok(!html.includes("Advanced / Ops remotes"), "advanced ops drawer remains");

      assert.ok(document.querySelector('[data-device-row="dev-laptop"]'), "owner replica row missing");
      assert.ok(document.querySelector('[data-hub-link-row="hub1"]'), "outbound hub link row missing");
      assert.ok(document.querySelector('[data-transport-device-row="dev-phone"]'), "paired transport device row missing");
      assert.ok(document.querySelector('[data-testid="transport-this-host"]'), "this-relay transport row missing");
      assert.ok(html.includes("devbox"), "host label missing");
      assert.ok(html.includes("phone"), "paired device row missing");
      assert.ok(html.includes("Revoke"), "revoke control missing");
      assert.ok(html.includes("Disconnect"), "hub disconnect control missing");
      for (const path of ["/v1/devices", "/v1/hub/links", "/v1/hub/devices", "/v1/hub/leases", "/v1/host"]) {
        assert.ok(fx.calls.some((c) => c.url.includes(path)), `${path} never fetched`);
      }
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows a retryable device-load error instead of a false empty fleet", async () => {
    let fleetDown = true;
    const fx = stubFetch((url) => {
      if (url.endsWith("/v1/devices") && fleetDown) {
        return new Response(JSON.stringify({ error: "backend busy" }), { status: 503, headers: { "Content-Type": "application/json" } });
      }
      return hubPayloads(url);
    });
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "devices" }) as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="devices-retry-btn"]'))), "devices retry button missing");
      assert.ok(!(document.body.textContent || "").includes("No active devices"), "failed fleet load was rendered as an empty fleet");
      fleetDown = false;
      await act(async () => (document.querySelector('[data-testid="devices-retry-btn"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-device-row="dev-laptop"]'))), "retry did not load the owner fleet");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("Connect Device opens the existing connect/redeem modal in manual-entry mode", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps() as never));
    try {
      const devicesTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Devices") as HTMLElement;
      await act(async () => devicesTab.click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-device-btn"]'))), "connect button missing");
      await act(async () => (document.querySelector('[data-testid="connect-device-btn"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('input[aria-label="Device address"]'))), "device address input missing");
      assert.ok(document.querySelector('input[aria-label="Pair code"]'), "pair-code input missing");
      assert.ok((document.body.textContent || "").includes("Connect to a device"), "connect mode is not selected");
      assert.match(document.body.textContent || "", /paste the invite link|full invite link/i, "manual paste/link guidance missing");
      assert.equal(fx.calls.some((c) => c.url.includes("/v1/pair/create")), false, "connect mode must not mint an add-side pair");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("owner pairing uses the relay origin, warns for loopback, and expires with a live countdown", async () => {
    const fx = stubFetch((url, init) => {
      if (url.includes("/v1/devices/pair")) {
        return { code: "LPW9-VCAB", token: "tok", pair_url: "/#kind=remote&pair=tok", expires_in: 1 };
      }
      return hubPayloads(url);
    });
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "devices" }) as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="pair-device-btn"]'))), "pair button missing");
      await act(async () => (document.querySelector('[data-testid="pair-device-btn"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="owner-device-pair-card"]'))), "pair card missing");
      const payload = document.querySelector('[data-testid="owner-device-qr-payload"]')?.textContent || "";
      assert.ok(payload.startsWith("http://127.0.0.1:8787/#kind=remote&pair=tok"), `pair payload used the wrong origin: ${payload}`);
      assert.ok(!payload.startsWith("http://localhost:1420"), "Vite/Tauri webview origin leaked into pair link");
      assert.ok(document.querySelector('[data-testid="owner-pair-loopback-warning"]'), "loopback warning missing");
      assert.match(document.querySelector('[data-testid="owner-device-expiry"]')?.textContent || "", /expires in \ds/);
      assert.ok(await waitFor(() => (document.querySelector('[data-testid="owner-device-expiry"]')?.textContent || "") === "expired", 2200), "countdown never expired");
      assert.equal(document.querySelector('[data-testid="owner-device-pair-qr"]')?.getAttribute("data-expired"), "true", "expired QR is not marked");
      assert.ok(document.querySelector('[data-testid="regenerate-pair-btn"]'), "Generate new code button missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("initialTab=devices deep-links straight onto the devices surface", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "devices" }) as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-device-btn"]'))), "devices surface not mounted on open");
      const html = r.html();
      assert.ok(!html.includes("Join a hub"), "split join control mounted on open");
      assert.ok(!html.includes("Advanced / Ops remotes"), "advanced ops drawer mounted on open");
      const devicesTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Devices") as HTMLElement;
      assert.equal(devicesTab.getAttribute("aria-selected"), "true", "devices tab not selected");
    } finally {
      r.unmount();
      fx.restore();
    }
  });


  it("places passkeys in Account and never in App", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "profile" }) as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="sign-in-passkeys-section"] [data-testid="passkeys-card"]'))), "passkeys card missing from Account");
      const hostTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "App") as HTMLElement;
      assert.ok(hostTab, "host tab missing");
      await act(async () => hostTab.click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('input[placeholder="how paired devices see this machine"]'))), "host surface did not mount");
      assert.equal(document.querySelector('[data-testid="passkeys-card"]'), null, "passkeys card leaked into App");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("places user sync host policy in Devices and never in Account", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "devices" }) as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="user-sync-settings"]'))), "user sync policy missing from Devices");
      const accountTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Account") as HTMLElement;
      assert.ok(accountTab, "account tab missing");
      await act(async () => accountTab.click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="user-profile-settings"]'))), "account surface did not mount");
      assert.equal(document.querySelector('[data-testid="user-sync-settings"]'), null, "user sync policy leaked into Account");
      assert.ok((document.body.textContent || "").includes("Replication topology is managed in Devices"), "account scope hint missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("places theme, telemetry, and read-aloud preferences outside App", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "notifications", voiceEnabled: false, onToggleVoice: () => {} }) as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="settings-preferences"]'))), "preferences section missing");
      assert.ok(document.querySelector('[aria-label="Theme"]'), "theme switcher missing from General");
      assert.ok((document.body.textContent || "").includes("Always show message telemetry"), "telemetry preference missing from General");
      assert.ok((document.body.textContent || "").includes("Browser read-aloud"), "read-aloud preference missing from General");
      const hostTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "App") as HTMLElement;
      assert.ok(hostTab, "host tab missing");
      await act(async () => hostTab.click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('input[placeholder="how paired devices see this machine"]'))), "host surface did not mount");
      assert.equal(document.querySelector('[aria-label="Theme"]'), null, "theme switcher leaked into App");
      assert.ok(!(document.body.textContent || "").includes("Always show message telemetry"), "telemetry preference leaked into App");
      assert.ok(!(document.body.textContent || "").includes("Browser read-aloud"), "read-aloud preference leaked into App");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("Header degraded-only indicator (klanker#188 W15-06)", () => {
  const headerProps = (over: Record<string, unknown> = {}) => ({
    activeInstance: inst,
    selWs: "alpha",
    onOpenSettings: () => {},
    onOpenWorkspace: () => {},
    onOpenNav: () => {},
    onOpenPalette: () => {},
    onToggleWorkbench: () => {},
    onOpenDevices: () => {},
    ...over,
  });

  it("renders nothing in the healthy state — no pill, no indicator, no green dot", async () => {
    for (const state of ["running", "not_owned"]) {
      const r = await renderInDom(
        React.createElement(Header, headerProps({ status: { is_running: true, port: 8787, state } }) as never)
      );
      try {
        assert.equal(document.querySelector('button[aria-label="Devices"]'), null, `permanent devices pill rendered (${state})`);
        assert.equal(document.querySelector('button[aria-label="Connection degraded"]'), null, `degraded indicator rendered while healthy (${state})`);
        assert.equal(document.querySelector(".bg-success"), null, `green pulse dot rendered while healthy (${state})`);
      } finally {
        r.unmount();
      }
    }
  });

  it("reserves the macOS traffic-light inset inside the identity slot and hides fallback window controls in macOS Tauri", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    Object.defineProperty(window, "__TAURI__", {
      value: {
        window: {
          getCurrentWindow: () => ({
            minimize: async () => {},
            toggleMaximize: async () => {},
            close: async () => {},
            isFullscreen: async () => false,
          }),
        },
      },
      configurable: true,
    });
    const r = await renderInDom(React.createElement(Header, headerProps() as never));
    try {
      const row = document.querySelector('[data-testid="desktop-command-row"]') as HTMLElement;
      const slot = document.querySelector('[data-testid="topbar-identity-slot"]') as HTMLElement;
      assert.ok(row, "desktop command row missing");
      assert.ok(slot, "topbar identity slot missing");
      assert.ok(!row.classList.contains("pl-[76px]"), "traffic-light inset still pads the whole desktop row");
      assert.ok(row.classList.contains("pl-0"), "desktop row must start flush with the primary rail");
      assert.ok(slot.classList.contains("pl-[76px]"), "macOS traffic-light inset missing inside the identity slot");
      assert.equal(slot.style.width, "224px", "expanded identity slot no longer mirrors the 224px primary rail");
      assert.ok(slot.classList.contains("border-r"), "expanded identity slot lost its flush right divider");
      assert.equal(document.querySelector('button[aria-label="Minimize"]'), null, "fallback minimize control rendered on macOS");
      assert.equal(document.querySelector('button[aria-label="Close"]'), null, "fallback close control rendered on macOS");
    } finally {
      r.unmount();
      if (platformDescriptor) Object.defineProperty(navigator, "platform", platformDescriptor);
      else delete (navigator as unknown as { platform?: string }).platform;
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    }
  });

  it("keeps fallback window controls on Windows/Linux Tauri", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    Object.defineProperty(window, "__TAURI__", {
      value: { window: { getCurrentWindow: () => ({ minimize: async () => {}, toggleMaximize: async () => {}, close: async () => {} }) } },
      configurable: true,
    });
    const r = await renderInDom(React.createElement(Header, headerProps() as never));
    try {
      const row = document.querySelector('[data-testid="desktop-command-row"]') as HTMLElement;
      const slot = document.querySelector('[data-testid="topbar-identity-slot"]') as HTMLElement;
      assert.ok(row, "desktop command row missing");
      assert.ok(slot, "topbar identity slot missing");
      assert.ok(!row.classList.contains("pl-[76px]"), "macOS inset leaked into Windows/Linux");
      assert.ok(!slot.classList.contains("pl-[76px]"), "slot-level macOS inset leaked into Windows/Linux");
      assert.equal(slot.style.width, "224px", "Windows/Linux expanded identity slot changed away from the rail width");
      assert.ok(slot.classList.contains("border-r"), "Windows/Linux identity slot lost its right divider");
      assert.ok(document.querySelector('button[aria-label="Minimize"]'), "fallback minimize control missing on Windows/Linux");
    } finally {
      r.unmount();
      if (platformDescriptor) Object.defineProperty(navigator, "platform", platformDescriptor);
      else delete (navigator as unknown as { platform?: string }).platform;
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    }
  });

  it("renders nothing while the first health poll is still in flight (no boot flash)", async () => {
    const r = await renderInDom(React.createElement(Header, headerProps({ status: null }) as never));
    try {
      assert.equal(document.querySelector('button[aria-label="Connection degraded"]'), null, "indicator flashed before the first poll");
    } finally {
      r.unmount();
    }
  });

  it("appears for offline, lost, incompatible and unauthorized states, but not during cold-start starting", async () => {
    const degradedCases = [
      { is_running: false, port: 0, state: "stopped", detail: "unreachable" },
      { is_running: false, port: 0, state: "lost" },
      { is_running: false, port: 8787, state: "incompatible", detail: "incompatible relay 0.1.0" },
      { is_running: true, port: 0, state: "running", detail: "unauthorized" },
    ];
    for (const status of degradedCases) {
      const r = await renderInDom(React.createElement(Header, headerProps({ status }) as never));
      try {
        const degraded = document.querySelector('button[aria-label="Connection degraded"]') as HTMLButtonElement | null;
        assert.ok(degraded, `degraded indicator missing for ${status.state}/${status.detail || ""}`);
      } finally {
        r.unmount();
      }
    }
    const starting = await renderInDom(
      React.createElement(Header, headerProps({ status: { is_running: false, port: 8787, state: "starting" } }) as never)
    );
    try {
      assert.equal(document.querySelector('button[aria-label="Connection degraded"]'), null, "starting flashed WifiOff during cold start");
    } finally {
      starting.unmount();
    }
  });

  it("appears when the selected workspace's hub is offline even though the relay is healthy", async () => {
    const r = await renderInDom(
      React.createElement(
        Header,
        headerProps({ status: { is_running: true, port: 8787, state: "running" }, hubOffline: true }) as never
      )
    );
    try {
      const degraded = document.querySelector('button[aria-label="Connection degraded"]') as HTMLButtonElement | null;
      assert.ok(degraded, "hub-offline indicator missing");
      assert.match(degraded.title, /hub offline/);
    } finally {
      r.unmount();
    }
  });

  it("clicking the indicator fires the devices deep-link handler", async () => {
    let opened = 0;
    const r = await renderInDom(
      React.createElement(
        Header,
        headerProps({
          status: { is_running: false, port: 0, state: "stopped", detail: "unreachable" },
          onOpenDevices: () => { opened += 1; },
        }) as never
      )
    );
    try {
      const degraded = document.querySelector('button[aria-label="Connection degraded"]') as HTMLButtonElement;
      assert.ok(degraded, "indicator missing");
      await act(async () => degraded.click());
      assert.equal(opened, 1, "devices deep-link never fired");
    } finally {
      r.unmount();
    }
  });

  it("linkDegraded stays quiet while healthy, unknown, or cold-starting", () => {
    assert.equal(linkDegraded(null), false);
    assert.equal(linkDegraded(undefined), false);
    assert.equal(linkDegraded({ is_running: true, port: 1, state: "running" } as never), false);
    assert.equal(linkDegraded({ is_running: true, port: 1, state: "not_owned" } as never), false);
    assert.equal(linkDegraded({ is_running: false, port: 1, state: "starting" } as never), false);
    assert.equal(linkDegraded({ is_running: false, port: 1, state: "stopped" } as never), true);
    assert.equal(linkDegraded({ is_running: false, port: 1, state: "lost" } as never), true);
    assert.equal(linkDegraded({ is_running: false, port: 1, state: "port_busy" } as never), true);
    assert.equal(linkDegraded({ is_running: false, port: 1, state: "incompatible" } as never), true);
    assert.equal(linkDegraded({ is_running: true, port: 1, state: "running", detail: "unauthorized" } as never), true);
  });
});

describe("W15-06 wiring contracts", () => {
  it("App no longer mounts the devices sheet and deep-links settings instead", () => {
    const app = src("src/App.tsx");
    assert.ok(!app.includes("devicesOpen"), "devicesOpen sheet state remains in App");
    assert.ok(!app.includes("setDevicesOpen"), "setDevicesOpen remains in App");
    assert.ok(!app.includes('from "./components/DevicesPanel"'), "App still imports the sheet panel directly");
    assert.ok(app.includes('openSettings("devices")'), "settings devices deep-link missing in App");
    assert.ok(app.includes("hubOffline"), "header hubOffline wiring missing in App");
    assert.ok(app.includes("initialTab={settingsInitialTab}"), "settings initialTab wiring missing in App");
    assert.ok(app.includes("devicesInstance={devicesInst}"), "settings devices surface lost local-first instance wiring");
  });

  it("the primary devices surface lives inside SettingsPanel without the legacy ops drawer", () => {
    const settings = src("src/components/SettingsPanel.tsx");
    assert.ok(settings.includes("<DevicesSyncTab"), "SettingsPanel does not embed DevicesSyncTab");
    assert.ok(!settings.includes("<DevicesPanel"), "legacy DevicesPanel remains embedded");
    assert.ok(!settings.includes("Advanced / Ops remotes"), "legacy ops drawer label remains");
    assert.ok(settings.includes('data-testid="settings-devices-scroll"'), "devices tab scroll container missing");
    assert.ok(settings.includes('"devices"'), "devices tab id missing");
    assert.ok(!src("src/components/Header.tsx").includes("bg-success animate-pulse"), "green pulsing pill remains in Header");
    const header = src("src/components/Header.tsx");
    assert.ok(!header.includes("className={`${iconBtn} text-ink-muted`}"), "muted class overrides the shared icon button ink");
    const workspaceModal = src("src/components/WorkspaceModal.tsx");
    assert.ok(!workspaceModal.includes("Devices panel first"), "stale Devices panel copy remains");
    assert.ok(workspaceModal.includes("Settings → Devices first"), "Settings → Devices copy missing");
  });
});
