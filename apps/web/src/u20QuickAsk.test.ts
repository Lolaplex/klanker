import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { quickAskShortcutFormatError } from "./services/desktopApi.ts";
// Pre-warm the lazily-chunked markdown renderer — the flow assertions
// measure stream->render, not code-split import latency.
import "./components/MarkdownRenderer.tsx";

type InvokeCall = { cmd: string; args?: Record<string, unknown> };

function installTauriMock(invokeCalls: InvokeCall[]) {
  const listeners = new Map<string, (event: { payload?: unknown }) => void>();
  Object.defineProperty(window, "__TAURI__", {
    configurable: true,
    value: {
      core: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          invokeCalls.push({ cmd, args });
          if (cmd === "legacy_state") return {};
          if (cmd === "serve_ensure_local") {
            // abi/v1 §3.4: the managed serve's bearer arrives scoped on
            // ServeStatus — the webview never reads keyring values.
            return { state: "running", pid: 4321, owned: true, port: 8787, host: "127.0.0.1", klanker_version: "test", detail: null, token: "test-token" };
          }
          if (cmd === "secret_status") return true;
          if (cmd === "get_quick_ask_config") return { enabled: true, shortcut: "Alt+Space" };
          return null;
        },
      },
      event: {
        listen: async (name: string, cb: (event: { payload?: unknown }) => void) => {
          listeners.set(name, cb);
          return () => listeners.delete(name);
        },
      },
    },
  });
  return listeners;
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function setTextareaValue(input: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setter, "textarea value setter missing");
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function sse(events: object[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("U20 desktop quick-ask bridge contracts", () => {
  it("validates only the input shape locally and leaves registration truth to Rust", () => {
    assert.equal(quickAskShortcutFormatError("Alt+Space"), null);
    assert.equal(quickAskShortcutFormatError("Ctrl+Shift+K"), null);
    assert.equal(quickAskShortcutFormatError(""), "hotkey is empty");
    assert.equal(quickAskShortcutFormatError("K"), "use a modifier plus a key, e.g. Alt+Space");
    assert.equal(quickAskShortcutFormatError("Alt+"), "hotkey has an empty key or modifier");
  });
});

describe("U20 QuickAskApp live relay flow", () => {
  it("loads selectors, streams markdown, opens the session in main, and handles Escape", async () => {
    localStorage.clear();
    const invokeCalls: InvokeCall[] = [];
    const listeners = installTauriMock(invokeCalls);
    const { QuickAskApp } = await import("./components/QuickAskApp.tsx");

    const fetches: { url: string; init?: RequestInit }[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      fetches.push({ url, init });
      if (url.endsWith("/v1/workspaces")) {
        return new Response(JSON.stringify({ workspaces: [{ id: "alpha", label: "Alpha" }] }), { status: 200 });
      }
      if (url.includes("/v1/personas")) {
        return new Response(JSON.stringify({ personas: [{ id: "nova", name: "Nova" }] }), { status: 200 });
      }
      if (url.endsWith("/v1/chat/stream")) {
        return sse([
          { type: "start", run: "run-test" },
          { type: "delta", text: "Hello" },
          { type: "delta", text: " **world**" },
          { type: "trailer", session: "ses_mock", returncode: 0 },
        ]);
      }
      return new Response("not found", { status: 404 });
    };

    const rendered = await renderInDom(React.createElement(QuickAskApp));
    try {
      await act(async () => new Promise((res) => setTimeout(res, 60)));
      assert.ok(document.body.textContent?.includes("quick ask"), "spotlight chrome missing");
      // Boot starts on mount: the first open event may fire before this lazy
      // chunk has installed its listener.
      assert.equal(invokeCalls.some((c) => c.cmd === "serve_ensure_local"), true, "bootstrap did not start on mount");
      await act(async () => {
        listeners.get("klanker:quick-ask-open")?.({});
        await new Promise((res) => setTimeout(res, 60));
      });
      const textarea = document.querySelector('textarea[aria-label="Quick ask prompt"]') as HTMLTextAreaElement;
      assert.ok(textarea, "auto-focused prompt input missing");

      await act(async () => {
        setTextareaValue(textarea, "draft");
      });
      await act(async () => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      assert.equal(textarea.value, "", "Escape did not clear a non-empty input");
      assert.equal(invokeCalls.some((c) => c.cmd === "hide_quick_ask"), false, "Escape hid the window while input was non-empty");

      await act(async () => {
        setTextareaValue(textarea, "hello quick ask");
        textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await new Promise((res) => setTimeout(res, 60));
      });

      const stream = fetches.find((c) => c.url.endsWith("/v1/chat/stream"));
      assert.ok(stream, "no /v1/chat/stream call captured");
      assert.equal(stream?.init?.method, "POST");
      const body = JSON.parse(String(stream?.init?.body || "{}")) as Record<string, unknown>;
      assert.ok(String(body.text).startsWith("hello quick ask"), "user input must lead the prompt");
      assert.ok(String(body.text).includes("concisely"), "Enter submits in short mode with the concise hint");
      assert.equal(body.workspace, "alpha");
      assert.equal(body.persona, "nova");
      assert.equal(body.turn_mode, "auto");
      assert.match(String(body.session), /^ses_[a-f0-9]{12}$/);
      assert.ok(String(body.run).length >= 32, "run id missing");
      assert.equal((stream?.init?.headers as Record<string, string>)?.Authorization, "Bearer test-token");
      assert.ok(document.body.textContent?.includes("Hello"), "streamed answer text missing");
      const mdDeadline = Date.now() + 5000;
      while (!document.querySelector("strong")?.textContent?.includes("world") && Date.now() < mdDeadline) {
        await act(async () => new Promise((res) => setTimeout(res, 25)));
      }
      assert.ok(document.querySelector("strong")?.textContent?.includes("world"), "streamed markdown was not rendered");

      const open = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").includes("Open in full app")) as HTMLButtonElement;
      assert.ok(open, "Open in full app action missing");
      await act(async () => {
        open.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const openCall = invokeCalls.find((c) => c.cmd === "open_main_session");
      assert.ok(openCall, "open_main_session IPC missing");
      assert.equal(openCall.args?.workspace, "alpha");
      assert.equal(openCall.args?.persona, "nova");
      assert.equal(openCall.args?.session, "ses_mock");

      await act(async () => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((res) => setTimeout(res, 20));
      });
      assert.ok(invokeCalls.some((c) => c.cmd === "hide_quick_ask"), "Escape on empty input did not hide quick-ask");
    } finally {
      rendered.unmount();
      (globalThis as { fetch: unknown }).fetch = originalFetch;
    }
  });
});
