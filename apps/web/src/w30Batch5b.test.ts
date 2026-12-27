import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { serveToProcess, api } from "./services/api.ts";
import { linkDegraded } from "./components/Header.tsx";
import { linkFromStatus } from "./activity/link.ts";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import { InstanceSheet } from "./components/InstanceSheet.tsx";
import { setTrayIcon } from "./services/desktopApi.ts";
import { startupMark } from "./startupTrace.ts";
import type { KlankerInstance, ProcessStatus } from "./types/klanker.ts";

const h = React.createElement;

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    root,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function flush(ms = 40) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

function installTauriInvoke(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  Object.defineProperty(window, "__TAURI__", {
    value: { core: { invoke } },
    configurable: true,
    writable: true,
  });
}

const localInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

describe("W30 #178/#180 warming serve state", () => {
  it("serveToProcess maps warming without pretending ready and exposes ownership", () => {
    const warming = serveToProcess({
      state: "warming",
      pid: 123,
      owned: true,
      port: 8787,
      detail: "serve warming",
    });
    assert.equal(warming.state, "warming");
    assert.equal(warming.is_running, false);
    assert.equal(warming.owned, true);

    const ready = serveToProcess({ state: "ready", pid: 123, owned: false, port: 8787 });
    assert.equal(ready.state, "running");
    assert.equal(ready.is_running, true);
    assert.equal(ready.owned, false);
  });

  it("warming is boot progress, not a degraded relay link", () => {
    const status = { is_running: false, port: 8787, state: "warming" } as ProcessStatus;
    assert.equal(linkDegraded(status), false);
    assert.equal(linkDegraded({ ...status, state: "lost" }), true);
    assert.equal(linkFromStatus(status), "connecting");
  });

  it("getGatewayStatus preserves relay warming instead of reporting running", async () => {
    const originalFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = async (input) => {
      requested.push(String(input));
      return new Response(JSON.stringify({ ok: true, ready: false, status: "warming", port: 8787 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const status = await api.getGatewayStatus(localInstance);
      assert.equal(status.state, "warming");
      assert.equal(status.is_running, false);
      assert.equal(status.port, 8787);
      assert.equal(requested.some((url) => url.includes("/v1/workspaces")), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("isRelayWarmingResponse matches only 503 warming replies and never masks auth or server errors", async () => {
    const { isRelayWarmingResponse } = await import("./services/api.ts");
    assert.equal(
      isRelayWarmingResponse(503, JSON.stringify({ ok: false, status: "warming", error: "relay warming" })),
      true,
    );
    assert.equal(isRelayWarmingResponse(503, '{"ok": false, "error": "upstream unavailable"}'), false);
    assert.equal(isRelayWarmingResponse(401, '{"ok": false, "status": "warming"}'), false);
    assert.equal(isRelayWarmingResponse(500, "relay warming"), false);
  });
});

describe("W30 #176 startup trace marks", () => {
  it("records one opt-in performance mark per name", () => {
    window.__KLANKER_STARTUP_MARKS__ = {};
    localStorage.setItem("klanker.startupTrace", "1");
    startupMark("first_chat_render");
    startupMark("first_chat_render");
    assert.equal(Object.keys(window.__KLANKER_STARTUP_MARKS__).length, 1);
    assert.equal(typeof window.__KLANKER_STARTUP_MARKS__.first_chat_render, "number");
    localStorage.removeItem("klanker.startupTrace");
  });
});

describe("W30 #179 restart klanker", () => {
  it("Settings renders no Stop button and the restart button calls serve_restart", async () => {
    const calls: string[] = [];
    installTauriInvoke(async (cmd) => {
      calls.push(cmd);
      if (cmd === "autostart_is_enabled") return false;
      if (cmd === "klanker_version") return { klanker_version: "0.0.0" };
      if (cmd === "get_quick_ask_config") return { enabled: false, shortcut: "Alt+Space" };
      if (cmd === "serve_restart") return { state: "ready", owned: true, port: 8787 };
      return null;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
    const settings = { workspace: "", autostart: false, hub_mode: false };
    const r = await renderInDom(h(SettingsPanel, {
      settings,
      instance: localInstance,
      initialTab: "host",
      onClose: () => {},
      onSave: () => {},
    }));
    try {
      await flush(80);
      assert.ok(!document.querySelector('[data-testid="settings-stop-serve"]'), "Stop serve button must be gone");
      const button = document.querySelector('[data-testid="settings-restart"]') as HTMLButtonElement | null;
      assert.ok(button, "Restart button missing");
      await act(async () => button.click());
      await flush(40);
      assert.ok(calls.includes("serve_restart"), `serve_restart not invoked: ${calls.join(",")}`);
      const note = document.querySelector('[data-testid="settings-desktop-advanced"] p');
      assert.ok(note && note.textContent && note.textContent.trim().length > 0, "restart done note missing");
    } finally {
      r.unmount();
      globalThis.fetch = originalFetch;
      delete (window as { __TAURI__?: unknown }).__TAURI__;
    }
  });
});

describe("W30 #116 foreign serve adoption UX", () => {
  it("renders Adopt and two-click Replace actions for an unowned auth mismatch", async () => {
    const adopted: string[] = [];
    let restarted = 0;
    let saves = 0;
    installTauriInvoke(async (cmd, args) => {
      if (cmd === "serve_adopt") {
        adopted.push(String(args?.token || ""));
        return { state: "ready", owned: false, port: 8787 };
      }
      if (cmd === "serve_restart") {
        restarted += 1;
        return { state: "starting", owned: true, port: 8787 };
      }
      return null;
    });
    const originalAuthStatus = api.authStatus;
    api.authStatus = (async () => ({ authenticated: false })) as typeof api.authStatus;
    const status = {
      is_running: false,
      port: 8787,
      state: "lost",
      detail: "auth token mismatch",
      owned: false,
    } as ProcessStatus;
    const r = await renderInDom(h(InstanceSheet, {
      instance: localInstance,
      status,
      onSave: () => { saves += 1; },
      onDelete: () => {},
      onClose: () => {},
    }));
    try {
      await flush(80);
      const card = document.querySelector('[data-testid="foreign-serve-card"]');
      assert.ok(card, "foreign serve card missing");
      assert.ok(card.textContent?.includes("Foreign local serve detected"));
      const input = document.querySelector('input[aria-label="Foreign serve token"]') as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      assert.ok(setter, "input value setter missing");
      await act(async () => {
        setter.call(input, "  pasted-token  ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const adopt = document.querySelector('[data-testid="adopt-serve"]') as HTMLButtonElement;
      assert.equal(adopt.disabled, false, "token input did not enable Adopt");
      await act(async () => adopt.click());
      await flush(30);
      assert.deepEqual(adopted, ["pasted-token"]);
      assert.equal(saves, 0, "Adopt must not route through the save hook's restart-on-secret-change path");
      assert.ok(document.body.textContent?.includes("adopted"), "adopt success note missing");

      const replace = document.querySelector('[data-testid="replace-serve"]') as HTMLButtonElement;
      await act(async () => replace.click());
      await flush(10);
      assert.equal(restarted, 0, "Replace fired without the second confirmation click");
      assert.ok(replace.textContent?.includes("Click again"), "inline confirmation copy missing");
      await act(async () => replace.click());
      await flush(30);
      assert.equal(restarted, 1, "confirmed Replace did not restart");
    } finally {
      r.unmount();
      api.authStatus = originalAuthStatus;
      delete (window as { __TAURI__?: unknown }).__TAURI__;
    }
  });
});

describe("W30 #194 dynamic tray icon bridge", () => {
  it("serializes RGBA pixels for set_tray_icon and no-ops outside desktop", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    installTauriInvoke(async (cmd, args) => {
      calls.push({ cmd, args });
      return null;
    });
    const rgba = new Uint8Array(32 * 32 * 4);
    rgba[0] = 255;
    await setTrayIcon(rgba, 32, 32);
    assert.equal(calls[0]?.cmd, "set_tray_icon");
    assert.equal(calls[0]?.args?.width, 32);
    assert.equal(calls[0]?.args?.height, 32);
    assert.equal((calls[0]?.args?.rgba as number[]).length, 32 * 32 * 4);
    delete (window as { __TAURI__?: unknown }).__TAURI__;
    await setTrayIcon(rgba, 32, 32);
    assert.equal(calls.length, 1);
  });
});
