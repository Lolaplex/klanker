import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { UpdateBanner } from "./components/UpdateBanner.tsx";
import { UpdaterSection } from "./components/UpdaterSection.tsx";
import { checkForUpdates, installUpdate } from "./services/desktopApi.ts";

type InvokeHandler = (cmd: string) => unknown;

function installTauriMock(handler: InvokeHandler) {
  const calls: string[] = [];
  Object.defineProperty(window, "__TAURI__", {
    configurable: true,
    value: {
      core: {
        invoke: async (cmd: string) => {
          calls.push(cmd);
          const out = handler(cmd);
          if (out instanceof Error) throw out;
          return out;
        },
      },
      event: { listen: async () => () => {} },
    },
  });
  return calls;
}

function clearTauri() {
  Object.defineProperty(window, "__TAURI__", { configurable: true, value: undefined });
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 30) => act(async () => new Promise((res) => setTimeout(res, ms)));

const updateInfo = {
  available: true,
  current_version: "0.3.0",
  version: "0.4.0",
  date: "2026-01-01",
  body: "bug fixes\nmore notes",
};

describe("W21B updater IPC bridge", () => {
  beforeEach(() => clearTauri());

  it("checkForUpdates is a null no-op outside Tauri", async () => {
    assert.equal(await checkForUpdates(), null);
    // installUpdate must not throw outside Tauri either.
    await installUpdate();
  });

  it("checkForUpdates invokes check_for_updates inside Tauri", async () => {
    const calls = installTauriMock((cmd) => (cmd === "check_for_updates" ? updateInfo : null));
    const info = await checkForUpdates();
    assert.deepEqual(calls, ["check_for_updates"]);
    assert.equal(info?.available, true);
    assert.equal(info?.version, "0.4.0");
  });
});

describe("W21B UpdateBanner", () => {
  beforeEach(() => clearTauri());

  it("renders nothing outside Tauri even after the startup delay", async () => {
    const view = await renderInDom(React.createElement(UpdateBanner, { startupDelayMs: 5 }));
    await flush(30);
    assert.equal(view.html().includes("Update"), false);
    view.unmount();
  });

  it("startup check surfaces the banner when an update is available", async () => {
    installTauriMock((cmd) => (cmd === "check_for_updates" ? updateInfo : null));
    const view = await renderInDom(React.createElement(UpdateBanner, { startupDelayMs: 5 }));
    await flush(50);
    assert.match(view.html(), /Klanker v0\.4\.0 available/);
    assert.match(view.html(), /Update &amp; Restart|Update & Restart/);
    assert.match(view.html(), /bug fixes/);
    view.unmount();
  });

  it("stays hidden when the host is up to date", async () => {
    installTauriMock((cmd) =>
      cmd === "check_for_updates" ? { available: false, current_version: "0.4.0" } : null
    );
    const view = await renderInDom(React.createElement(UpdateBanner, { startupDelayMs: 5 }));
    await flush(50);
    assert.equal(view.html().includes("available"), false);
    view.unmount();
  });

  it("dismiss hides the banner", async () => {
    installTauriMock((cmd) => (cmd === "check_for_updates" ? updateInfo : null));
    const view = await renderInDom(React.createElement(UpdateBanner, { startupDelayMs: 5 }));
    await flush(50);
    assert.match(view.html(), /available/);
    const x = document.querySelector('[aria-label="Dismiss update notification"]') as HTMLButtonElement;
    assert.ok(x, "dismiss button present");
    await act(async () => x.click());
    await flush();
    assert.equal(view.html().includes("available"), false);
    view.unmount();
  });

  it("update button triggers install_update; failure surfaces error text", async () => {
    const calls = installTauriMock((cmd) => {
      if (cmd === "check_for_updates") return updateInfo;
      if (cmd === "install_update") return new Error("install failed: io");
      return null;
    });
    const view = await renderInDom(React.createElement(UpdateBanner, { startupDelayMs: 5 }));
    await flush(50);
    const btn = document.querySelector('[aria-label="Update and restart"]') as HTMLButtonElement;
    assert.ok(btn, "update button present");
    await act(async () => btn.click());
    await flush(50);
    assert.ok(calls.includes("install_update"), "install_update invoked");
    assert.match(view.html(), /install failed/);
    view.unmount();
  });
});

describe("W21B Settings Updates section", () => {
  beforeEach(() => clearTauri());

  it("renders nothing outside Tauri", () => {
    const html = renderToStaticMarkup(React.createElement(UpdaterSection));
    assert.equal(html, "");
  });

  it("check flow shows available version and install action", async () => {
    installTauriMock((cmd) => (cmd === "check_for_updates" ? updateInfo : null));
    const view = await renderInDom(React.createElement(UpdaterSection));
    await flush();
    assert.match(view.html(), /Check for updates/);
    assert.match(view.html(), /Not checked yet/);
    const btn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Check for updates")
    ) as HTMLButtonElement;
    await act(async () => btn.click());
    await flush(50);
    assert.match(view.html(), /Version v0\.4\.0 available/);
    assert.match(view.html(), /Install &amp; Restart|Install & Restart/);
    assert.match(view.html(), /current v0\.3\.0/);
    view.unmount();
  });

  it("up-to-date host shows the calm status and no install action", async () => {
    installTauriMock((cmd) =>
      cmd === "check_for_updates" ? { available: false, current_version: "0.4.0" } : null
    );
    const view = await renderInDom(React.createElement(UpdaterSection));
    await flush();
    const btn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Check for updates")
    ) as HTMLButtonElement;
    await act(async () => btn.click());
    await flush(50);
    assert.match(view.html(), /Up to date/);
    assert.equal(view.html().includes("Install &"), false);
    view.unmount();
  });

  it("0.0.1 dev build is not on a channel — no offer, dev status line", async () => {
    installTauriMock((cmd) => {
      if (cmd === "app_version") return "0.0.1";
      if (cmd === "check_for_updates") return { available: false, current_version: "0.0.1" };
      return null;
    });
    const view = await renderInDom(React.createElement(UpdaterSection));
    await flush(50);
    assert.match(view.html(), /current v0\.0\.1/);
    const btn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Check for updates")
    ) as HTMLButtonElement;
    await act(async () => btn.click());
    await flush(50);
    assert.match(view.html(), /dev build/);
    assert.equal(view.html().includes("available"), false);
    assert.equal(view.html().includes("Install &"), false);
    view.unmount();
  });
});
