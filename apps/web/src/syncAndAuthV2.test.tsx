import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AuthGate } from "./components/AuthGate.tsx";
import { PasskeysCard } from "./components/PasskeysCard.tsx";
import { eventsToMessages, mergeMessages } from "./chatSync.ts";
import { useChatSync } from "./hooks/useChatSync.ts";
import { useRelayEvents } from "./hooks/useRelayEvents.ts";
import { arrayBufferToBase64url } from "./services/passkeyApi.ts";
import type { ChatBucket, TurnBusy } from "./chatBuckets.ts";
import type { ChatMessage, KlankerInstance, ProcessStatus, SessionEvent } from "./types/klanker.ts";

type FetchHandler = (url: string, init?: RequestInit) => { status?: number; body?: unknown } | Response;

function mockFetch(handler: FetchHandler) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fn: fn as typeof fetch, calls };
}

function installWebAuthn(behavior: { get?: () => Promise<unknown>; create?: () => Promise<unknown> } = {}) {
  Object.defineProperty(window, "PublicKeyCredential", { value: function () {}, configurable: true, writable: true });
  Object.defineProperty(globalThis.navigator, "credentials", {
    value: {
      get: behavior.get || (async () => null),
      create: behavior.create || (async () => null),
    },
    configurable: true,
    writable: true,
  });
}

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

const statusPayload = (over: Record<string, unknown> = {}) => ({
  ok: true,
  authenticated: false,
  enabled: true,
  user: "",
  auth_mode: "compat",
  did_auth_enabled: true,
  passkey_count: 0,
  ...over,
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  document.body.innerHTML = "";
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("sync v2 — relay SSE cursor resume", () => {
  it("tracks the SSE id and passes it as after=<cursor> on reconnect", async () => {
    const calls: string[] = [];
    const events: string[] = [];
    const encoder = new TextEncoder();
    const sseResponse = (body: string) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(body));
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      const firstFrame = 'id: 41\nevent: session.changed\ndata: {"kind":"session.changed","workspace":"w1","ts":1,"payload":{}}\n\n';
      if (calls.length === 1) return sseResponse(firstFrame);
      // Tolerant/old relays can replay the cursor row itself; the hook must
      // drop that exact duplicate but still accept the next unseen event.
      return sseResponse(firstFrame + 'id: 42\nevent: session.changed\ndata: {"kind":"session.changed","workspace":"w1","ts":2,"payload":{}}\n\n');
    }) as typeof fetch;

    const timeouts: { cb: () => void; ms?: number }[] = [];
    const originalWindowSetTimeout = window.setTimeout;
    Object.defineProperty(window, "setTimeout", {
      configurable: true,
      value: (cb: TimerHandler, ms?: number) => {
        if (typeof cb === "function") timeouts.push({ cb: cb as () => void, ms });
        return timeouts.length;
      },
    });

    const inst = {
      id: "local",
      kind: "local",
      name: "klanker",
      slug: "local",
      role: "",
      provider: "",
      model: "",
      workspace: "",
      lock_workspace: false,
      port: 0,
      system_prompt: "",
      endpoint: { base_url: "" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as KlankerInstance;
    const status: ProcessStatus = { is_running: true, port: 8787, state: "running" };
    const Probe = () => {
      useRelayEvents({
        activeInstance: inst,
        status,
        onEvent: (ev) => events.push(`${ev.id}:${ev.kind}`),
      });
      return null;
    };

    const rendered = await renderInDom(React.createElement(Probe));
    try {
      await flush(40);
      assert.equal(calls.length, 1);
      assert.equal(calls[0], "/v1/events");
      assert.deepEqual(events, ["41:session.changed"]);
      assert.ok(timeouts.length >= 1, "reconnect timer missing");

      await act(async () => {
        timeouts[0].cb();
        await Promise.resolve();
      });
      await flush(40);
      assert.equal(calls.length, 2);
      assert.equal(calls[1], "/v1/events?after=41");
      assert.deepEqual(events, ["41:session.changed", "42:session.changed"]);
    } finally {
      rendered.unmount();
      Object.defineProperty(window, "setTimeout", { configurable: true, value: originalWindowSetTimeout });
    }
  });
});

describe("sync v2 — foreign run live attach", () => {
  it("run.started fan-out probes the active run and keeps streaming deltas through reconciliation", async () => {
    const encoder = new TextEncoder();
    let eventsController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const relayEventsStream = new ReadableStream<Uint8Array>({
      start(controller) {
        eventsController = controller;
      },
    });
    const attachBody = 'data: {"type":"delta","text":"hello"}\n\n';
    let runStarted = false;
    let attachController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const mock = mockFetch((url) => {
      if (url === "/v1/events") {
        return new Response(relayEventsStream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.includes("/v1/runs/active")) {
        return runStarted
          ? { body: { ok: true, active: true, run: { run_id: "run-1", active: true } } }
          : { body: { ok: true, active: false, run: null } };
      }
      if (url.includes("/v1/runs/stream")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              attachController = controller;
              controller.enqueue(encoder.encode(attachBody));
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (url.includes("/sessions/s1")) return { body: { ok: true, events: [] } };
      return { body: { ok: true, lines: [] } };
    });
    globalThis.fetch = mock.fn;

    const inst = {
      id: "local",
      kind: "local",
      name: "klanker",
      slug: "local",
      role: "",
      provider: "",
      model: "",
      workspace: "",
      lock_workspace: false,
      port: 0,
      system_prompt: "",
      endpoint: { base_url: "" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as KlankerInstance;
    const status: ProcessStatus = { is_running: true, port: 8787, state: "running" };
    let chatState: Record<string, ChatBucket> = {
      "alpha default": { openId: "c1", items: [{ id: "c1", session: "s1", messages: [] }] },
    };
    const setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>> = (next) => {
      chatState = typeof next === "function" ? next(chatState) : next;
    };
    const turnBusyRef = { current: {} as Record<string, TurnBusy> };
    const evCache = { current: new Map() };
    const Probe = () => {
      useRelayEvents({ activeInstance: inst, status, onEvent: () => {} });
      useChatSync({
        activeInstance: inst,
        openChat: { id: "c1", session: "s1", messages: [] },
        selKey: "alpha default",
        selWs: "alpha",
        selPersona: "default",
        setChats,
        turnBusyRef,
        evCache: evCache as never,
        setSessionTitles: () => {},
        setStreamStatus: () => {},
      });
      return null;
    };

    const rendered = await renderInDom(React.createElement(Probe));
    try {
      await flush(70);
      const activeBefore = mock.calls.filter((c) => c.url.includes("/v1/runs/active")).length;
      assert.ok(activeBefore >= 1, "initial active-run probe missing");
      assert.equal(mock.calls.some((c) => c.url.includes("/v1/runs/stream")), false);

      const frame = 'id: 9\nevent: run.started\ndata: {"kind":"run.started","workspace":"alpha","ts":1,"payload":{"run_id":"run-1","ws_id":"alpha","session_id":"s1","persona":"default"}}\n\n';
      await act(async () => {
        runStarted = true;
        eventsController?.enqueue(encoder.encode(frame));
        eventsController?.close();
        await Promise.resolve();
      });
      await flush(90);

      assert.ok(
        mock.calls.filter((c) => c.url.includes("/v1/runs/active")).length > activeBefore,
        "run.started did not trigger a fresh active-run probe"
      );
      assert.ok(mock.calls.some((c) => c.url.includes("/v1/runs/stream")), "run.started never attached the live run stream");
      const remote = chatState["alpha default"].items[0].messages.find((m) => m.id === "remote_c1");
      assert.equal(remote?.content, "hello");
      assert.equal((remote as (ChatMessage & { streaming?: boolean }) | undefined)?.streaming, true);
    } finally {
      try {
        (attachController as ReadableStreamDefaultController<Uint8Array> | null)?.close();
      } catch {}
      rendered.unmount();
    }
  });
});

describe("sync v2 — deterministic chat reconciliation", () => {
  const msgEvent = (eventId: string, content: string, ts: string): SessionEvent => ({
    type: "message",
    ts,
    event_id: eventId,
    metadata: { role: "user", content },
  });

  it("eventsToMessages dedupes overlapping trace/store rows by event_id", () => {
    const rows = eventsToMessages([
      msgEvent("evt_same", "hello", "2026-01-01T00:00:00Z"),
      msgEvent("evt_same", "hello", "2026-01-01T00:00:00Z"),
      msgEvent("evt_other", "other", "2026-01-01T00:00:01Z"),
    ]);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((m) => m.eventId), ["evt_same", "evt_other"]);
  });

  it("mergeMessages does not let stale non-pending local rows win over server history", () => {
    const server: ChatMessage[] = [
      { id: "s1", role: "user", content: "accepted", timestamp: "2026-01-01T00:00:00Z", eventId: "s1" },
      { id: "s2", role: "klanker", content: "server answer", timestamp: "2026-01-01T00:00:01Z", eventId: "s2" },
    ];
    const stale: ChatMessage = {
      id: "local-stale",
      role: "user",
      content: "never accepted on this device",
      timestamp: "2026-01-01T00:00:02Z",
    };
    const merged = mergeMessages([stale], server);
    assert.equal(merged.some((m) => m.content === stale.content), false);
    assert.deepEqual(mergeMessages([stale], []), []);
  });

  it("mergeMessages preserves only explicitly pending or streaming local rows", () => {
    const server: ChatMessage[] = [
      { id: "s1", role: "user", content: "accepted", timestamp: "2026-01-01T00:00:00Z", eventId: "s1" },
    ];
    const pending = {
      id: "local-pending",
      role: "user",
      content: "still unsent",
      timestamp: "2026-01-01T00:00:02Z",
      pending: true,
    } as ChatMessage & { pending: boolean };
    const streaming = {
      id: "local-streaming",
      role: "klanker",
      content: "partial",
      timestamp: "2026-01-01T00:00:03Z",
      streaming: true,
    } as ChatMessage & { streaming: boolean };
    const merged = mergeMessages([pending, streaming], server);
    assert.equal(merged.some((m) => m.id === "local-pending"), true);
    assert.equal(merged.some((m) => m.id === "local-streaming"), true);

    const completed: ChatMessage[] = [
      ...server,
      { id: "s2", role: "klanker", content: "complete answer", timestamp: "2026-01-01T00:00:04Z", eventId: "s2" },
    ];
    const converged = mergeMessages([pending, streaming], completed);
    assert.equal(converged.some((m) => m.id === "local-streaming"), false, "completed server reply must replace the streaming partial");
    assert.equal(converged.some((m) => m.id === "local-pending"), true);
  });
});

describe("sync v2 — honest passkey diagnostics and origin guidance", () => {
  it("surfaces NotAllowedError with origin vs rp.id instead of misreporting cancellation", async () => {
    installWebAuthn({
      create: async () => {
        throw new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
      },
    });
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload() };
      if (url === "/v1/auth/passkeys") return { body: { ok: true, passkeys: [] } };
      if (url === "/v1/auth/passkey/register/options") {
        return {
          body: {
            challenge: arrayBufferToBase64url(new Uint8Array([1]).buffer),
            rp: { id: "127.0.0.1", name: "agents-relay" },
            user: { id: arrayBufferToBase64url(new Uint8Array([2]).buffer), name: "web", displayName: "web" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          },
        };
      }
      return { body: { ok: true } };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard));
    try {
      await flush(60);
      const button = document.querySelector('[data-testid="passkey-register"]') as HTMLButtonElement;
      assert.ok(button, "register button missing");
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      const err = document.querySelector('[data-testid="passkeys-error"]');
      assert.ok(err, "diagnostic error row missing");
      assert.match(err.textContent || "", /NotAllowedError/);
      assert.match(err.textContent || "", /timed out or was not allowed/);
      assert.match(err.textContent || "", /origin http:\/\/localhost/);
      assert.match(err.textContent || "", /rp\.id 127\.0\.0\.1/);
      assert.equal(document.querySelector('[data-testid="passkeys-note"]'), null, "real failure must not become a cancellation note");
    } finally {
      r.unmount();
    }
  });

  it("renders backend webauthn_available=false loudly", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") {
        return { body: statusPayload({ webauthn_available: false, webauthn_error: "cryptography module missing" }) };
      }
      if (url === "/v1/auth/passkeys") return { body: { ok: true, passkeys: [] } };
      return { body: { ok: true } };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard));
    try {
      await flush(60);
      const warning = document.querySelector('[data-testid="passkeys-backend-unavailable"]');
      assert.ok(warning, "backend unavailability banner missing");
      assert.match(warning.textContent || "", /cryptography module missing/);
      assert.equal((document.querySelector('[data-testid="passkey-register"]') as HTMLButtonElement).disabled, true);
    } finally {
      r.unmount();
    }
  });

  it("shows localhost guidance for 127.0.0.1 origins", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload() };
      if (url === "/v1/auth/passkeys") return { body: { ok: true, passkeys: [] } };
      return { body: { ok: true } };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard, { origin: "http://127.0.0.1:8787" }));
    try {
      await flush(50);
      const link = document.querySelector('[data-testid="passkey-localhost-link"]') as HTMLAnchorElement;
      assert.ok(link, "localhost guidance link missing");
      assert.equal(link.getAttribute("href"), "http://localhost:8787");
    } finally {
      r.unmount();
    }
  });

  it("shows a system-browser enrollment action for Tauri custom origins", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url.endsWith("/v1/auth/status")) return { body: statusPayload() };
      if (url.endsWith("/v1/auth/passkeys")) return { body: { ok: true, passkeys: [] } };
      return { body: { ok: true } };
    });
    globalThis.fetch = mock.fn;
    const instance = { url: "http://relay.example:8787", token: "tok" };
    const r = await renderInDom(React.createElement(PasskeysCard, { instance, origin: "tauri://localhost" }));
    try {
      await flush(50);
      const button = document.querySelector('[data-testid="passkey-open-relay"]') as HTMLButtonElement;
      assert.ok(button, "Tauri system-browser button missing");
      assert.equal(button.dataset.url, "http://relay.example:8787/");
      assert.match(document.body.textContent || "", /system browser/);
    } finally {
      r.unmount();
    }
  });
});

describe("sync v2 — owner login mask", () => {
  it("renders passkey and pair-code login in strict mode and redeems a manual web pair code", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ auth_mode: "strict", passkey_count: 1 }) };
      if (url === "/v1/pair/redeem") return { body: { ok: true, mode: "web", host_id: "host" } };
      return { body: { ok: true } };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      assert.ok(document.querySelector('[data-testid="passkey-login-button"]'), "passkey CTA missing in strict mode");
      assert.equal(document.querySelector('input[type="password"]'), null, "operator token must stay hidden in strict mode");
      const toggle = document.querySelector('[data-testid="pair-code-toggle"]') as HTMLButtonElement;
      assert.ok(toggle, "pair-code CTA missing in strict mode");
      await act(async () => {
        toggle.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      const input = document.querySelector('[data-testid="pair-code-input"]') as HTMLInputElement;
      assert.ok(input, "pair-code input missing");
      await act(async () => {
        setInputValue(input, "ABCD-2345");
      });
      const submit = document.querySelector('[data-testid="pair-code-submit"]') as HTMLButtonElement;
      await act(async () => {
        submit.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      const redeemCall = mock.calls.find((c) => c.url === "/v1/pair/redeem");
      assert.ok(redeemCall, "pair redeem endpoint never called");
      assert.deepEqual(JSON.parse(String(redeemCall.init?.body || "{}")), { token: "ABCD-2345" });
      assert.equal(redeemCall.init?.credentials, "include", "web pair redemption must accept the cross-origin session cookie");
    } finally {
      r.unmount();
    }
  });

  it("keeps pair code primary recovery and collapses the operator token fallback in compat mode", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ auth_mode: "compat", passkey_count: 0 }) };
      return { body: { ok: true } };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      assert.equal(document.querySelector('[data-testid="passkey-login-button"]'), null);
      assert.ok(document.querySelector('[data-testid="pair-code-toggle"]'), "pair-code recovery CTA missing in compat mode");
      const operator = document.querySelector('[data-testid="operator-token-login"]');
      assert.ok(operator, "collapsed operator-token fallback missing in compat mode");
      assert.ok(document.querySelector('[data-testid="operator-token-form"] input[type="password"]'), "operator token input missing");
    } finally {
      r.unmount();
    }
  });
});
