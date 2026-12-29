import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { clearSWRCache } from "./services/swrCache.ts";
import { ProvidersPanel } from "./components/ProvidersPanel.tsx";
import type { KlankerInstance, ProviderRow } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const flush = async (ms = 40) => act(async () => new Promise((res) => setTimeout(res, ms)));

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

function click(el: Element | null | undefined) {
  assert.ok(el, "click target missing");
  act(() => {
    (el as HTMLElement).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type AgentRow = Record<string, unknown>;

function stubFetch(opts: { agents: AgentRow[]; providers?: ProviderRow[] }) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    const method = (init?.method || "GET").toUpperCase();
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.includes("/v1/providers/agents/")) {
      if (url.endsWith("/install") && method === "POST") return jsonRes({ ok: true, job: { id: "j1", agent: "devin", status: "running" } }, 202);
      if (url.includes("/install") && method === "GET") return jsonRes({ ok: true, job: { id: "j1", agent: "devin", status: "done", verified: true } });
      if (url.endsWith("/auth/start") && method === "POST") {
        return jsonRes({
          ok: true,
          session: {
            session_id: "s1",
            agent: "devin",
            status: "awaiting_code",
            url: "https://app.devin.ai/auth/cli/continue?token=t1",
            needs_code: true,
          },
        });
      }
      if (url.endsWith("/auth/submit") && method === "POST") {
        return jsonRes({ ok: true, session: { session_id: "s1", agent: "devin", status: "done", authenticated: true, needs_code: true } });
      }
      if (url.endsWith("/auth/cancel") && method === "POST") return jsonRes({ ok: true });
      if (url.includes("/auth/status")) return jsonRes({ ok: true, session: { session_id: "s1", agent: "devin", status: "awaiting_code", needs_code: true } });
    }
    if (url.endsWith("/v1/providers/agents")) return jsonRes({ agents: opts.agents });
    if (url.endsWith("/v1/providers/secret") && method === "POST") return jsonRes({ ok: true });
    if (url.endsWith("/v1/providers")) return jsonRes({ providers: opts.providers || [], hidden: [] });
    if (url.includes("/probe")) return jsonRes({ status: "ok", models: [], modes: [] });
    return jsonRes({ ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

beforeEach(() => {
  clearSWRCache();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("W28 ACP install + auth UX", () => {
  it("NOT INSTALLED curated agent renders Install, clicking POSTs /install, polls, refreshes on done", async () => {
    const stub = stubFetch({
      agents: [
        { id: "devin", label: "Devin CLI", command: "devin acp", installed: false, can_install: true, auth_kind: "manual_code", api_key_env: "WINDSURF_API_KEY", authenticated: false },
      ],
    });
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="devin"]');
      assert.ok(article, "devin row missing");
      assert.ok(article.textContent?.includes("NOT INSTALLED"));
      const installBtn = [...article.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Install");
      assert.ok(installBtn, "Install button missing");
      click(installBtn);
      await flush(80);
      const posts = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/devin/install"));
      assert.equal(posts.length, 1, "POST /install must fire exactly once");
      // poll loop picks the job up and lands on done -> list refresh
      await flush(2200);
      const gets = stub.calls.filter((c) => c.method === "GET" && c.url.includes("/v1/providers/agents/devin/install"));
      assert.ok(gets.length >= 1, "GET /install poll missing");
      const providerRefetch = stub.calls.filter((c) => c.method === "GET" && c.url.endsWith("/v1/providers"));
      assert.ok(providerRefetch.length >= 2, "provider list must refetch after install done");
      view.unmount();
    } finally {
      stub.restore();
    }
  });

  it("pre-configured but uninstalled agent (VPS state) still renders Install and POSTs /install", async () => {
    const stub = stubFetch({
      agents: [
        { id: "devin", label: "Devin CLI", command: "devin acp", installed: false, can_install: true, auth_kind: "manual_code", api_key_env: "WINDSURF_API_KEY", authenticated: null },
      ],
      providers: [
        { name: "acp.devin", kind: "acp-agent", label: "Devin CLI", command: "devin acp", source: "env" } as unknown as ProviderRow,
      ],
    });
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="devin"]');
      assert.ok(article, "devin row missing");
      assert.ok(article.textContent?.includes("NOT INSTALLED"), "must still read NOT INSTALLED");
      assert.ok(article.textContent?.includes("ENABLED"), "pre-configured manifest must read ENABLED");
      const installBtn = [...article.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Install");
      assert.ok(installBtn, "Install must render even when the agent is already configured");
      click(installBtn);
      await flush(80);
      const posts = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/devin/install"));
      assert.equal(posts.length, 1, "POST /install must fire from the configured row");
      view.unmount();
    } finally {
      stub.restore();
    }
  });

  it("installBlockedReason disables Install and shows the reason", async () => {
    const stub = stubFetch({
      agents: [
        { id: "claude", label: "Claude Code", command: "claude-agent-acp", installed: false, can_install: false, install_blocked_reason: "Node.js / npm is required on this host to install claude-agent-acp", auth_kind: "api_key", api_key_env: "ANTHROPIC_API_KEY" },
      ],
    });
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="claude"]');
      assert.ok(article, "claude row missing");
      assert.ok(article.textContent?.includes("Node.js / npm is required"), "blocked reason must render");
      const installBtn = [...article.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Install");
      assert.ok(!installBtn, "Install must not render when install is blocked");
      const posts = stub.calls.filter((c) => c.method === "POST" && c.url.includes("/install"));
      assert.equal(posts.length, 0);
      view.unmount();
    } finally {
      stub.restore();
    }
  });

  it("Sign in on installed Devin opens panel without auto-start; explicit browser sign-in starts auth, renders login link + code input, submit completes and closes", async () => {
    const stub = stubFetch({
      agents: [
        { id: "devin", label: "Devin CLI", command: "devin acp", installed: true, path: "/usr/local/bin/devin", can_install: true, auth_kind: "manual_code", api_key_env: "WINDSURF_API_KEY", authenticated: false },
      ],
    });
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="devin"]');
      assert.ok(article, "devin row missing");
      assert.ok(article.textContent?.includes("SIGN IN NEEDED"), "SIGN IN NEEDED pill missing");
      const signIn = [...article.querySelectorAll("button")].find((b) => b.textContent === "Sign in" || b.textContent?.endsWith("Sign in"));
      assert.ok(signIn, "Sign in button missing");
      click(signIn);
      await flush(80);
      const panel = document.querySelector('[data-testid="inline-agent-auth-devin"]');
      assert.ok(panel, "inline auth panel missing");
      // PAT path exists → browser auth must NOT auto-launch
      const autoStarts = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/devin/auth/start"));
      assert.equal(autoStarts.length, 0, "browser flow must not auto-start when an API-key path exists");
      const browserBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.includes("Sign in with browser"));
      assert.ok(browserBtn, "explicit browser sign-in button missing");
      click(browserBtn);
      await flush(80);
      const starts = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/devin/auth/start"));
      assert.equal(starts.length, 1, "POST /auth/start must fire");
      const link = panel.querySelector('a[href*="app.devin.ai/auth/cli/continue"]');
      assert.ok(link, "Open login page link missing");
      assert.equal((link as HTMLAnchorElement).target, "_blank");
      const input = panel.querySelector('input[aria-label="Devin CLI sign-in code"]') as HTMLInputElement | null;
      assert.ok(input, "code paste input missing");
      setInputValue(input, "manual-token-xyz");
      const submitBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Submit");
      click(submitBtn);
      await flush(80);
      const submits = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/devin/auth/submit"));
      assert.equal(submits.length, 1, "POST /auth/submit must fire");
      assert.ok(submits[0].body?.includes("manual-token-xyz"), "submitted code must reach the relay");
      assert.ok(submits[0].body?.includes('"session_id":"s1"'));
      // done -> panel closes
      assert.ok(!document.querySelector('[data-testid="inline-agent-auth-devin"]'), "panel must close on done");
      view.unmount();
    } finally {
      stub.restore();
    }
  });

  it("api_key authKind renders the key input directly and saves to /v1/providers/secret", async () => {
    const stub = stubFetch({
      agents: [
        { id: "claude", label: "Claude Code", command: "claude-agent-acp", installed: true, path: "/usr/local/bin/claude-agent-acp", auth_kind: "api_key", api_key_env: "ANTHROPIC_API_KEY", authenticated: false },
      ],
    });
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="claude"]');
      const signIn = [...(article?.querySelectorAll("button") || [])].find((b) => b.textContent?.includes("Sign in"));
      assert.ok(signIn, "Sign in button missing");
      click(signIn);
      await flush(80);
      const panel = document.querySelector('[data-testid="inline-agent-auth-claude"]');
      assert.ok(panel, "inline auth panel missing");
      // api_key kind -> no auth/start roundtrip, key input directly
      const starts = stub.calls.filter((c) => c.url.endsWith("/auth/start"));
      assert.equal(starts.length, 0, "api_key agents must not start a browser flow");
      const keyInput = panel.querySelector('input[aria-label="Claude Code API key"]') as HTMLInputElement | null;
      assert.ok(keyInput, "API key input missing");
      assert.ok(keyInput.placeholder.includes("ANTHROPIC_API_KEY"));
      setInputValue(keyInput, "sk-ant-test");
      const saveBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save");
      click(saveBtn);
      await flush(80);
      const secrets = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/secret"));
      assert.equal(secrets.length, 1, "secret save must fire");
      assert.ok(secrets[0].body?.includes("ANTHROPIC_API_KEY"));
      assert.ok(secrets[0].body?.includes("sk-ant-test"));
      assert.ok(!document.querySelector('[data-testid="inline-agent-auth-claude"]'), "panel must close after key save");
      view.unmount();
    } finally {
      stub.restore();
    }
  });

  it("SIGNED IN pill renders when authenticated and button reads Re-auth", async () => {
    const stub = stubFetch({
      agents: [
        { id: "devin", label: "Devin CLI", command: "devin acp", installed: true, path: "/usr/local/bin/devin", auth_kind: "manual_code", api_key_env: "WINDSURF_API_KEY", authenticated: true },
      ],
    });
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="devin"]');
      assert.ok(article?.textContent?.includes("SIGNED IN"), "SIGNED IN pill missing");
      assert.ok(!article?.textContent?.includes("SIGN IN NEEDED"));
      const reauth = [...(article?.querySelectorAll("button") || [])].find((b) => b.textContent?.includes("Re-auth"));
      assert.ok(reauth, "Re-auth button missing");
      view.unmount();
    } finally {
      stub.restore();
    }
  });

  it("Claude Code manual-code browser sign-in renders login link + code input, submit completes and closes", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      const method = (init?.method || "GET").toUpperCase();
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/v1/providers/agents/claude/auth/start") && method === "POST") {
        return jsonRes({
          ok: true,
          session: {
            session_id: "s-claude",
            agent: "claude",
            status: "awaiting_code",
            url: "https://claude.ai/oauth/authorize?z-example",
            needs_code: true,
          },
        });
      }
      if (url.endsWith("/v1/providers/agents/claude/auth/submit") && method === "POST") {
        return jsonRes({ ok: true, session: { session_id: "s-claude", agent: "claude", status: "done", authenticated: true, needs_code: true } });
      }
      if (url.includes("/auth/status")) return jsonRes({ ok: true, session: { session_id: "s-claude", agent: "claude", status: "awaiting_code", needs_code: true } });
      if (url.endsWith("/v1/providers/agents")) {
        return jsonRes({ agents: [
          { id: "claude", label: "Claude Code", command: "claude-agent-acp", installed: true, path: "/usr/local/bin/claude-agent-acp", auth_kind: "manual_code", api_key_env: "ANTHROPIC_API_KEY", authenticated: false },
        ] });
      }
      if (url.endsWith("/v1/providers")) return jsonRes({ providers: [], hidden: [] });
      if (url.includes("/probe")) return jsonRes({ status: "ok", models: [], modes: [] });
      return jsonRes({ ok: true });
    };
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="claude"]');
      assert.ok(article, "claude row missing");
      const signIn = [...article.querySelectorAll("button")].find((b) => b.textContent?.includes("Sign in"));
      assert.ok(signIn, "Sign in button missing");
      click(signIn);
      await flush(80);
      const panel = document.querySelector('[data-testid="inline-agent-auth-claude"]');
      assert.ok(panel, "inline auth panel missing");
      const browserBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.includes("Sign in with browser"));
      assert.ok(browserBtn, "browser sign-in button missing");
      click(browserBtn);
      await flush(80);
      const starts = calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/claude/auth/start"));
      assert.equal(starts.length, 1, "POST /auth/start must fire");
      const link = panel.querySelector('a[href*="claude.ai/oauth/authorize"]');
      assert.ok(link, "login link missing");
      const input = panel.querySelector('input[aria-label="Claude Code sign-in code"]') as HTMLInputElement | null;
      assert.ok(input, "code input missing");
      setInputValue(input, "code-abc#state-1");
      const submitBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Submit");
      click(submitBtn);
      await flush(80);
      const submits = calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/providers/agents/claude/auth/submit"));
      assert.equal(submits.length, 1, "POST /auth/submit must fire");
      assert.ok(submits[0].body?.includes("code-abc#state-1"), "submitted code must reach the relay");
      assert.ok(!document.querySelector('[data-testid="inline-agent-auth-claude"]'), "panel must close on done");
      view.unmount();
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });

  it("failed/expired code hides the dead input and stale link and re-offers browser sign-in for retry", async () => {
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/v1/providers/agents/claude/auth/start") && method === "POST") {
        return jsonRes({
          ok: true,
          session: {
            session_id: "s-claude",
            agent: "claude",
            status: "awaiting_code",
            url: "https://claude.ai/oauth/authorize?z-example",
            needs_code: true,
          },
        });
      }
      if (url.endsWith("/v1/providers/agents/claude/auth/submit") && method === "POST") {
        return jsonRes({
          ok: true,
          session: {
            session_id: "s-claude",
            agent: "claude",
            status: "error",
            error: "That code wasn't accepted.",
            needs_code: true,
            url: "https://claude.ai/oauth/authorize?z-example",
          },
        });
      }
      if (url.includes("/auth/status")) return jsonRes({ ok: true, session: { session_id: "s-claude", agent: "claude", status: "awaiting_code", needs_code: true } });
      if (url.endsWith("/v1/providers/agents")) {
        return jsonRes({ agents: [
          { id: "claude", label: "Claude Code", command: "claude-agent-acp", installed: true, path: "/usr/local/bin/claude-agent-acp", auth_kind: "manual_code", api_key_env: "ANTHROPIC_API_KEY", authenticated: false },
        ] });
      }
      if (url.endsWith("/v1/providers")) return jsonRes({ providers: [], hidden: [] });
      if (url.includes("/probe")) return jsonRes({ status: "ok", models: [], modes: [] });
      return jsonRes({ ok: true });
    };
    try {
      const view = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
      await flush(80);
      const article = document.querySelector('[data-coding-agent="claude"]');
      assert.ok(article, "claude row missing");
      const signIn = [...article.querySelectorAll("button")].find((b) => b.textContent?.includes("Sign in"));
      assert.ok(signIn, "Sign in button missing");
      click(signIn);
      await flush(80);
      const panel = document.querySelector('[data-testid="inline-agent-auth-claude"]');
      assert.ok(panel, "inline auth panel missing");
      const browserBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.includes("Sign in with browser"));
      assert.ok(browserBtn, "browser sign-in button missing");
      click(browserBtn);
      await flush(80);
      const input = panel.querySelector('input[aria-label="Claude Code sign-in code"]') as HTMLInputElement | null;
      assert.ok(input, "code input missing");
      setInputValue(input, "code-abc#state-1");
      const submitBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Submit");
      click(submitBtn);
      await flush(80);
      assert.ok(panel.textContent?.includes("That code wasn't accepted."), "error text must render");
      assert.ok(!panel.querySelector('input[aria-label="Claude Code sign-in code"]'), "dead code input must be hidden");
      assert.ok(!panel.querySelector('a[href*="claude.ai/oauth/authorize"]'), "stale login link must be hidden");
      const retryBtn = [...panel.querySelectorAll("button")].find((b) => b.textContent?.includes("Sign in with browser"));
      assert.ok(retryBtn, "Sign in with browser must re-appear for retry");
      view.unmount();
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });
});

