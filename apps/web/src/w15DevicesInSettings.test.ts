import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { Header, linkDegraded } from "./components/Header.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import type { KlankerInstance } from "./types/klanker.ts";

// klanker#188 (W15-06) oracle: devices/pairing management moved out of the
// header into Settings → Devices. The header keeps no ambient status —
// only a degraded-only indicator that renders nothing while healthy.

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
  return { ok: true };
};

const devicesProps = () => ({
  instance: inst,
  status: { is_running: true, port: 8787, state: "running" },
  instances: [inst],
  onEditInstance: () => {},
  onConnect: () => {},
  onPair: () => {},
});

const settingsProps = (extra: Record<string, unknown> = {}) => ({
  settings: { workspace: "", autostart: false, hub_mode: false },
  instance: inst,
  workspace: "alpha",
  persona: "default",
  devices: devicesProps(),
  onClose: () => {},
  onSave: () => {},
  ...extra,
});

describe("Settings devices tab (klanker#188 W15-06)", () => {
  it("exposes a Devices tab next to the existing settings tabs", async () => {
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps() as never));
    try {
      const tabs = [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
      assert.ok(tabs.includes("Devices & Sync"), `devices tab missing: ${tabs.join(",")}`);
      assert.ok(tabs.includes("Providers & Agents"), "providers tab missing");
      assert.ok(tabs.includes("Host & Desktop"), "host tab missing");
      assert.ok(tabs.includes("Notifications"), "notifications tab missing");
    } finally {
      r.unmount();
    }
  });

  it("renders the full pairing/device-management surface with controls after tab click", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps() as never));
    try {
      const devicesTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Devices & Sync") as HTMLElement;
      assert.ok(devicesTab, "devices tab missing");
      await act(async () => devicesTab.click());
      assert.ok(await waitFor(() => r.html().includes("phone")), "lazy devices surface did not mount");
      const html = r.html();
      // Unified layer-1 device action bar.
      assert.ok(html.includes("+ Connect device"), "connect device action missing");
      assert.ok(!html.includes("Link a device"), "split link action remains");
      assert.ok(!html.includes("Join a hub"), "split join action remains");
      assert.ok(html.includes("Refresh devices"), "manual refresh missing");
      // One operator list: self, outbound relay links, paired devices, ops remotes.
      assert.ok(html.includes("devices"), "devices section missing");
      assert.ok(html.includes("this device"), "this-device badge missing");
      assert.ok(!html.includes("paired hub links"), "split hub-links heading remains");
      assert.ok(!html.includes("connected &amp; paired devices"), "split paired-devices heading remains");
      assert.ok(html.includes("connected"), "hub link badge missing");
      assert.ok(html.includes(">hub</span>"), "hub badge missing");
      assert.ok(html.includes("devbox"), "host label missing");
      assert.ok(html.includes("phone"), "paired device row missing");
      assert.ok(html.includes("Revoke"), "revoke control missing");
      assert.ok(html.includes("Disconnect"), "hub disconnect control missing");
      assert.ok(html.includes("Advanced / Ops remotes"), "advanced ops section missing");
      // The hub payloads must actually be pulled — no capability was dropped.
      for (const path of ["/v1/hub/links", "/v1/hub/devices", "/v1/hub/leases", "/v1/host"]) {
        assert.ok(fx.calls.some((c) => c.url.includes(path)), `${path} never fetched`);
      }
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("+ Connect device fires the unified connect handler", async () => {
    let paired = 0;
    const connectedModes: unknown[] = [];
    const fx = stubFetch(hubPayloads);
    const props = settingsProps({
      devices: {
        ...devicesProps(),
        onPair: () => { paired += 1; },
        onConnect: (mode?: "connect" | "add") => { connectedModes.push(mode); },
      },
    });
    const r = await renderInDom(React.createElement(SettingsPanel, props as never));
    try {
      const devicesTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Devices & Sync") as HTMLElement;
      await act(async () => devicesTab.click());
      assert.ok(
        await waitFor(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "+ Connect device")),
        "unified connect button missing"
      );
      const connectBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "+ Connect device") as HTMLButtonElement;
      await act(async () => connectBtn.click());
      assert.equal(paired, 0, "legacy onPair fired");
      assert.deepEqual(connectedModes, [undefined], "onConnect did not fire exactly once");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("initialTab=devices deep-links straight onto the devices surface", async () => {
    const fx = stubFetch(hubPayloads);
    const r = await renderInDom(React.createElement(SettingsPanel, settingsProps({ initialTab: "devices" }) as never));
    try {
      assert.ok(await waitFor(() => r.html().includes("+ Connect device")), "devices surface not mounted on open");
      const html = r.html();
      assert.ok(!html.includes("Join a hub"), "split join control mounted on open");
      const devicesTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Devices & Sync") as HTMLElement;
      assert.equal(devicesTab.getAttribute("aria-selected"), "true", "devices tab not selected");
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
  });

  it("the devices surface lives exactly once, inside SettingsPanel", () => {
    const settings = src("src/components/SettingsPanel.tsx");
    assert.ok(settings.includes("<DevicesPanel"), "SettingsPanel does not embed DevicesPanel");
    assert.ok(settings.includes('"devices"'), "devices tab id missing");
    assert.ok(!src("src/components/Header.tsx").includes("bg-success animate-pulse"), "green pulsing pill remains in Header");
    const header = src("src/components/Header.tsx");
    assert.ok(!header.includes("className={`${iconBtn} text-ink-muted`}"), "muted class overrides the shared icon button ink");
    const workspaceModal = src("src/components/WorkspaceModal.tsx");
    assert.ok(!workspaceModal.includes("Devices panel first"), "stale Devices panel copy remains");
    assert.ok(workspaceModal.includes("Settings → Devices first"), "Settings → Devices copy missing");
  });
});
