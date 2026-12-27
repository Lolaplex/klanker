import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { injectSteer } from "./services/streamExtrasApi.ts";
import type { KlankerInstance } from "./types/klanker.ts";

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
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

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  user_id: "4242",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

describe("U19 border hierarchy and monochrome chrome", () => {
  it("keeps provider refresh available inside the picker", async () => {
    let refreshed = 0;
    const r = await renderInDom(React.createElement(ProviderModelPicker, {
      providers: [{ name: "lmstudio", kind: "openai_compat", models: ["qwen"] }],
      favorites: [],
      pick: { provider: "lmstudio", model: "qwen" },
      stale: false,
      disabled: false,
      onPick: () => {},
      onStar: () => {},
      onRefresh: () => { refreshed += 1; },
    }));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(trigger, "picker trigger missing");
      await act(async () => trigger.click());
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      const refresh = document.querySelector('button[aria-label="Refresh providers"]') as HTMLButtonElement;
      assert.ok(refresh, "provider refresh control missing");
      assert.equal(refresh.disabled, false, "online provider refresh is disabled");
      await act(async () => refresh.click());
      assert.equal(refreshed, 1, "provider refresh click did not reach its callback");
    } finally {
      r.unmount();
    }
  });
});

describe("U19 Enter-to-steer and exact /v1/inject wire", () => {
  it("posts the web session contract and surfaces a 409 refusal loudly", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let status = 200;
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      const body = status === 409 ? { error: "no active run for session", session: "ses_1", active: false } : { ok: true, steered: true, active: true };
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    };
    try {
      await injectSteer(inst, { session: "ses_1", text: "steer left", workspace: "alpha" });
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.endsWith("/v1/inject"), calls[0].url);
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
        session_id: "ses_1",
        session: "ses_1",
        text: "steer left",
        workspace: "alpha",
      });
      status = 409;
      await assert.rejects(
        () => injectSteer({ ...inst, user_id: "web-user" } as KlankerInstance, { session: "ses_1", text: "x", workspace: "alpha" }),
        /steer refused — 409: no active run for session/
      );
      assert.equal(calls.length, 2, "non-numeric web user ids must not be refused client-side");
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });

  it("Enter while loading invokes steer, clears input on success, and never starts a second turn", async () => {
    const calls: string[] = [];
    let cleared = false;
    let sent = false;
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/inject")) {
        calls.push(String(init?.body));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const r = await renderInDom(React.createElement(ChatConsole, {
      instance: inst,
      speakerName: "Nova",
      messages: [],
      input: "steer left",
      onInput: (v: string) => { if (v === "") cleared = true; },
      onSendMessage: () => { sent = true; },
      onStop: () => {},
      isLoading: true,
      sendHold: false,
      sessionLabel: "ses_1",
      workspace: "alpha",
      persona: "default",
      pending: null,
      deciding: false,
      decideError: null,
      onDecide: () => {},
    }));
    try {
      const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
      assert.ok(textarea, "composer textarea missing");
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      assert.equal(calls.length, 1, "Enter did not reach /v1/inject");
      assert.deepEqual(JSON.parse(calls[0]), { session_id: "ses_1", session: "ses_1", text: "steer left", workspace: "alpha" });
      assert.ok(cleared, "input was not cleared after successful steer");
      assert.equal(sent, false, "a duplicate normal turn was started");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });

  it("Enter while loading still steers when another chat row holds sending", async () => {
    const calls: string[] = [];
    let cleared = false;
    let sent = false;
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/inject")) {
        calls.push(String(init?.body));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const r = await renderInDom(React.createElement(ChatConsole, {
      instance: inst,
      speakerName: "Nova",
      messages: [],
      input: "steer",
      onInput: (v: string) => { if (v === "") cleared = true; },
      onSendMessage: () => { sent = true; },
      onStop: () => {},
      isLoading: true,
      sendHold: true,
      sessionLabel: "ses_1",
      workspace: "alpha",
      persona: "default",
      pending: null,
      deciding: false,
      decideError: null,
      onDecide: () => {},
    }));
    try {
      const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
      assert.ok(textarea, "composer textarea missing");
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      assert.equal(calls.length, 1, "sendHold swallowed Enter-to-steer");
      assert.deepEqual(JSON.parse(calls[0]), { session_id: "ses_1", session: "ses_1", text: "steer", workspace: "alpha" });
      assert.ok(cleared, "input was not cleared after successful steer");
      assert.equal(sent, false, "sendHold started a duplicate normal turn");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });

  it("Enter while loading with an empty draft stays a no-op", async () => {
    let injects = 0;
    let sent = false;
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      if (String(input).endsWith("/v1/inject")) injects += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const r = await renderInDom(React.createElement(ChatConsole, {
      instance: inst,
      speakerName: "Nova",
      messages: [],
      input: "",
      onInput: () => {},
      onSendMessage: () => { sent = true; },
      onStop: () => {},
      isLoading: true,
      sendHold: false,
      sessionLabel: "ses_1",
      workspace: "alpha",
      persona: "default",
      pending: null,
      deciding: false,
      decideError: null,
      onDecide: () => {},
    }));
    try {
      const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
      assert.ok(textarea, "composer textarea missing");
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      assert.equal(injects, 0, "empty Enter reached /v1/inject");
      assert.equal(sent, false, "empty Enter started a normal turn");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });
});
