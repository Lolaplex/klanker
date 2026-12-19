import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  AMBIENT_SHORTCUTS,
  ambientContextLabel,
  buildAmbientPrompt,
  sanitizeAmbientContext,
} from "./ambientState.ts";

type InvokeCall = { cmd: string; args?: Record<string, unknown> };

function installTauriMock(invokeCalls: InvokeCall[], ambientContext: unknown = null) {
  const listeners = new Map<string, (event: { payload?: unknown }) => void>();
  Object.defineProperty(window, "__TAURI__", {
    configurable: true,
    value: {
      core: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          invokeCalls.push({ cmd, args });
          if (cmd === "legacy_state") return {};
          if (cmd === "serve_ensure_local") {
            return { state: "running", pid: 4321, owned: true, port: 8787, host: "127.0.0.1", klanker_version: "test", detail: null, token: "test-token" };
          }
          if (cmd === "secret_status") return true;
          if (cmd === "get_quick_ask_config") return { enabled: true, shortcut: "Alt+Space" };
          if (cmd === "ambient_capture_context") return ambientContext;
          if (cmd === "ambient_shortcuts") return { toggle_pill: "Alt+Space", dictate: "Ctrl+Shift+Space", read_aloud: "Alt+Shift+S" };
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

function installFetchMock(fetches: { url: string; init?: RequestInit }[], speakStatus = 503) {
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
    if (url.endsWith("/v1/voice/speak")) {
      return new Response("unavailable", { status: speakStatus });
    }
    if (url.endsWith("/v1/chat/stream")) {
      return sse([
        { type: "start", run: "run-test" },
        { type: "delta", text: "answer text" },
        { type: "trailer", session: "ses_mock", returncode: 0 },
      ]);
    }
    return new Response("not found", { status: 404 });
  };
  return () => { globalThis.fetch = originalFetch; };
}

async function flush(ms = 60) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

describe("ambient state helpers (klanker#363)", () => {
  it("declares the dumbo-parity shortcut map", () => {
    assert.equal(AMBIENT_SHORTCUTS.togglePill, "Alt+Space");
    assert.equal(AMBIENT_SHORTCUTS.dictate, "Ctrl+Shift+Space");
    assert.equal(AMBIENT_SHORTCUTS.readAloud, "Alt+Shift+S");
    assert.equal(AMBIENT_SHORTCUTS.stopSpeech, "Escape");
  });

  it("sanitizeAmbientContext strips whitespace-only fields and bounds length", () => {
    assert.equal(sanitizeAmbientContext(null), null);
    assert.equal(sanitizeAmbientContext({ selectionText: "   ", windowTitle: "  " }), null, "whitespace-only context must vanish");
    const clean = sanitizeAmbientContext({ selectionText: "  hello  ", windowTitle: " Term ", sourceApp: "" });
    assert.equal(clean?.selectionText, "hello");
    assert.equal(clean?.windowTitle, "Term");
    assert.equal(clean?.sourceApp, undefined);
    const huge = sanitizeAmbientContext({ selectionText: "x".repeat(5000) });
    assert.ok((huge?.selectionText?.length || 0) <= 2001, "selection must be length-bounded");
  });

  it("buildAmbientPrompt attaches context cleanly and hints concise answers in short mode", () => {
    const plain = buildAmbientPrompt("what is this", "short");
    assert.ok(plain.startsWith("what is this"));
    assert.ok(plain.includes("concisely"), "short mode carries the concise hint");
    const detailed = buildAmbientPrompt("what is this", "detailed");
    assert.equal(detailed, "what is this", "detailed mode is the bare input without hint or context");
    const withCtx = buildAmbientPrompt("explain", "detailed", {
      selectionText: "SELECTED_TEXT",
      windowTitle: "Editor",
      sourceApp: "code",
    });
    assert.ok(withCtx.includes("SELECTED_TEXT"), "selection must ride along");
    assert.ok(withCtx.includes("app: code"), "provenance line missing");
    assert.ok(withCtx.includes("window: Editor"));
    assert.ok(withCtx.indexOf("SELECTED_TEXT") < withCtx.indexOf("explain"), "context leads, input follows");
    assert.ok(!withCtx.includes("concisely"), "detailed mode never hints conciseness");
  });

  it("ambientContextLabel prefers app/window provenance with a selection preview", () => {
    assert.equal(ambientContextLabel({ sourceApp: "code", windowTitle: "Ed", selectionText: "sel" }), "code — Ed: sel");
    assert.equal(ambientContextLabel({ selectionText: "only" }), "only");
  });
});

describe("ambient pill live flow (klanker#363)", () => {
  it("Enter submits short mode, Shift+Enter detailed mode", async () => {
    localStorage.clear();
    const invokeCalls: InvokeCall[] = [];
    installTauriMock(invokeCalls);
    const fetches: { url: string; init?: RequestInit }[] = [];
    const restoreFetch = installFetchMock(fetches);
    const { QuickAskApp } = await import("../components/QuickAskApp.tsx");
    const rendered = await renderInDom(React.createElement(QuickAskApp));
    try {
      await flush(80);
      const textarea = document.querySelector('textarea[aria-label="Quick ask prompt"]') as HTMLTextAreaElement;
      assert.ok(textarea, "prompt input missing");
      await act(async () => {
        setTextareaValue(textarea, "short question");
        textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await new Promise((res) => setTimeout(res, 80));
      });
      const shortCall = fetches.find((c) => c.url.endsWith("/v1/chat/stream"));
      assert.ok(shortCall, "Enter did not submit");
      const shortBody = JSON.parse(String(shortCall?.init?.body || "{}")) as { text?: string };
      assert.ok(shortBody.text?.startsWith("short question"));
      assert.ok(shortBody.text?.includes("concisely"), "Enter must submit in short mode");

      await flush(40);
      await act(async () => {
        setTextareaValue(textarea, "detailed question");
        textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
        await new Promise((res) => setTimeout(res, 80));
      });
      const streamCalls = fetches.filter((c) => c.url.endsWith("/v1/chat/stream"));
      assert.equal(streamCalls.length, 2, "Shift+Enter did not submit a second turn");
      const detailBody = JSON.parse(String(streamCalls[1]?.init?.body || "{}")) as { text?: string };
      assert.equal(detailBody.text, "detailed question", "Shift+Enter submits detailed mode without the concise hint");
    } finally {
      rendered.unmount();
      restoreFetch();
    }
  });

  it("attaches the captured context pill on summon and dismisses it on click", async () => {
    localStorage.clear();
    const invokeCalls: InvokeCall[] = [];
    const listeners = installTauriMock(invokeCalls, {
      selection_text: "AMBIENT_SELECTION",
      window_title: "Editor — file.ts",
      source_app: "code",
    });
    const fetches: { url: string; init?: RequestInit }[] = [];
    const restoreFetch = installFetchMock(fetches);
    const { QuickAskApp } = await import("../components/QuickAskApp.tsx");
    const rendered = await renderInDom(React.createElement(QuickAskApp));
    try {
      await flush(80);
      await act(async () => {
        listeners.get("klanker:quick-ask-open")?.({});
        await new Promise((res) => setTimeout(res, 60));
      });
      const pill = document.querySelector('[data-testid="ambient-context-pill"]');
      assert.ok(pill, "context pill missing after explicit summon");
      assert.ok((pill?.textContent || "").includes("AMBIENT_SELECTION") || (pill?.getAttribute("title") || "").includes("AMBIENT_SELECTION"));
      assert.ok(invokeCalls.some((c) => c.cmd === "ambient_capture_context"), "context capture command never invoked");

      // The captured selection rides inside the next turn's prompt.
      const textarea = document.querySelector('textarea[aria-label="Quick ask prompt"]') as HTMLTextAreaElement;
      await act(async () => {
        setTextareaValue(textarea, "explain this");
        textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await new Promise((res) => setTimeout(res, 80));
      });
      const streamCall = fetches.find((c) => c.url.endsWith("/v1/chat/stream"));
      const body = JSON.parse(String(streamCall?.init?.body || "{}")) as { text?: string };
      assert.ok(body.text?.includes("AMBIENT_SELECTION"), "selection context missing from the submitted prompt");

      const dismiss = pill?.querySelector('button[aria-label="Dismiss attached context"]') as HTMLButtonElement;
      assert.ok(dismiss, "dismiss button missing");
      await act(async () => {
        dismiss.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      assert.equal(document.querySelector('[data-testid="ambient-context-pill"]'), null, "dismissed context pill must vanish");
    } finally {
      rendered.unmount();
      restoreFetch();
    }
  });

  it("Escape stops speech playback before any other Escape behavior", async () => {
    localStorage.clear();
    const invokeCalls: InvokeCall[] = [];
    installTauriMock(invokeCalls);
    const fetches: { url: string; init?: RequestInit }[] = [];
    const restoreFetch = installFetchMock(fetches);
    let cancelled = 0;
    const spoken: string[] = [];
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: (u: { text?: string }) => { spoken.push(u.text || ""); },
        cancel: () => { cancelled += 1; },
      },
    });
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
      configurable: true,
      writable: true,
      value: class {
        text: string;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text: string) { this.text = text; }
      },
    });
    const { QuickAskApp } = await import("../components/QuickAskApp.tsx");
    const rendered = await renderInDom(React.createElement(QuickAskApp));
    try {
      await flush(80);
      const textarea = document.querySelector('textarea[aria-label="Quick ask prompt"]') as HTMLTextAreaElement;
      await act(async () => {
        setTextareaValue(textarea, "give me something to read");
        textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await new Promise((res) => setTimeout(res, 100));
      });
      assert.ok(document.body.textContent?.includes("answer text"), "no answer streamed to read aloud");

      const readBtn = document.querySelector('button[aria-label="Read aloud"]') as HTMLButtonElement;
      assert.ok(readBtn, "read-aloud control missing");
      await act(async () => {
        readBtn.click();
        await new Promise((res) => setTimeout(res, 80));
      });
      assert.ok(spoken.length === 1 && spoken[0].includes("answer text"), "last reply was not spoken");
      assert.ok(document.querySelector('button[aria-label="Stop reading aloud"]'), "speaking state did not engage");

      await act(async () => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((res) => setTimeout(res, 30));
      });
      assert.ok(cancelled >= 1, "Escape did not cancel speech synthesis");
      assert.ok(document.querySelector('button[aria-label="Read aloud"]'), "speech state did not return to idle");
      assert.equal(invokeCalls.some((c) => c.cmd === "hide_quick_ask"), false, "Escape while speaking must not hide the pill");
    } finally {
      rendered.unmount();
      restoreFetch();
      delete (window as { speechSynthesis?: unknown }).speechSynthesis;
    }
  });

  it("renders capsule chrome and hides the target selectors behind the toggle", async () => {
    localStorage.clear();
    const invokeCalls: InvokeCall[] = [];
    installTauriMock(invokeCalls);
    const fetches: { url: string; init?: RequestInit }[] = [];
    const restoreFetch = installFetchMock(fetches);
    const { QuickAskApp } = await import("../components/QuickAskApp.tsx");
    const rendered = await renderInDom(React.createElement(QuickAskApp));
    try {
      await flush(80);
      const pill = document.querySelector('[data-testid="ambient-pill"]');
      assert.ok(pill, "ambient pill chrome missing");
      assert.ok((pill?.className || "").includes("rounded-2xl"), "capsule rounding missing");
      assert.equal(document.querySelector('[aria-label="Workspace"]'), null, "workspace selector must default to hidden");
      const toggle = document.querySelector('button[aria-label="Toggle target selector"]') as HTMLButtonElement;
      assert.ok(toggle, "target toggle missing");
      await act(async () => {
        toggle.click();
        await new Promise((res) => setTimeout(res, 30));
      });
      assert.ok(document.querySelector('[aria-label="Workspace"]'), "toggled target selector did not appear");
    } finally {
      rendered.unmount();
      restoreFetch();
    }
  });
});
