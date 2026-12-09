import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import type { KlankerInstance } from "./types/klanker.ts";
import type { QuickAskConfig } from "./services/desktopApi.ts";

const h = React.createElement;

type InvokeCall = { cmd: string; args?: Record<string, unknown> };

const localInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

function installTauriInvoke(config: QuickAskConfig): InvokeCall[] {
  const calls: InvokeCall[] = [];
  Object.defineProperty(window, "__TAURI__", {
    configurable: true,
    value: {
      core: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push({ cmd, args });
          if (cmd === "autostart_is_enabled") return false;
          if (cmd === "klanker_version") return { klanker_version: "0.0.0-test" };
          if (cmd === "get_quick_ask_config") return { ...config };
          if (cmd === "set_quick_ask_config") {
            const shortcut = String(args?.shortcut || "");
            return {
              enabled: Boolean(args?.enabled),
              shortcut,
              registered: true,
              registered_shortcut: shortcut,
              registration_error: null,
            };
          }
          return null;
        },
      },
    },
  });
  return calls;
}

function installFetchMock() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/v1/host")) {
      return new Response(JSON.stringify({ host_label: "test-host" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return originalFetch;
}

async function renderSettings() {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(h(SettingsPanel, {
    settings: { workspace: "", autostart: false, hub_mode: false },
    instance: localInstance,
    initialTab: "host",
    onClose: () => {},
    onSave: () => {},
  })));
  return {
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function flush(ms = 60) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  assert.ok(setter, "input value setter missing");
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function buttonByText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === text);
  assert.ok(button, `button missing: ${text}`);
  return button as HTMLButtonElement;
}

function cleanup(originalFetch: typeof fetch, unmount: () => void) {
  unmount();
  globalThis.fetch = originalFetch;
  delete (window as { __TAURI__?: unknown }).__TAURI__;
  document.body.innerHTML = "";
}

describe("quick-ask hotkey registration recovery", () => {
  it("renders a conflict warning, focuses the shortcut input, and clears after a valid save", async () => {
    const calls = installTauriInvoke({
      enabled: true,
      shortcut: "Alt+Space",
      registered: false,
      registered_shortcut: null,
      registration_error: "register global shortcut Alt+Space: HotKey already registered",
    });
    const originalFetch = installFetchMock();
    const rendered = await renderSettings();
    try {
      await flush(90);
      const warning = document.querySelector('[data-testid="quick-ask-hotkey-conflict"]');
      assert.ok(warning, "conflict warning missing");
      assert.ok(warning.textContent?.includes("HotKey already registered"), "concise conflict reason missing");
      const input = document.querySelector('input[aria-label="Quick-Ask global hotkey"]') as HTMLInputElement | null;
      assert.ok(input, "shortcut input missing");

      const change = Array.from(warning.querySelectorAll("button")).find((b) => (b.textContent || "").includes("Change shortcut")) as HTMLButtonElement;
      assert.ok(change, "Change shortcut action missing");
      await act(async () => change.click());
      assert.equal(document.activeElement, input, "Change shortcut did not focus the input");

      await act(async () => setInputValue(input, "Ctrl+Shift+K"));
      await flush(20);
      const apply = buttonByText("apply");
      assert.equal(apply.disabled, false, "apply stayed disabled for a changed shortcut");
      await act(async () => apply.click());
      await flush(80);

      const save = calls.find((c) => c.cmd === "set_quick_ask_config");
      assert.ok(save, "set_quick_ask_config not invoked");
      assert.equal(save.args?.enabled, true);
      assert.equal(save.args?.shortcut, "Ctrl+Shift+K");
      assert.equal(document.querySelector('[data-testid="quick-ask-hotkey-conflict"]'), null, "conflict warning did not clear");
      assert.ok(document.querySelector('[data-testid="quick-ask-hotkey-active"]'), "healthy active indicator missing");
    } finally {
      cleanup(originalFetch, rendered.unmount);
    }
  });

  it("accepts older bridge payloads without registration fields", async () => {
    installTauriInvoke({ enabled: true, shortcut: "Alt+Space" });
    const originalFetch = installFetchMock();
    const rendered = await renderSettings();
    try {
      await flush(90);
      assert.equal(document.querySelector('[data-testid="quick-ask-hotkey-conflict"]'), null, "legacy payload produced a false conflict");
      assert.equal(document.querySelector('[data-testid="quick-ask-hotkey-active"]'), null, "legacy payload invented active state");
      assert.ok(document.querySelector('input[aria-label="Quick-Ask global hotkey"]'), "settings hotkey input missing");
    } finally {
      cleanup(originalFetch, rendered.unmount);
    }
  });

  it("keeps invalid no-modifier input loud and does not invoke a save", async () => {
    const calls = installTauriInvoke({
      enabled: true,
      shortcut: "Alt+Space",
      registered: true,
      registered_shortcut: "Alt+Space",
      registration_error: null,
    });
    const originalFetch = installFetchMock();
    const rendered = await renderSettings();
    try {
      await flush(90);
      const input = document.querySelector('input[aria-label="Quick-Ask global hotkey"]') as HTMLInputElement;
      await act(async () => setInputValue(input, "K"));
      await flush(20);
      await act(async () => buttonByText("apply").click());
      await flush(40);
      assert.equal(calls.some((c) => c.cmd === "set_quick_ask_config"), false, "invalid shortcut reached the Rust save command");
      assert.ok(document.body.textContent?.includes("use a modifier plus a key"), "local validation error missing");
    } finally {
      cleanup(originalFetch, rendered.unmount);
    }
  });
});
