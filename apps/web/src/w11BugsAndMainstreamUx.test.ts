import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { mergeMessages } from "./chatSync.ts";
import { TurnStatusInline } from "./components/ChatConsole.tsx";
import { Header } from "./components/Header.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { ProvidersPanel } from "./components/ProvidersPanel.tsx";
import { modelDisplayName, providerDisplayName } from "./providerDisplay.ts";
import { api } from "./services/api.ts";
import { readHiddenProviders, writeHiddenProviders } from "./services/providerCatalog.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import type { ChatMessage, KlankerInstance, ModelPick, ProviderRow } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const msg = (role: ChatMessage["role"], content: string, timestamp: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: crypto.randomUUID(),
  role,
  content,
  timestamp,
  ...extra,
});

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return jsonRes(out ?? { ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

function stubProviderFetch(rows: ProviderRow[], hidden: string[] = []) {
  return stubFetch((url) => {
    if (url.includes("/v1/providers/agents")) return { agents: [] };
    if (url.includes("/v1/providers/hidden")) return { ok: true };
    if (url.includes("/v1/providers")) return { providers: rows, hidden };
    return { ok: true };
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
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 35) => act(async () => new Promise((res) => setTimeout(res, ms)));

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

beforeEach(() => {
  clearSWRCache();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("W11 Bug 1 chat merge and detached turns", () => {
  it("does not resurrect an unmarked local message whose timestamp is newer than the last server event", () => {
    const server = [
      msg("user", "Hi", "2026-01-01T00:00:00.000Z"),
      msg("klanker", "Hello", "2026-01-01T00:00:01.000Z"),
    ];
    const local = [
      ...server,
      msg("user", "Hi", "2026-01-01T00:00:02.000Z"),
    ];
    const merged = mergeMessages(local, server);
    assert.equal(merged.filter((m) => m.role === "user" && m.content === "Hi").length, 1);
  });

  it("writes a loud detached-stream error locally but never lets it outrank server history", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    assert.ok(app.includes('outcome === "detached"'));
    assert.ok(app.includes("await api.sessionEvents(inst0, selWs, selPersona, session)"));
    assert.ok(app.includes("Turn failed: stream disconnected before a reply arrived. Check the relay or retry."));
    assert.ok(app.indexOf('outcome === "detached"') < app.indexOf("Turn failed: stream disconnected before a reply arrived. Check the relay or retry."));

    const serverWithoutReply = [msg("user", "hi", "2026-01-01T00:00:00.000Z")];
    const errorBubble = msg("klanker", "Turn failed: stream disconnected before a reply arrived. Check the relay or retry.", "2026-01-01T00:00:01.000Z", { error: true });
    assert.equal(mergeMessages([errorBubble], serverWithoutReply).some((m) => m.error), false);

    const serverWithReply = [
      ...serverWithoutReply,
      msg("klanker", "late answer", "2026-01-01T00:00:02.000Z"),
    ];
    const merged = mergeMessages([errorBubble], serverWithReply);
    assert.equal(merged.some((m) => m.error), false);
    assert.equal(merged.at(-1)?.content, "late answer");
  });
});

describe("W11 Bug 2 turn status", () => {
  it("defaults to Thinking and never renders Connecting or the scanning bar", () => {
    const html = renderToStaticMarkup(React.createElement(TurnStatusInline));
    assert.ok(html.includes("Thinking…"));
    assert.ok(!html.includes("Connecting…"));
    assert.ok(!html.includes("turn-status-scan"));
    const statusHtml = renderToStaticMarkup(React.createElement(TurnStatusInline, { status: "running tool…" }));
    assert.ok(statusHtml.includes("running tool…"));
  });
});

describe("W11 provider display names", () => {
  it("maps well-known slugs and strips local/default/acp noise", () => {
    assert.equal(providerDisplayName("openrouter.local"), "OpenRouter");
    assert.equal(providerDisplayName("openai.default"), "OpenAI");
    assert.equal(providerDisplayName("anthropic"), "Anthropic");
    assert.equal(providerDisplayName("lmstudio.local"), "LM Studio");
    assert.equal(providerDisplayName("ollama.local"), "Ollama");
    assert.equal(providerDisplayName("acp.devin"), "Devin");
    assert.equal(providerDisplayName("acp.claude"), "Claude Code");
    assert.equal(providerDisplayName("custom.gateway.local"), "custom.gateway");
    assert.equal(providerDisplayName({ name: "custom", label: "My Provider", kind: "openai_compat" }), "My Provider");
  });

  it("splits vendor prefixes for display while preserving vendor metadata", () => {
    assert.deepEqual(modelDisplayName("anthropic/claude-sonnet-5.5", "openrouter.local"), { primary: "claude-sonnet-5.5", vendor: "anthropic" });
    assert.deepEqual(modelDisplayName("z-ai/glm-5.3-flash", "openrouter.local"), { primary: "glm-5.3-flash", vendor: "z-ai" });
    assert.deepEqual(modelDisplayName("swe-2-1-medium"), { primary: "swe-2-1-medium" });
    assert.equal(modelDisplayName("", "openai.default").primary, "OpenAI");
  });
});

describe("W11 ProvidersPanel bug fixes", () => {
  const editableRow: ProviderRow = {
    name: "openrouter.local",
    kind: "openai_compat",
    source: "file",
    url: "https://openrouter.ai/api/v1",
    key_env: "OPENROUTER_API_KEY",
    key_configured: true,
    auto_discover: true,
    models_ts: 1760000000,
    models_error: "upstream temporarily unavailable",
    model: "anthropic/claude-sonnet-5.5",
    models: ["anthropic/claude-sonnet-5.5", "deepseek/deepseek-v4.1-flash-1017"],
  };

  it("expands Configure inline inside the row, collapses, and saves without losing models", async () => {
    const fx = stubProviderFetch([editableRow]);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      const article = document.querySelector('article[data-provider="openrouter.local"]');
      assert.ok(article, "provider card missing");
      assert.ok(article.textContent?.includes("OpenRouter"), "clean display title missing");
      assert.ok(article.textContent?.includes("openrouter.local"), "raw slug metadata missing");
      const configureButton = [...article.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Configure");
      click(configureButton);
      await flush(5);
      // w27: NO subpage — the editor expands inline and the list never unmounts.
      assert.equal(document.querySelector('[data-testid="configure-provider-page"]'), null, "jarring configure subpage is back");
      assert.ok(document.querySelector('article[data-provider="openrouter.local"]'), "provider list must stay visible while configuring inline");
      const inline = document.querySelector('[data-testid="inline-configure-custom-openrouter.local"]');
      assert.ok(inline, "inline custom configure missing inside the row");
      assert.equal(inline.closest('article[data-provider="openrouter.local"]') !== null, true, "inline editor must render inside the provider row");
      assert.ok((inline.querySelector('input[aria-label="Auto-discover models"]') as HTMLInputElement).checked, "auto-discover checkbox missing or not prefilled");
      assert.equal(inline.querySelector('textarea[aria-label="Configure manual models"]'), null, "manual models must stay hidden while discovery is on");
      click(inline.querySelector('input[aria-label="Auto-discover models"]') as HTMLInputElement);
      await flush(5);
      const manual = document.querySelector('textarea[aria-label="Configure manual models"]') as HTMLTextAreaElement;
      assert.ok(manual, "manual models textarea missing when discovery is off");
      assert.equal(manual.value, editableRow.models?.join("\n"), "manual models not prefilled from the manifest");
      assert.ok(inline.textContent?.includes("Model discovery error: upstream temporarily unavailable"), "discovery error missing");
      assert.ok(inline.textContent?.includes("Model cache:"), "model cache timestamp missing");
      // cancel via the Configure toggle — the row stays put, editor collapses
      click([...document.querySelectorAll('article[data-provider="openrouter.local"] button')].find((b) => b.textContent?.trim() === "Configure"));
      await flush(5);
      assert.equal(document.querySelector('[data-testid="inline-configure-custom-openrouter.local"]'), null, "Configure toggle did not collapse the inline editor");
      assert.ok(document.querySelector('article[data-provider="openrouter.local"]'), "provider card missing after collapse");

      click([...document.querySelectorAll('article[data-provider="openrouter.local"] button')].find((b) => b.textContent?.trim() === "Configure"));
      await flush(5);
      const reopened = document.querySelector('[data-testid="inline-configure-custom-openrouter.local"]');
      assert.ok(reopened, "inline configure did not reopen");
      click([...reopened.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save"));
      await flush(60);
      const write = fx.calls.find((c) => c.url.includes("/v1/providers") && !c.url.includes("/v1/providers/") && c.init?.method === "POST");
      assert.ok(write, "provider write missing");
      const body = JSON.parse(String(write.init?.body));
      assert.equal(body.name, "openrouter.local");
      assert.equal(body.url, editableRow.url);
      assert.equal(body.model, editableRow.model);
      assert.deepEqual(body.models, editableRow.models);
      assert.equal(document.querySelector('[data-testid="inline-configure-custom-openrouter.local"]'), null, "save did not collapse the inline editor");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("keeps key entry lowkey: no always-visible key block, compact input on demand with one-line vault copy", async () => {
    const rows: ProviderRow[] = [
      { name: "openrouter", kind: "openai_compat", source: "builtin", url: "https://openrouter.ai/api/v1", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: true, auto_discover: true },
      { name: "openai", kind: "openai_compat", source: "builtin", url: "https://api.openai.com/v1", key_env: "OPENAI_API_KEY", key_required: true, key_configured: false, auto_discover: true },
    ];
    const fx = stubProviderFetch(rows);
    let changed = 0;
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst, onChanged: () => { changed += 1; } }));
    try {
      await flush(60);
      const configured = document.querySelector('article[data-provider="openrouter"]');
      const missing = document.querySelector('article[data-provider="openai"]');
      assert.ok(configured, "configured provider row missing");
      assert.ok(missing, "missing-key provider row missing");
      // W25e: zero always-visible key blocks — the input appears only after
      // clicking the compact key affordance.
      assert.equal(document.querySelector('[data-testid^="hosted-key-card"]'), null, "heavy hosted key card is back");
      assert.equal(missing.querySelector('input[aria-label="API key for openai"]'), null, "key input must not render before the affordance");
      assert.ok(!document.body.textContent?.includes("Vault-first by default"), "vault-first footer paragraph is back");
      assert.ok(!document.body.textContent?.includes("never in the manifest. Env fallback"), "multi-line key copy is back");
      assert.ok(configured.textContent?.includes("CONFIGURED"), "CONFIGURED pill missing");
      assert.ok(missing.textContent?.includes("NOT CONFIGURED"), "NOT CONFIGURED badge missing");
      assert.ok(!missing.textContent?.includes("missing key"), "amber missing key badge must be replaced by neutral NOT CONFIGURED");
      // w27: Set API key / Update key are merged into ONE Configure button —
      // no duplicate key affordance next to it.
      assert.equal([...missing.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Set API key" || b.textContent?.trim() === "Update key").length, 0, "duplicate key buttons remain next to Configure");
      const configureButton = [...missing.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Configure");
      assert.ok(configureButton, "hosted row must offer a single Configure button");
      click(configureButton);
      await flush(20);
      const keyInput = missing.querySelector('input[aria-label="API key for openai"]') as HTMLInputElement | null;
      assert.ok(keyInput, "inline API key input missing after clicking Configure");
      const entry = missing.querySelector('[data-testid="inline-key-entry-openai"]');
      assert.ok(entry?.textContent?.includes("stored in host vault, env fallback OPENAI_API_KEY"), "one-line vault/env copy missing");
      assert.ok((entry?.querySelector('a[href="https://platform.openai.com/api-keys"]') as HTMLAnchorElement | null), "OpenAI key-acquisition link missing");
      // hosted key-only: NO url/model/manual-models fields in the expansion
      assert.equal(entry?.querySelector('input[aria-label="Configure base URL"]'), null, "hosted configure must not offer a base URL field");
      assert.equal(entry?.querySelector('textarea[aria-label="Configure manual models"]'), null, "hosted configure must not offer manual models");
      assert.equal(missing.querySelector('[data-testid^="inline-configure-custom"]'), null, "hosted row must not render the custom editor");
      assert.ok(missing.querySelector('[data-testid="inline-key-entry-openai"]'), "hosted key entry must expand inside the row");
      assert.ok(document.querySelector('article[data-provider="openrouter"]'), "provider list must stay visible while configuring inline");
      setInputValue(keyInput, "sk-openai-test");
      click([...missing.querySelectorAll('[data-testid="inline-key-entry-openai"] button')].find((b) => b.textContent?.trim() === "Save"));
      await flush(60);
      const secretWrite = fx.calls.find((c) => c.url.includes("/v1/providers/secret") && c.init?.method === "POST");
      assert.ok(secretWrite, "hosted key vault write missing");
      assert.deepEqual(JSON.parse(String(secretWrite.init?.body)), { key_env: "OPENAI_API_KEY", value: "sk-openai-test" });
      assert.equal(fx.calls.some((c) => c.url.endsWith("/v1/providers") && c.init?.method === "POST"), false, "key save must never write the manifest");
      assert.equal(missing.querySelector('input[aria-label="API key for openai"]'), null, "lowkey key entry must collapse after save");
      assert.ok(changed > 0, "picker refresh callback missing after key save");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("renders the legacy overlay upgrade nudge and writes first-class discovery fields without rewriting silently", async () => {
    const legacy: ProviderRow = {
      name: "openrouter",
      kind: "openai_compat",
      source: "file",
      url: "https://user-gateway.example/v1",
      key_env: "LLM_API_KEY",
      key_configured: true,
      model: "user/default-model",
      models: ["user/default-model"],
    };
    const fx = stubProviderFetch([legacy]);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      const writesBefore = fx.calls.filter((c) => c.init?.method === "POST" && c.url.endsWith("/v1/providers"));
      assert.equal(writesBefore.length, 0, "legacy overlay must never be rewritten silently");
      const nudge = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Upgrade this provider for model discovery");
      assert.ok(nudge, "per-row upgrade nudge missing");
      assert.equal(document.body.textContent?.includes("global migration"), false, "global migration banner must not exist");
      click(nudge);
      await flush(60);
      const write = fx.calls.find((c) => c.init?.method === "POST" && c.url.endsWith("/v1/providers"));
      assert.ok(write, "upgrade write missing");
      const body = JSON.parse(String(write.init?.body));
      assert.equal(body.name, "openrouter");
      assert.equal(body.url, "https://user-gateway.example/v1");
      assert.equal(body.model, "user/default-model");
      assert.equal(body.key_env, "OPENROUTER_API_KEY");
      assert.equal(body.key_required, true);
      assert.equal(body.auto_discover, true);
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("omits the test-fixtures toggle and never leaks echo behind a real provider", async () => {
    const rows: ProviderRow[] = [
      { name: "openrouter", kind: "openai_compat", source: "file" },
      { name: "echo", kind: "echo", source: "env" },
    ];
    window.localStorage.setItem("klanker.showTestProviders", "1");
    const fx = stubProviderFetch(rows);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      assert.equal(document.querySelector('[role="switch"][aria-label="show test providers"]'), null, "test fixture toggle remains");
      assert.equal(document.body.textContent?.includes("echo"), false, "echo leaked behind a real provider");
      assert.ok(document.body.textContent?.includes("OpenRouter"), "real provider missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows unconfigured local LM Studio as NOT CONFIGURED without red discovery error and keeps local key guidance in Configure", async () => {
    const rows: ProviderRow[] = [
      {
        name: "lmstudio",
        kind: "openai_compat",
        source: "builtin",
        url: "http://127.0.0.1:1234/v1",
        key_env: "LMSTUDIO_API_KEY",
        key_required: false,
        key_configured: true,
        auto_discover: true,
        models: [],
        models_error: "provider models request failed",
      },
      {
        name: "openrouter",
        kind: "openai_compat",
        source: "builtin",
        url: "https://openrouter.ai/api/v1",
        key_env: "OPENROUTER_API_KEY",
        key_required: true,
        key_configured: true,
        auto_discover: true,
        models: ["anthropic/claude-sonnet-4", "openai/gpt-5"],
        models_error: "provider models request failed",
      },
      {
        name: "gemini",
        label: "Google Gemini",
        kind: "openai_compat",
        source: "builtin",
        url: "https://generativelanguage.googleapis.com/v1beta/openai",
        key_env: "GEMINI_API_KEY",
        key_required: true,
        key_configured: false,
        auto_discover: true,
      },
    ];
    const fx = stubProviderFetch(rows);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      const card = document.querySelector('article[data-provider="lmstudio"]');
      assert.ok(card, "LM Studio card missing");
      assert.ok(card.textContent?.includes("NOT CONFIGURED"), "untouched local daemon must show neutral NOT CONFIGURED");
      assert.ok(!card.textContent?.includes("missing key"), "keyless local must never show missing key");
      assert.ok(!card.textContent?.includes("Model discovery error"), "unconfigured local must not yell red discovery error");
      assert.ok(!card.textContent?.includes("http://127.0.0.1:1234/v1"), "default localhost URL must not clutter collapsed built-in row");
      assert.ok(!card.textContent?.includes("lmstudio"), "redundant slug subtitle must not render on built-in row");
      const openrouter = document.querySelector('article[data-provider="openrouter"]');
      assert.ok(openrouter?.textContent?.includes("CONFIGURED"), "OpenRouter CONFIGURED pill missing");
      assert.ok(openrouter?.textContent?.includes("2 models"), "cached models count missing");
      assert.ok(!openrouter?.textContent?.includes("Model discovery error"), "cached-model row must suppress stale red discovery error");
      const gemini = document.querySelector('article[data-provider="gemini"]');
      assert.ok(gemini?.textContent?.includes("NOT CONFIGURED"), "Google Gemini NOT CONFIGURED pill missing");
      assert.ok(!gemini?.textContent?.includes("gemini"), "redundant lowercase slug must not render under Google Gemini");
      click([...card.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Configure"));
      await flush(5);
      // w27: local built-ins expand a lowkey inline base-URL + optional-key
      // editor right inside the row — never a subpage.
      const localEditor = card.querySelector('[data-testid="inline-configure-local-lmstudio"]');
      assert.ok(localEditor, "inline local configure missing inside the LM Studio row");
      assert.ok(localEditor.querySelector('input[aria-label="Configure base URL"]'), "local base URL input missing");
      assert.ok(localEditor.textContent?.includes("optional key, stored in host vault"), "optional-key vault hint missing");
      assert.equal(document.querySelector('[data-testid="configure-provider-page"]'), null, "jarring configure subpage is back");
      assert.ok(document.querySelector('[data-testid="model-provider-list"]'), "provider list must stay visible while configuring inline");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("orders built-in rows alphabetically by display label including Anthropic and uses preset cards only as old-relay fallback", async () => {
    const rows: ProviderRow[] = [
      { name: "custom.gateway", kind: "openai_compat", source: "file", auto_discover: false, models: ["router/auto"] },
      { name: "ollama", kind: "openai_compat", source: "builtin", key_env: "OLLAMA_API_KEY", key_required: false, auto_discover: true },
      { name: "gemini", kind: "openai_compat", source: "builtin", key_env: "GEMINI_API_KEY", key_required: true, key_configured: false, auto_discover: true },
      { name: "anthropic", kind: "openai_compat", source: "builtin", key_env: "ANTHROPIC_API_KEY", key_required: true, key_configured: false, auto_discover: true },
      { name: "openai", kind: "openai_compat", source: "builtin", key_env: "OPENAI_API_KEY", key_required: true, key_configured: true, auto_discover: true },
      { name: "lmstudio", kind: "openai_compat", source: "builtin", key_env: "LMSTUDIO_API_KEY", key_required: false, auto_discover: true },
      { name: "openrouter", kind: "openai_compat", source: "builtin", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: true, auto_discover: true },
    ];
    const fx = stubProviderFetch(rows);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      const names = [...document.querySelectorAll("article[data-provider]")].map((el) => el.getAttribute("data-provider"));
      assert.deepEqual(names, ["anthropic", "gemini", "lmstudio", "ollama", "openai", "openrouter", "custom.gateway"], "alphabetical built-in ordering broken");
      const list = document.querySelector('[data-testid="model-provider-list"]');
      assert.ok(list, "settings must render one unified model-provider list");
      assert.equal(document.body.textContent?.includes("add model provider"), false, "separate add-provider section remains");
      const customAdd = document.querySelector('[data-testid="add-custom-provider-row"]');
      assert.ok(customAdd, "custom provider row missing");
      assert.equal(document.querySelectorAll('[data-testid="add-custom-provider-row"]').length, 1, "duplicate custom-provider rows rendered");
      assert.equal(list.lastElementChild, customAdd, "custom provider row must be the bottom row of the single list");
      assert.equal(customAdd.textContent?.includes("+ Custom OpenAI-compatible"), true, "custom row label regressed");
      for (const id of ["anthropic", "openrouter", "openai", "gemini", "lmstudio", "ollama"]) {
        assert.equal(document.querySelector(`[data-testid="preset-card-${id}"]`), null, `curated row ${id} must configure in the main list, not as a duplicate preset card`);
      }
    } finally {
      r.unmount();
      fx.restore();
    }

    clearSWRCache();
    const fallbackFx = stubProviderFetch([
      { name: "openrouter", kind: "openai_compat", source: "builtin", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: false, auto_discover: true },
    ], ["gemini"]);
    const fallback = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      assert.equal(document.querySelector('[data-testid="preset-card-openrouter"]'), null, "existing curated row must not render a preset fallback card");
      assert.equal(document.querySelector('[data-testid="preset-card-gemini"]'), null, "hidden curated row must stay suppressed");
      const openaiFallback = document.querySelector('[data-testid="preset-card-openai"]');
      const lmstudioFallback = document.querySelector('[data-testid="preset-card-lmstudio"]');
      assert.ok(openaiFallback, "missing curated row needs the old-relay preset fallback");
      assert.ok(lmstudioFallback, "missing local row needs the old-relay preset fallback");
      const fallbackList = document.querySelector('[data-testid="model-provider-list"]');
      assert.equal(openaiFallback.parentElement, fallbackList, "preset fallback must live inside the single provider list");
      assert.equal(lmstudioFallback.parentElement, fallbackList, "local preset fallback must live inside the single provider list");
    } finally {
      fallback.unmount();
      fallbackFx.restore();
    }
  });

  it("custom provider flow writes manifest, secret, then probes and only shows manual models when discovery is off", async () => {
    const fx = stubProviderFetch([]);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      click(document.querySelector('[data-testid="add-custom-provider-row"]'));
      await flush(5);
      const form = document.querySelector('[data-testid="custom-provider-form"]');
      assert.ok(form, "custom provider form missing");
      assert.equal(document.querySelector('[data-testid="model-provider-list"]')?.lastElementChild, document.querySelector('[data-testid="add-custom-provider-row"]'), "custom add row must stay bottom while the form is open");
      assert.ok(form.textContent?.includes("base URL ending in /v1"), "base URL hint missing");
      const auto = form.querySelector('input[aria-label="Auto-discover models"]') as HTMLInputElement;
      assert.equal(auto.checked, true, "custom auto-discover must default on");
      assert.equal(form.querySelector('textarea[aria-label="Custom provider manual models"]'), null, "manual models textarea must stay hidden while discovery is on");
      click(auto);
      await flush(5);
      const manual = document.querySelector('textarea[aria-label="Custom provider manual models"]') as HTMLTextAreaElement;
      assert.ok(manual, "manual models textarea missing when discovery is off");
      for (const [label, value] of [
        ["Custom provider name", "custom.gateway"],
        ["Custom provider base URL", "https://gateway.example/v1"],
        ["Custom provider key env var", "CUSTOM_GATEWAY_KEY"],
        ["Custom provider API key", "sk-custom"],
        ["Custom provider default model", "router/auto"],
      ] as const) {
        const input = document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
        assert.ok(input, `${label} input missing`);
        setInputValue(input, value);
      }
      const manualSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      act(() => {
        manualSetter?.call(manual, "router/auto\nrouter/cheap");
        manual.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      click([...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add custom provider"));
      await flush(80);
      const manifestIndex = fx.calls.findIndex((c) => c.init?.method === "POST" && c.url.endsWith("/v1/providers"));
      const secretIndex = fx.calls.findIndex((c) => c.init?.method === "POST" && c.url.includes("/v1/providers/secret"));
      const probeIndex = fx.calls.findIndex((c) => c.url.includes("/v1/providers/custom.gateway/probe"));
      assert.ok(manifestIndex >= 0, "custom manifest write missing");
      assert.ok(secretIndex > manifestIndex, "secret write must follow the manifest write");
      assert.ok(probeIndex > secretIndex, "probe must follow the secret write");
      const body = JSON.parse(String(fx.calls[manifestIndex].init?.body));
      assert.equal(body.name, "custom.gateway");
      assert.equal(body.key_env, "CUSTOM_GATEWAY_KEY");
      assert.equal(body.key_required, true);
      assert.equal(body.auto_discover, false);
      assert.deepEqual(body.models, ["router/auto", "router/cheap"]);
      assert.equal(body.api_key, undefined, "secret material must never enter the manifest");
      const secretBody = JSON.parse(String(fx.calls[secretIndex].init?.body));
      assert.deepEqual(secretBody, { key_env: "CUSTOM_GATEWAY_KEY", value: "sk-custom" });
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("hides a built-in env provider and restores defaults", async () => {
    const rows: ProviderRow[] = [
      { name: "openai.default", kind: "openai_compat", source: "env", key_env: "OPENAI_API_KEY", key_configured: true, url: "https://api.openai.com/v1" },
    ];
    const fx = stubProviderFetch(rows);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(60);
      const card = () => document.querySelector('article[data-provider="openai.default"]');
      assert.ok(card(), "built-in card missing");
      assert.ok(card()?.textContent?.includes("Hide"), "Hide button missing");
      assert.ok(!card()?.textContent?.includes("Delete"), "disabled delete path remains for env provider");
      click([...card()!.querySelectorAll("button")].find((b) => b.textContent?.includes("Hide")));
      await flush(20);
      assert.deepEqual(readHiddenProviders(), ["openai.default"]);
      assert.equal(card(), null, "hidden built-in still visible");
      const restore = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Restore defaults (1)"));
      assert.ok(restore, "Restore defaults button missing");
      click(restore);
      await flush(20);
      assert.deepEqual(readHiddenProviders(), []);
      assert.ok(card(), "built-in did not reappear after restore");
      const hiddenPosts = fx.calls.filter((c) => c.url.includes("/v1/providers/hidden") && c.init?.method === "POST");
      assert.equal(hiddenPosts.length, 2);
      assert.deepEqual(JSON.parse(String(hiddenPosts[0].init?.body)), { name: "openai.default", hidden: true });
      assert.deepEqual(JSON.parse(String(hiddenPosts[1].init?.body)), { restore: true });
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("surfaces ACP probe feedback and the local relay restart hint", () => {
    const panel = readFileSync("src/components/ProvidersPanel.tsx", "utf8");
    assert.ok(panel.includes("Restart local relay to refresh CLI detection"));
    assert.ok(panel.includes('{tr("probe:")} {probeText(agentProbe)}'));
    const settings = readFileSync("src/components/SettingsPanel.tsx", "utf8");
    assert.ok(settings.includes('t("restartLocalRelay")') || settings.includes("Restart local relay"));
    assert.ok(settings.includes("api.serveRestart(draft.hub_mode)"));
  });
});

describe("W11 hidden provider api fallback", () => {
  it("posts hidden state, mirrors it locally, merges list hidden arrays, and restores", async () => {
    writeHiddenProviders([]);
    const fx = stubFetch((url) => {
      if (url.includes("/v1/providers/hidden")) return { ok: true };
      if (url.endsWith("/v1/providers")) return { providers: [], hidden: ["openai.default"] };
      return { ok: true };
    });
    try {
      await api.setProviderHidden(inst, "openai.default", true);
      assert.deepEqual(readHiddenProviders(), ["openai.default"]);
      const listed = await api.listProviders(inst);
      assert.deepEqual(listed.hidden, ["openai.default"]);
      await api.restoreHiddenProviders(inst);
      assert.deepEqual(readHiddenProviders(), []);
      const hiddenCalls = fx.calls.filter((c) => c.url.includes("/v1/providers/hidden"));
      assert.equal(hiddenCalls.length, 2);
    } finally {
      fx.restore();
    }
  });

  it("falls back to localStorage when the relay predates the hidden endpoint", async () => {
    const fx = stubFetch(() => new Response("not found", { status: 404 }));
    try {
      await api.setProviderHidden(inst, "openai.default", true);
      assert.deepEqual(readHiddenProviders(), ["openai.default"]);
      await api.restoreHiddenProviders(inst);
      assert.deepEqual(readHiddenProviders(), []);
    } finally {
      fx.restore();
    }
  });
});

describe("W11 mainstream provider picker", () => {
  it("uses grouped browsing by default, flat provider-badged rows while searching, and no toggle", async () => {
    let openedSettings = false;
    const providers: ProviderRow[] = [{
      name: "openrouter.local",
      kind: "openai_compat",
      models: ["anthropic/claude-sonnet-5.5", "deepseek/deepseek-v4.1-flash-1017"],
    }];
    const r = await renderInDom(React.createElement(ProviderModelPicker, {
      placement: "composer",
      providers,
      favorites: [],
      pick: { provider: "openrouter.local", model: "anthropic/claude-sonnet-5.5" },
      onPick: () => {},
      onStar: () => {},
      onRefresh: () => {},
      onOpenSettings: () => { openedSettings = true; },
    }));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]');
      // klanker#259: display is the prettified human label, not the raw id.
      assert.ok(trigger?.textContent?.includes("Claude Sonnet 5.5"), "compact trigger lacks short model");
      assert.ok(!trigger.textContent?.includes("openrouter.local"), "trigger wastes space on raw provider slug");
      click(trigger);
      await flush(15);
      const search = document.querySelector('input[placeholder="Search models or agents…"]') as HTMLInputElement;
      assert.ok(search, "search input missing");
      assert.equal(document.querySelector('button[aria-label="Group by provider"]'), null, "grouped/flat toggle must be removed");
      const group = document.querySelector('[data-testid="provider-group-openrouter.local"]');
      assert.ok(group, "browsing must render grouped provider sections by default");
      assert.ok(group.textContent?.includes("OpenRouter"), "group header missing clean provider name");
      const groupedRow = group.querySelector('button[title$="openrouter.local:anthropic/claude-sonnet-5.5"]');
      assert.ok(groupedRow, "grouped model row missing");
      assert.ok(!groupedRow.textContent?.includes("OpenRouter"), "grouped rows must not repeat the provider badge");

      setInputValue(search, "deepseek");
      await flush(15);
      assert.equal(document.querySelector('[data-testid="provider-group-openrouter.local"]'), null, "search must leave grouped browsing mode");
      assert.equal(document.querySelector('[data-testid="model-picker-scroll"] button[title="Auto"]'), null, "the unset-pick row must not crowd search results");
      const flatRow = document.querySelector('[role="dialog"] button[title$="openrouter.local:deepseek/deepseek-v4.1-flash-1017"]');
      assert.ok(flatRow, "flat search row missing");
      assert.ok(flatRow.textContent?.includes("DeepSeek V4.1 Flash 1017"), "primary model missing");
      assert.ok(flatRow.textContent?.includes("OpenRouter"), "short provider badge missing in flat search");
      assert.ok(!flatRow.textContent?.includes("openrouter.local"), "raw provider slug leaked into row text");
      assert.ok(flatRow.querySelector("span.font-mono"), "model primary is not the monospace first field");

      const manage = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("+ Manage providers"));
      assert.ok(manage, "manage providers footer missing");
      click(manage);
      await flush(5);
      assert.equal(openedSettings, true);
    } finally {
      r.unmount();
    }
  });

  it("keeps browsing ordered unset-pick row → favorites → grouped LLM sections → ACP, and hides unconfigured hosted rows", async () => {
    const providers: ProviderRow[] = [
      { name: "openrouter", kind: "openai_compat", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: false, auto_discover: true, models: ["openai/gpt-5"] },
      { name: "lmstudio", kind: "openai_compat", key_env: "LMSTUDIO_API_KEY", key_required: false, key_configured: false, auto_discover: true, models: ["qwen3-coder", "llama.cpp"] },
      { name: "acp.devin", kind: "acp-agent", command: "devin acp", models: ["adaptive"] },
    ];
    const chosen: ModelPick[] = [];
    const r = await renderInDom(React.createElement(ProviderModelPicker, {
      placement: "composer",
      providers,
      favorites: [{ provider: "lmstudio", model: "qwen3-coder" }],
      pick: { provider: "", model: "" },
      onPick: (p: ModelPick) => { chosen.push(p); },
      onStar: () => {},
    }));
    try {
      click(document.querySelector('button[aria-label="Choose provider and model"]'));
      await flush(15);
      const text = document.body.textContent || "";
      assert.ok(!text.includes("OpenRouter"), "unconfigured required-key OpenRouter must be invisible in the picker");
      assert.ok(document.querySelector('[data-testid="provider-group-lmstudio"]'), "keyless LM Studio group missing");
      assert.ok(!text.includes("workspace default"), "klanker#260: workspace-default provenance copy must be gone");
      // klanker#260: the unset-pick row reads "Auto" with no provenance copy.
      // Order is checked inside the scroll panel so the trigger's own empty
      // "Auto" label cannot shadow the row position.
      const panelText = document.querySelector('[data-testid="model-picker-scroll"]')?.textContent || "";
      const modelsHeader = panelText.indexOf("MODELS");
      const order = [
        panelText.indexOf("Auto"),
        panelText.indexOf("favorites"),
        modelsHeader,
        panelText.indexOf("LM Studio", modelsHeader),
        panelText.indexOf("CODING AGENTS · ACP"),
      ];
      assert.ok(order.every((idx) => idx >= 0), `browsing section missing: ${order.join(",")}`);
      assert.deepEqual([...order].sort((a, b) => a - b), order, `browsing order broken: ${order.join(",")}`);

      const search = document.querySelector('input[placeholder="Search models or agents…"]') as HTMLInputElement;
      setInputValue(search, "openrouter:openai/gpt-5");
      await flush(5);
      act(() => {
        search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      assert.equal(chosen.length, 0, "free-id entry must not make an explicitly ineligible provider selectable");
      assert.ok(document.body.textContent?.includes("OpenRouter needs its required key — configure it in settings"), "blocked free-id guidance missing");
      setInputValue(search, "custom.endpoint:free-model");
      await flush(5);
      act(() => {
        search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      assert.deepEqual(chosen[0], { provider: "custom.endpoint", model: "free-model" }, "unknown free-id entry regressed");
    } finally {
      r.unmount();
    }
  });

  it("never renders undiscovered providers as pseudo-model rows or empty group sections", async () => {
    const providers: ProviderRow[] = [
      { name: "openrouter", kind: "openai_compat", key_required: true, key_configured: true, auto_discover: true, models: ["openai/gpt-5"] },
      { name: "openai", kind: "openai_compat", key_required: true, key_configured: true, auto_discover: true },
      { name: "gemini", kind: "openai_compat", key_required: true, key_configured: false, auto_discover: true },
      { name: "lmstudio", kind: "openai_compat", key_required: false, key_configured: false, auto_discover: true },
      { name: "ollama", kind: "openai_compat", key_required: false, key_configured: false, auto_discover: true, models: [] },
      { name: "manual-empty", kind: "openai_compat", auto_discover: false },
      { name: "legacy-empty", kind: "openai_compat" },
      { name: "legacy-default", kind: "openai_compat", model: "router/auto" },
    ];
    const r = await renderInDom(React.createElement(ProviderModelPicker, {
      placement: "composer",
      providers,
      favorites: [],
      pick: { provider: "", model: "" },
      onPick: () => {},
      onStar: () => {},
    }));
    try {
      click(document.querySelector('button[aria-label="Choose provider and model"]'));
      await flush(15);
      assert.ok(document.querySelector('[data-testid="provider-group-openrouter"]'), "configured model group missing");
      assert.ok(document.querySelector('[data-testid="provider-group-legacy-default"]'), "explicit legacy default group missing");
      // W25e: provider sections collapse like ACP sections — expand first.
      assert.equal(document.querySelector('button[title$="legacy-default:router/auto"]'), null, "collapsed group rows must stay hidden");
      click(document.querySelector('[data-testid="provider-group-legacy-default"] button[aria-expanded]'));
      await flush(15);
      assert.ok(document.querySelector('button[title$="legacy-default:router/auto"]'), "explicit legacy default row missing after expand");
      for (const name of ["openai", "gemini", "lmstudio", "ollama", "manual-empty", "legacy-empty"]) {
        assert.equal(document.querySelector(`[data-testid="provider-group-${name}"]`), null, `${name} rendered an empty provider section`);
        assert.equal(document.querySelector(`[data-testid="model-picker-scroll"] button[title="${name}:"]`), null, `${name} rendered a provider pseudo-model row`);
      }
      assert.equal(document.querySelectorAll('[data-testid^="provider-group-"]').length, 2, "only providers with selectable rows may contribute sections");
    } finally {
      r.unmount();
    }
  });
});

describe("W11 mainstream composer", () => {
  const composerProps = () => ({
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
    textareaRef: React.createRef<HTMLTextAreaElement>(),
    fileRef: React.createRef<HTMLInputElement>(),
    isLoading: false,
    sendHold: false,
    displaySpeaker: "Nova",
    session: "ses_1",
    workspace: "alpha",
    persona: "default",
  });

  it("removes noisy helper text and read-aloud, renders picker, and circular stop while loading empty", async () => {
    let stopped = 0;
    const r = await renderInDom(React.createElement(PowerComposer, {
      ...composerProps(),
      isLoading: true,
      onStop: () => { stopped += 1; },
      providers: [{ name: "openrouter.local", kind: "openai_compat", models: ["anthropic/claude-sonnet-5.5"] }],
      pick: { provider: "openrouter.local", model: "anthropic/claude-sonnet-5.5" },
      onPick: () => {},
      onStar: () => {},
    } as never));
    try {
      const html = r.html();
      assert.ok(!html.includes("enter send · / commands"), "composer helper text remains");
      assert.ok(!html.includes("enter steer · shift+enter newline"), "steer helper text remains");
      assert.ok(!html.includes("Read latest reply"), "composer read-aloud remains");
      assert.ok(document.querySelector('button[aria-label="Choose provider and model"]'), "composer provider picker missing");
      const stop = document.querySelector('button[aria-label="Stop current turn"]') as HTMLButtonElement;
      assert.ok(stop, "circular stop button missing");
      assert.ok(stop.className.includes("rounded-full"), "stop button is not circular");
      click(stop);
      assert.equal(stopped, 1);
    } finally {
      r.unmount();
    }
  });

  it("renders quiet disabled send when empty and active circular send with a draft", async () => {
    const empty = await renderInDom(React.createElement(PowerComposer, composerProps() as never));
    try {
      const send = document.querySelector('button[aria-label="Send message"]') as HTMLButtonElement;
      assert.ok(send.disabled, "empty send should be disabled");
      assert.ok(send.className.includes("rounded-full") && send.className.includes("bg-hover/70"), "empty send is not the quiet circle");
    } finally {
      empty.unmount();
    }
    const filled = await renderInDom(React.createElement(PowerComposer, { ...composerProps(), input: "hello" } as never));
    try {
      const send = document.querySelector('button[aria-label="Send message"]') as HTMLButtonElement;
      assert.equal(send.disabled, false);
      assert.ok(send.className.includes("rounded-full") && send.className.includes("bg-accent"), "active send is not the accent circle");
    } finally {
      filled.unmount();
    }
  });

  it("keeps one thumb-sized control row on mobile while keeping compact desktop density", () => {
    const src = (p: string) => readFileSync(p, "utf-8");
    const s = src("src/components/PowerComposer.tsx");
    // klanker#257 + dev-stream strip polish: ONE row (plus input) at every
    // width — the strip is a CSS size container, so collapse is driven by the
    // strip's own width, identical on phone and cramped desktop.
    assert.match(s, /composer-strip flex items-center gap-1\.5 border-t border-subtle/, "composer control strip stays a single size-container row at every width");
    assert.ok(!/acp-mode-controls|order-3|basis-full/.test(s), "no control may drop to a second full-width row on mobile");
    assert.match(s, /ml-auto flex items-center justify-end/, "send/mic cluster stays right-pinned; the picker trigger shrinks+truncates to yield width");
    assert.match(s, /h-10 w-10 shrink-0 items-center justify-center rounded-full[^"]*md:h-7 md:w-7/, "attach must be a 40px circle on mobile, 28px on desktop");
    assert.match(s, /md:h-8 md:w-8/, "send/voice desktop compact sizing missing");
    assert.ok(!s.includes('data-testid="turn-mode-selector"'), "W23: AUTO/FAST/AGENT turn-mode selector removed — routing is always dynamic");
    assert.ok(!s.includes('testId="reasoning-selector"'), "W23: standalone Think: selector removed — reasoning effort lives inside the model picker");
    const modePicker = src("src/components/AgentModePicker.tsx");
    assert.match(modePicker, /h-10 w-10[^"]*md:h-8 md:w-8/, "agent mode control matches the uniform 40px strip on mobile and compacts on desktop");
    const picker = src("src/components/ProviderModelPicker.tsx");
    assert.match(picker, /h-10 min-w-0 max-w-\[55vw\] shrink md:h-8/, "composer provider trigger stays content-sized on mobile (no flex-1 stretch) and compacts on desktop");
    assert.match(picker, /min-h-11/, "picker rows must be thumb-height on mobile");
    const select = src("src/components/ui/Select.tsx");
    assert.match(select, /min-h-11/, "select items must be thumb-height on mobile");
    assert.match(select, /md:min-h-8/, "select items must stay compact on desktop");
  });
});

describe("W11 header command trigger", () => {
  it("uses one Search icon plus a platform shortcut label, never duplicate command glyphs", async () => {
    const r = await renderInDom(React.createElement(Header, {
      activeInstance: null,
      selWs: "",
      onOpenSettings: () => {},
      onOpenWorkspace: () => {},
      onOpenNav: () => {},
      onOpenPalette: () => {},
      onToggleWorkbench: () => {},
    }));
    try {
      const button = document.querySelector('button[aria-label="Open command palette"]');
      assert.ok(button, "command palette trigger missing");
      assert.ok(button.querySelector("svg.lucide-search"), "Search icon missing");
      assert.ok(!button.querySelector("svg.lucide-command"), "duplicate Command icon remains");
      assert.ok(!button.textContent?.includes("⌘⌘"), "duplicate command glyphs rendered");
    } finally {
      r.unmount();
    }
    const src = readFileSync("src/components/Header.tsx", "utf8");
    assert.ok(!src.includes("<Command"), "Header still imports/renders Command icon");
  });
});
