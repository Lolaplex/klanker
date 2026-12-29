import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { until } from "./testing/until.ts";

// Cold-start-auth regression pin (challenges/cold-start-auth): the webview
// boots while the managed serve is still warming. Token mediation
// (serve_status / serve_ensure_local) has not resolved a bearer yet, so the
// first relay calls race a cold secretCache. The contract:
//   - no request ever leaves with `Authorization: Bearer ""` (empty token),
//   - the instance list populates once serve turns ready, no reload,
//   - a quick-ask turn streams right after first-ready.

type InvokeCall = { cmd: string; args?: Record<string, unknown> };
type FetchLog = { url: string; authorization: string | null; init?: RequestInit };

const READY_TOKEN = "cold-token";

// Mutable serve lifecycle — the test flips `ready` to simulate the managed
// serve finishing its cold start well after the webview's first requests.
const serve = { ready: false };

function serveStatusPayload() {
  return serve.ready
    ? { state: "running", pid: 4321, owned: true, port: 8787, host: "127.0.0.1", klanker_version: "test", detail: null, token: READY_TOKEN }
    : { state: "starting", pid: 4321, owned: true, port: 8787, host: "127.0.0.1", klanker_version: "test", detail: null, token: null };
}

// Installed at module scope, BEFORE any dynamic import of services/api.ts —
// `caps` is baked at module evaluation, so the desktop runtime must exist
// before the first import of the api module graph.
const invokeCalls: InvokeCall[] = [];
const listeners = new Map<string, (event: { payload?: unknown }) => void>();
Object.defineProperty(window, "__TAURI__", {
  configurable: true,
  value: {
    core: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        invokeCalls.push({ cmd, args });
        if (cmd === "legacy_state") return {};
        if (cmd === "instances_list") return [];
        if (cmd === "serve_ensure_local" || cmd === "serve_status" || cmd === "serve_restart") return serveStatusPayload();
        if (cmd === "secret_status") return false;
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

function headerAuth(init?: RequestInit): string | null {
  const h = init?.headers as Record<string, string> | undefined;
  if (!h) return null;
  return h["Authorization"] ?? h["authorization"] ?? null;
}

const fetches: FetchLog[] = [];
const realFetch = globalThis.fetch;

function sse(events: object[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function installFetchShim() {
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    fetches.push({ url, authorization: headerAuth(init), init });
    const authed = headerAuth(init) === `Bearer ${READY_TOKEN}`;
    if (url.endsWith("/v1/remotes")) {
      if (!serve.ready) {
        return new Response(JSON.stringify({ status: "warming", error: "relay warming" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (!authed) return new Response("unauthorized", { status: 401 });
      return new Response(
        JSON.stringify({
          remotes: [
            { id: "hermes", label: "Hermes", base_url: "https://relay.example.invalid", via: "relay", has_secret: true },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/v1/workspaces")) {
      if (!authed) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify({ workspaces: [{ id: "alpha", label: "Alpha" }] }), { status: 200 });
    }
    if (url.includes("/v1/personas")) {
      if (!authed) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify({ personas: [{ id: "nova", name: "Nova" }] }), { status: 200 });
    }
    if (url.endsWith("/v1/chat/stream")) {
      if (!authed) return new Response("unauthorized", { status: 401 });
      return sse([
        { type: "start", run: "run-cold" },
        { type: "delta", text: "cold start answer" },
        { type: "trailer", session: "ses_cold", returncode: 0 },
      ]);
    }
    if (url.includes("/health")) {
      return new Response(JSON.stringify({ host_id: "host-test" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
}

function assertNoEmptyBearer() {
  for (const call of fetches) {
    assert.ok(
      call.authorization === null || call.authorization.trim() !== "Bearer",
      `empty-bearer request leaked to ${call.url}: ${JSON.stringify(call.authorization)}`
    );
    assert.ok(
      call.authorization === null || !/^Bearer\s+$/.test(call.authorization),
      `whitespace-bearer request leaked to ${call.url}`
    );
  }
}

async function renderInDom(el: React.ReactElement): Promise<{ root: Root; unmount: () => Promise<void> }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    root,
    unmount: async () => {
      await act(async () => root.unmount());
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

describe("cold-start-auth: delayed serve boot regression", () => {
  it("never emits an empty bearer, populates instances on ready, and quick-ask streams", async () => {
    localStorage.clear();
    serve.ready = false;
    fetches.length = 0;
    installFetchShim();
    try {
      const { useInstances } = await import("./hooks/useInstances.ts");
      const { QuickAskApp } = await import("./components/QuickAskApp.tsx");

      const seen: { instances: { id: string }[]; selected: string[] } = { instances: [], selected: [] };
      function Probe() {
        const state = useInstances({
          onSelectInstance: (inst) => {
            if (inst) seen.selected.push(inst.id);
          },
          loadSettings: async () => {},
          setWsNote: () => {},
        });
        seen.instances = state.instances;
        return null;
      }

      // Phase 1: webview boots while the serve is still warming. The first
      // listKlankers races a cold token cache — mediation must omit the
      // header entirely, never send `Bearer ""`.
      const booted = await renderInDom(React.createElement(Probe));
      try {
        await act(async () => new Promise((res) => setTimeout(res, 120)));
        const coldRemotes = fetches.filter((c) => c.url.endsWith("/v1/remotes"));
        assert.ok(coldRemotes.length > 0, "no cold-start /v1/remotes probe captured — the race was not exercised");
        assert.ok(
          coldRemotes.every((c) => c.authorization === null),
          "cold-start probes must carry no Authorization header at all while the token is unresolved"
        );
        assertNoEmptyBearer();
        assert.ok(
          !seen.instances.some((i) => i.id === "hermes"),
          "relay-mounted remotes must stay hidden while the relay is warming"
        );

        // Phase 2: the managed serve finishes its cold start. The native
        // serve-state event is what re-syncs the herd — no reload, no user
        // action. Token mediation resolves through serve_status on the next
        // relay call.
        serve.ready = true;
        await act(async () => {
          listeners.get("klanker:serve-state")?.({ payload: { state: "running", port: 8787, pid: 4321, owned: true } });
          await new Promise((res) => setTimeout(res, 30));
        });
        await until(() => seen.instances.some((i) => i.id === "hermes"), "instances list populates once serve is ready");
        assert.ok(seen.selected.includes("local"), "local instance was never selected");
        const authedRemotes = fetches.filter((c) => c.url.endsWith("/v1/remotes") && c.authorization === `Bearer ${READY_TOKEN}`);
        assert.ok(authedRemotes.length > 0, "no token-mediated /v1/remotes call after readiness");
        assertNoEmptyBearer();
      } finally {
        await booted.unmount();
      }

      // Phase 3: quick-ask opened right after first-ready streams a turn —
      // the bearer comes from the same mediated cache, never re-asked.
      const quick = await renderInDom(React.createElement(QuickAskApp));
      try {
        await act(async () => {
          listeners.get("klanker:quick-ask-open")?.({});
          await new Promise((res) => setTimeout(res, 120));
        });
        await until(() => !!document.querySelector('textarea[aria-label="Quick ask prompt"]'), "quick-ask prompt");
        const textarea = document.querySelector('textarea[aria-label="Quick ask prompt"]') as HTMLTextAreaElement;
        await act(async () => {
          setTextareaValue(textarea, "hello cold start");
          textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          await new Promise((res) => setTimeout(res, 120));
        });
        const stream = fetches.find((c) => c.url.endsWith("/v1/chat/stream"));
        assert.ok(stream, "quick-ask never issued /v1/chat/stream");
        assert.equal(stream?.authorization, `Bearer ${READY_TOKEN}`, "quick-ask turn must carry the mediated token");
        await until(
          () => document.body.textContent?.includes("cold start answer"),
          "streamed quick-ask answer renders"
        );
        assertNoEmptyBearer();
      } finally {
        await quick.unmount();
      }
    } finally {
      (globalThis as { fetch: unknown }).fetch = realFetch;
    }
  });
});
