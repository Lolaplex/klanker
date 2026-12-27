import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ConnectDeviceModal } from "./components/ConnectDeviceModal.tsx";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const localInst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const publicInst = {
  ...localInst,
  id: "public",
  endpoint: { base_url: "https://klanker.example.com" },
} as unknown as KlankerInstance;

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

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

const flush = async (ms = 35) => act(async () => new Promise((res) => setTimeout(res, ms)));

const waitFor = async (check: () => boolean, timeoutMs = 1400): Promise<boolean> => {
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

function payload(url: string, opts: { pairUrl?: string; peers?: unknown[] } = {}): unknown {
  if (url.endsWith("/v1/devices")) {
    return {
      uid: "u_owner",
      devices: [
        { device_id: "dev-self", host_id: "host-me", label: "devbox", status: "active", online: true, sync_mode: "full", excluded_workspaces: [], is_self: true },
      ],
      workspaces: [],
    };
  }
  if (url.includes("/v1/hub/links")) return { links: [] };
  if (url.includes("/v1/hub/devices")) return { devices: [] };
  if (url.includes("/v1/hub/leases")) return { leases: [] };
  if (url.includes("/v1/host")) return { ok: true, host_id: "host-me", host_label: "devbox" };
  if (url.includes("/v1/sync/status")) return { phase: "local", total_count: 0, synced_count: 0, ops_total: 0, ops_done: 0, ops_pending: 0 };
  if (url.includes("/v1/discover")) return { peers: opts.peers || [] };
  if (url.includes("/v1/pair/create")) {
    return {
      mode: "any",
      code: "ABCD-1234",
      token: "tok",
      pair_url: opts.pairUrl || "https://klanker.example.com/#kind=remote&pair=tok",
      expires_in: 60,
      expires_at: Date.now() + 60_000,
      host_id: "host-me",
    };
  }
  if (url.includes("/v1/hub/connect")) return { ok: true };
  return { ok: true };
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function inputByLabel(label: string): HTMLInputElement | null {
  return document.querySelector(`input[aria-label="${label}"]`);
}

async function clickButtonText(text: string) {
  const button = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === text) as HTMLButtonElement | undefined;
  assert.ok(button, `${text} button missing`);
  await act(async () => button.click());
}

describe("single connect-device dialog", () => {
  it("keeps one connect button in the tab and no legacy pair button", async () => {
    const fx = stubFetch((url) => payload(url));
    const r = await renderInDom(React.createElement(DevicesSyncTab, { instance: localInst, workspaces: [] } as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-device-btn"]'))), "connect button missing");
      assert.equal(document.querySelectorAll('[data-testid="connect-device-btn"]').length, 1);
      assert.equal(document.querySelector('[data-testid="pair-device-btn"]'), null, "legacy pair-device button still rendered");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("opens one untabbed dialog with both sections and mints mode any", async () => {
    const fx = stubFetch((url) => payload(url));
    const r = await renderInDom(React.createElement(DevicesSyncTab, { instance: localInst, workspaces: [] } as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-device-btn"]'))), "connect button missing");
      await act(async () => (document.querySelector('[data-testid="connect-device-btn"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-show-code"]'))), "show-code section missing");
      assert.ok(document.querySelector('[data-testid="connect-enter-code"]'), "enter-code section missing");
      assert.equal(document.querySelectorAll("[aria-pressed]").length, 0, "tab buttons still rendered");
      assert.equal(document.querySelector('[data-testid="connect-suggestions"]'), null, "empty suggestion chips rendered");
      assert.ok(await waitFor(() => fx.calls.some((c) => c.url.includes("/v1/pair/create"))), "pair create never called");
      const create = fx.calls.find((c) => c.url.includes("/v1/pair/create"));
      assert.equal(JSON.parse(String(create?.init?.body || "{}")).mode, "any");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("reveals the address field only for a bare code", async () => {
    const fx = stubFetch((url) => payload(url));
    const r = await renderInDom(React.createElement(ConnectDeviceModal, { instance: publicInst, onClose: () => {} }));
    try {
      assert.ok(await waitFor(() => Boolean(inputByLabel("Code or link from the other device"))), "code input missing");
      assert.equal(inputByLabel("Address of the other device"), null, "address input visible before a bare code");
      await act(async () => setInput(inputByLabel("Code or link from the other device")!, "ABCD-1234"));
      assert.ok(inputByLabel("Address of the other device"), "bare code did not reveal the address input");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("keeps the address hidden for a full link and submits origin plus credential", async () => {
    const fx = stubFetch((url) => payload(url));
    const r = await renderInDom(React.createElement(ConnectDeviceModal, { instance: publicInst, onClose: () => {} }));
    try {
      assert.ok(await waitFor(() => Boolean(inputByLabel("Code or link from the other device"))), "code input missing");
      await act(async () => setInput(inputByLabel("Code or link from the other device")!, "https://hub.example/#kind=remote&pair=tok123"));
      assert.equal(inputByLabel("Address of the other device"), null, "full link revealed the address input");
      await clickButtonText("Connect");
      assert.ok(await waitFor(() => fx.calls.some((c) => c.url.includes("/v1/hub/connect"))), "connect never submitted");
      const connect = fx.calls.find((c) => c.url.includes("/v1/hub/connect"));
      const body = JSON.parse(String(connect?.init?.body || "{}"));
      assert.equal(body.url, "https://hub.example");
      assert.equal(body.code, "tok123");
      assert.equal(body.label, "devbox");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("loopback warning hides the QR, code, and link", async () => {
    const fx = stubFetch((url) => payload(url, { pairUrl: "http://127.0.0.1:8787/#kind=remote&pair=tok" }));
    const r = await renderInDom(React.createElement(ConnectDeviceModal, { instance: localInst, onClose: () => {} }));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="loopback-warning"]'))), "loopback warning missing");
      assert.equal(document.querySelector('[data-testid="pair-qr"]'), null, "QR still rendered");
      assert.equal(document.querySelector('[data-testid="pair-code"]'), null, "code still rendered");
      assert.ok(!(document.body.textContent || "").includes("http://127.0.0.1:8787/#kind=remote&pair=tok"), "link still rendered");
      assert.equal(document.querySelector('[data-testid="connect-enable-lan"]'), null, "LAN enable button rendered without onEnableLan");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows the LAN enable action only when onEnableLan is provided and puts this device first", async () => {
    const fx = stubFetch((url) => payload(url, { pairUrl: "http://127.0.0.1:8787/#kind=remote&pair=tok" }));
    let enableCalls = 0;
    const r = await renderInDom(React.createElement(ConnectDeviceModal, {
      instance: localInst,
      onClose: () => {},
      onEnableLan: async () => { enableCalls += 1; },
    }));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-enable-lan"]'))), "LAN enable button missing");
      assert.ok((document.body.textContent || "").includes("Let another device connect here"), "LAN heading missing");
      assert.ok((document.body.textContent || "").includes("Klanker restarts briefly and is then reachable in your network. Only devices with a code get in."), "LAN explanation missing");
      const html = r.html();
      assert.ok(html.indexOf('data-testid="connect-show-code"') < html.indexOf('data-testid="connect-enter-code"'), "this-device section is not first");
      assert.equal(enableCalls, 0, "onEnableLan ran before the click");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("passes onEnableLan from DevicesSyncTab into the connect dialog", async () => {
    const fx = stubFetch((url) => payload(url, { pairUrl: "http://127.0.0.1:8787/#kind=remote&pair=tok" }));
    const r = await renderInDom(React.createElement(DevicesSyncTab, {
      instance: localInst,
      workspaces: [],
      onEnableLan: async () => {},
    } as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-device-btn"]'))), "connect button missing");
      await act(async () => (document.querySelector('[data-testid="connect-device-btn"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-enable-lan"]'))), "LAN enable button missing from tab dialog");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("clicking Show a code enables LAN once, retries minting, and only then shows QR, code, and link", async () => {
    let pairCalls = 0;
    let enableCalls = 0;
    const fx = stubFetch((url) => {
      if (url.includes("/v1/pair/create")) {
        pairCalls += 1;
        if (pairCalls === 1) return payload(url, { pairUrl: "http://127.0.0.1:8787/#kind=remote&pair=tok" });
        if (pairCalls === 2) throw new Error("relay restarting");
        return payload(url, { pairUrl: "http://192.168.1.20:8787/#kind=remote&pair=tok" });
      }
      return payload(url);
    });
    const r = await renderInDom(React.createElement(ConnectDeviceModal, {
      instance: localInst,
      onClose: () => {},
      onEnableLan: async () => { enableCalls += 1; },
    }));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-enable-lan"]'))), "LAN enable button missing");
      assert.equal(document.querySelector('[data-testid="pair-qr"]'), null, "QR rendered before LAN was enabled");
      assert.equal(document.querySelector('[data-testid="pair-code"]'), null, "code rendered before LAN was enabled");
      assert.ok(!(document.body.textContent || "").includes("http://127.0.0.1:8787/#kind=remote&pair=tok"), "loopback link rendered before LAN was enabled");
      await act(async () => (document.querySelector('[data-testid="connect-enable-lan"]') as HTMLButtonElement).click());
      assert.equal(document.querySelector('[data-testid="pair-qr"]'), null, "QR rendered while the relay was restarting");
      assert.equal(document.querySelector('[data-testid="pair-code"]'), null, "code rendered while the relay was restarting");
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="pair-code"]')), 2500), "code never appeared after LAN enable");
      assert.equal(enableCalls, 1, "onEnableLan call count");
      assert.equal(pairCalls, 3, "mint did not retry after the restarting relay failed once");
      assert.ok(document.querySelector('[data-testid="pair-qr"]'), "QR missing after LAN enable");
      assert.ok((document.body.textContent || "").includes("http://192.168.1.20:8787/#kind=remote&pair=tok"), "LAN link missing after enable");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows the network message when the relay is still loopback only", async () => {
    let enableCalls = 0;
    const fx = stubFetch((url) => payload(url, { pairUrl: "http://127.0.0.1:8787/#kind=remote&pair=tok" }));
    const r = await renderInDom(React.createElement(ConnectDeviceModal, {
      instance: localInst,
      onClose: () => {},
      onEnableLan: async () => { enableCalls += 1; },
    }));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-enable-lan"]'))), "LAN enable button missing");
      await act(async () => (document.querySelector('[data-testid="connect-enable-lan"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => (document.body.textContent || "").includes("No network connection found. Connect both devices to the same network or Tailscale.")), "network message missing");
      assert.equal(enableCalls, 1, "onEnableLan call count");
      assert.equal(document.querySelector('[data-testid="pair-code"]'), null, "loopback code rendered");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows LAN enable failures in text-danger", async () => {
    const fx = stubFetch((url) => payload(url, { pairUrl: "http://127.0.0.1:8787/#kind=remote&pair=tok" }));
    const r = await renderInDom(React.createElement(ConnectDeviceModal, {
      instance: localInst,
      onClose: () => {},
      onEnableLan: async () => { throw new Error("restart failed"); },
    }));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="connect-enable-lan"]'))), "LAN enable button missing");
      await act(async () => (document.querySelector('[data-testid="connect-enable-lan"]') as HTMLButtonElement).click());
      assert.ok(await waitFor(() => [...document.querySelectorAll(".text-danger")].some((el) => (el.textContent || "").includes("restart failed"))), "failure not shown in text-danger");
      assert.equal(document.querySelector('[data-testid="pair-code"]'), null, "code rendered after failure");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

});
