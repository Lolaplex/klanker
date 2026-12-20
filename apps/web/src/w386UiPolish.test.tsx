import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { MessageBubble, messageTelemetry, formatTelemetryDuration, formatTelemetryCost, formatMessageMetrics } from "./components/ChatConsole.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { mergeMessages } from "./chatSync.ts";
import { readAlwaysShowTelemetry, writeAlwaysShowTelemetry, TELEMETRY_PREF_KEY, TELEMETRY_PREF_EVENT } from "./telemetryPref.ts";
import type { ChatMessage, KlankerInstance } from "./types/klanker.ts";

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

async function flush(ms = 30) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

function composerProps(overrides: Record<string, unknown> = {}): any {
  return {
    instance: inst,
    input: "",
    onInput: () => {},
    onSubmit: () => {},
    onKeyDown: () => {},
    onPaste: () => {},
    onPickFiles: () => {},
    onDrop: () => {},
    onSteer: async () => {},
    files: [],
    setFiles: () => {},
    textareaRef: createRef<HTMLTextAreaElement>(),
    fileRef: createRef<HTMLInputElement>(),
    isLoading: false,
    sendHold: false,
    displaySpeaker: "Nova",
    session: "ses_1",
    workspace: "testing",
    persona: "default",
    ...overrides,
  };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function pressEnter(el: HTMLTextAreaElement) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

describe("composer Enter submit (klanker#386)", () => {
  it("pressing Enter clears the local textarea and syncs the empty draft to the parent", async () => {
    const inputCalls: string[] = [];
    let submitted = 0;
    const r = await renderInDom(
      <PowerComposer {...composerProps({
        onInput: (v: string) => inputCalls.push(v),
        onSubmit: () => { submitted += 1; return true; },
      })} />,
    );
    try {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement;
      assert.ok(ta);
      await act(async () => {
        ta.focus();
        setTextareaValue(ta, "hello klanker");
      });
      assert.equal(ta.value, "hello klanker");
      // Blur once so the parent holds a non-empty draft — the regression oracle
      // is Enter clearing both the local textarea AND that parent draft.
      await act(async () => {
        ta.blur();
        ta.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      assert.deepEqual(inputCalls, ["hello klanker"]);
      await act(async () => ta.focus());
      await pressEnter(ta);
      assert.equal(submitted, 1, "Enter must dispatch through submit()");
      assert.equal(ta.value, "", "textarea must clear immediately after Enter");
      assert.deepEqual(inputCalls, ["hello klanker", ""], "the cleared draft syncs to the parent exactly once");
    } finally {
      r.unmount();
    }
  });

  it("restores the draft when the send is rejected synchronously", async () => {
    const r = await renderInDom(
      <PowerComposer {...composerProps({ onSubmit: () => false })} />,
    );
    try {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        ta.focus();
        setTextareaValue(ta, "do not lose me");
      });
      await pressEnter(ta);
      await flush();
      assert.equal(ta.value, "do not lose me", "rejected send restores the cleared draft");
    } finally {
      r.unmount();
    }
  });

  it("restores the draft when the send promise resolves false, keeps it clear on acceptance", async () => {
    let resolveSend: (v: boolean) => void = () => {};
    const r = await renderInDom(
      <PowerComposer {...composerProps({
        onSubmit: () => new Promise<boolean>((res) => { resolveSend = res; }),
      })} />,
    );
    try {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        ta.focus();
        setTextareaValue(ta, "first attempt");
      });
      await pressEnter(ta);
      assert.equal(ta.value, "", "cleared optimistically while the promise is in flight");
      await act(async () => resolveSend(false));
      await flush();
      assert.equal(ta.value, "first attempt", "a promise resolving false restores the draft");

      await act(async () => {
        setTextareaValue(ta, "second attempt");
      });
      await pressEnter(ta);
      await act(async () => resolveSend(true));
      await flush();
      assert.equal(ta.value, "", "accepted send keeps the composer clear");
    } finally {
      r.unmount();
    }
  });

  it("does not restore over text the user typed after the send", async () => {
    let resolveSend: (v: boolean) => void = () => {};
    const r = await renderInDom(
      <PowerComposer {...composerProps({
        onSubmit: () => new Promise<boolean>((res) => { resolveSend = res; }),
      })} />,
    );
    try {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        ta.focus();
        setTextareaValue(ta, "original");
      });
      await pressEnter(ta);
      assert.equal(ta.value, "");
      await act(async () => {
        setTextareaValue(ta, "new typing");
      });
      await act(async () => resolveSend(false));
      await flush();
      assert.equal(ta.value, "new typing", "restore must never clobber fresh keystrokes");
    } finally {
      r.unmount();
    }
  });
});

describe("plugin ribbon placement (klanker#386)", () => {
  it("MAIN-3: the right rail is retired — the slim primary rail sits inside the shell row below the full-width header", () => {
    const app = readFileSync("src/App.tsx", "utf-8");
    const headerIdx = app.indexOf("<Header");
    const rowIdx = app.indexOf('flex min-h-0 flex-1');
    const railIdx = app.indexOf("<PrimaryRail");
    assert.ok(headerIdx > -1 && rowIdx > -1 && railIdx > -1, "header, shell row and primary rail must all exist");
    assert.ok(headerIdx < rowIdx, "the shell row starts below the header — the topbar spans 100% width");
    assert.ok(rowIdx < railIdx, "the primary rail renders inside the shell row, not beside the topbar");
    assert.equal(app.includes("<PluginRibbon"), false, "the retired right-edge plugin rail must not render as primary chrome");
    const rail = readFileSync("src/components/PrimaryRail.tsx", "utf-8");
    assert.ok(rail.includes("bg-main"), "primary rail shares the chat main background");
  });
});

describe("soft-monochrome theme tokens (klanker#386)", () => {
  it("dark and light blocks carry the exact palette values", () => {
    const css = readFileSync("src/index.css", "utf-8");
    for (const needle of [
      "--bg-main-rgb: 0 0 0;",
      "--bg-surface-rgb: 10 10 10;",
      "--bg-elevated-rgb: 20 20 20;",
      "--bg-hover-rgb: 26 26 26;",
      "--bg-active-rgb: 32 32 32;",
      "--border-subtle-rgb: 28 28 28;",
      "--border-strong-rgb: 46 46 46;",
      "--border-subtle: rgb(var(--border-subtle-rgb));",
      "--border-strong: rgb(var(--border-strong-rgb));",
      "--border-strong-rgb: 46 46 46;",
      "--ink-primary-rgb: 255 255 255;",
      "--ink-secondary-rgb: 163 163 163;",
      "--ink-muted-rgb: 115 115 115;",
      "--ink-dim-rgb: 82 82 82;",
      "--accent-rgb: 255 255 255;",
      "--accent-ink-rgb: 0 0 0;",
      "--accent-hover-rgb: 229 229 229;",
      "--brand-tile: #000000;",
      "--brand-ink: #ffffff;",
      "--brand-edge: #262626;",
      "--bg-main-rgb: 242 242 245;",
      "--bg-surface-rgb: 233 233 238;",
      "--bg-elevated-rgb: 224 224 230;",
      "--bg-hover-rgb: 216 216 223;",
      "--bg-active-rgb: 208 208 216;",
      "--border-subtle-rgb: 216 216 222;",
      "--border-subtle: rgba(29, 29, 31, 0.09);",
      "--border-strong-rgb: 188 188 196;",
      "--border-strong: rgba(29, 29, 31, 0.16);",
      "--ink-primary-rgb: 29 29 31;",
      "--ink-secondary-rgb: 72 72 78;",
      "--ink-muted-rgb: 110 110 115;",
      "--ink-dim-rgb: 142 142 147;",
      "--accent-rgb: 29 29 31;",
      "--accent-ink-rgb: 242 242 245;",
      "--accent-hover-rgb: 58 58 64;",
    ]) {
      assert.ok(css.includes(needle), `missing token: ${needle}`);
    }
  });
});

describe("stable message telemetry (klanker#386)", () => {
  const base: ChatMessage = {
    id: "m1",
    role: "klanker",
    content: "answer",
    timestamp: "2025-01-01T00:00:00.000Z",
  };

  it("mergeMessages preserves the model field across server sync", () => {
    const local: ChatMessage = { ...base, model: "gpt-test-1", tokens_in: 10, tokens_out: 5, elapsed_ms: 100 };
    const server: ChatMessage = { ...base, id: "m1" };
    const merged = mergeMessages([local], [server]);
    assert.equal(merged.length, 1);
    assert.equal((merged[0] as ChatMessage).model, "gpt-test-1", "model must survive the server merge");
    assert.equal(merged[0].tokens_in, 10);
  });

  it("messageTelemetry merges message fields with the trace fallback", () => {
    assert.equal(messageTelemetry({ ...base }), null, "no telemetry anywhere yields null");
    const t = messageTelemetry({ ...base, model: "m-x" }, { elapsed_ms: 120, tokens_in: 3, tokens_out: 4, cost_usd: 0.001, model: "fallback-model" });
    assert.ok(t);
    assert.equal(t.model, "m-x", "message model wins over the fallback");
    assert.equal(t.elapsed_ms, 120);
    assert.equal(t.tokens_in, 3);
    const f = messageTelemetry({ ...base }, { model: "fallback-model" });
    assert.equal(f?.model, "fallback-model", "fallback fills a missing model");
  });

  it("formats duration, cost and the compact metrics line", () => {
    assert.equal(formatTelemetryDuration(100), "100ms");
    assert.equal(formatTelemetryDuration(2400), "2.4s");
    assert.equal(formatTelemetryCost(0.0012), "$0.0012");
    assert.equal(formatTelemetryCost(1.5), "$1.50");
    assert.equal(formatMessageMetrics({ ...base, elapsed_ms: 100, tokens_in: 2, tokens_out: 4 }), "100ms · 6 tok");
  });

  it("persists the always-show preference and fires the change event", () => {
    try { localStorage.removeItem(TELEMETRY_PREF_KEY); } catch { /* noop */ }
    assert.equal(readAlwaysShowTelemetry(), false, "default is off");
    let fired = 0;
    const listener = () => { fired += 1; };
    window.addEventListener(TELEMETRY_PREF_EVENT, listener);
    writeAlwaysShowTelemetry(true);
    window.removeEventListener(TELEMETRY_PREF_EVENT, listener);
    assert.equal(readAlwaysShowTelemetry(), true);
    assert.equal(fired, 1, "the change event propagates to mounted bubbles");
    writeAlwaysShowTelemetry(false);
    assert.equal(readAlwaysShowTelemetry(), false);
  });

  it("renders no inline badges by default but offers the details popover via the info action", async () => {
    const message: ChatMessage = {
      ...base,
      elapsed_ms: 1200,
      tokens_in: 30,
      tokens_out: 12,
      cost_usd: 0.002,
      model: "gpt-test-1",
    };
    const r = await renderInDom(
      <ContextMenuProvider>
        <MessageBubble instance={inst} message={message} name="klanker" thinking={false} />
      </ContextMenuProvider>,
    );
    try {
      assert.equal(document.querySelector('[data-testid="message-telemetry-inline"]'), null, "no inline telemetry by default");
      assert.equal(document.querySelector('[data-testid="message-telemetry-popover"]'), null, "popover starts closed");
      const infoBtn = document.querySelector('button[aria-label="Message details"]') as HTMLButtonElement;
      assert.ok(infoBtn, "the hover action bar carries the info button");
      await act(async () => infoBtn.click());
      const popover = document.querySelector('[data-testid="message-telemetry-popover"]');
      assert.ok(popover, "clicking the info button opens the popover");
      const text = popover!.textContent || "";
      assert.ok(text.includes("gpt-test-1"), "popover shows the model");
      assert.ok(text.includes("1.2s"), "popover shows the duration");
      assert.ok(text.includes("30 in / 12 out"), "popover shows the token split");
      assert.ok(text.includes("$0.0020"), "popover shows the cost");
      const closeBtn = popover!.querySelector('button[aria-label="Close message details"]') as HTMLButtonElement;
      await act(async () => closeBtn.click());
      assert.equal(document.querySelector('[data-testid="message-telemetry-popover"]'), null, "close button dismisses the popover");
    } finally {
      r.unmount();
    }
  });

  it("shows the muted inline telemetry line when the preference is on", async () => {
    writeAlwaysShowTelemetry(true);
    const message: ChatMessage = { ...base, elapsed_ms: 100, tokens_in: 2, tokens_out: 4, model: "gpt-test-1" };
    const r = await renderInDom(
      <ContextMenuProvider>
        <MessageBubble instance={inst} message={message} name="klanker" thinking={false} />
      </ContextMenuProvider>,
    );
    try {
      const inline = document.querySelector('[data-testid="message-telemetry-inline"]');
      assert.ok(inline, "inline telemetry renders when the preference is on");
      const text = inline!.textContent || "";
      assert.ok(text.includes("gpt-test-1") && text.includes("100ms"), "inline line carries model and duration");
    } finally {
      r.unmount();
      writeAlwaysShowTelemetry(false);
    }
  });

  it("hides telemetry controls entirely when the turn carries none", async () => {
    const r = await renderInDom(
      <ContextMenuProvider>
        <MessageBubble instance={inst} message={{ ...base }} name="klanker" thinking={false} />
      </ContextMenuProvider>,
    );
    try {
      assert.equal(document.querySelector('button[aria-label="Message details"]'), null);
      assert.equal(document.querySelector('[data-testid="message-telemetry-inline"]'), null);
    } finally {
      r.unmount();
    }
  });
});
