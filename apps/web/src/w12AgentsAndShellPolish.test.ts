import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { filterProviderRegistry, filterVisibleProviders, resolveTurnProvider } from "./services/providerCatalog.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { ProvidersPanel } from "./components/ProvidersPanel.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { Header } from "./components/Header.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import type { KlankerInstance, ProviderRow } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const src = (path: string) => readFileSync(path, "utf8");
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
  act(() => (el as HTMLElement).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })));
}

async function waitFor(check: () => boolean, timeoutMs = 1200): Promise<boolean> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await flush(25);
  }
  return true;
}

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubProviderFetch(rows: ProviderRow[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    if (url.includes("/v1/providers/agents")) return jsonRes({ agents: [{ id: "devin", label: "Devin CLI", command: "devin acp", installed: true, path: "C:/tools/devin" }] });
    if (url.endsWith("/v1/providers")) return jsonRes({ providers: rows, hidden: [] });
    if (url.includes("/probe")) return jsonRes({ status: "ok", models: rows.find((r) => url.includes(encodeURIComponent(r.name)))?.models || [], modes: ["smart", "ask"] });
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

describe("W12D catalog hard filtering", () => {
  it("always hides scripted/echo fixtures even with the stale localStorage flag", () => {
    window.localStorage.setItem("klanker.showTestProviders", "1");
    const rows: ProviderRow[] = [
      { name: "openrouter", kind: "openai_compat", source: "file" },
      { name: "scripted.tool", kind: "scripted.tool", source: "env" },
      { name: "scripted.alpha", kind: "scripted", source: "env" },
      { name: "echo", kind: "echo", source: "env" },
    ];
    assert.deepEqual(filterVisibleProviders(rows, true).map((r) => r.name), ["openrouter"]);
  });

  it("allows echo only as the zero-real-provider fallback and never scripted.tool", () => {
    const echoOnlyRows = [{ name: "echo", kind: "echo", source: "env" }];
    const echoOnly = filterVisibleProviders(echoOnlyRows, false).map((r) => r.name);
    assert.deepEqual(echoOnly, ["echo"]);
    assert.deepEqual(filterVisibleProviders(echoOnlyRows, false, { envActive: true }), [], "provider env must suppress the Echo fallback even when the stub row is absent");
    const scriptedOnly = filterVisibleProviders([{ name: "scripted.tool", kind: "scripted.tool", source: "env" }], false);
    assert.deepEqual(scriptedOnly, []);
  });

  it("defaults a fresh host to Echo and lets a configured provider or env win", () => {
    const fresh: ProviderRow[] = [
      { name: "echo", kind: "echo", source: "env" },
      { name: "scripted.tool", kind: "scripted.tool", source: "env" },
      { name: "openai.default", kind: "openai_compat", source: "env", url_env: "LLM_BASE_URL", key_configured: false },
    ];
    const echoed = filterVisibleProviders(fresh);
    assert.deepEqual(echoed.map((r) => r.name), ["echo"]);
    assert.equal(resolveTurnProvider({ providers: echoed, instanceProvider: "" }).provider, "echo");
    assert.equal(resolveTurnProvider({ providers: echoed, instanceProvider: "inherit" }).provider, "echo");
    assert.equal(resolveTurnProvider({ providers: echoed, instanceProvider: "openrouter" }).provider, "openrouter");

    assert.deepEqual(filterVisibleProviders([]).map((r) => r.name), ["echo"]);

    // W25e: a key alone never makes the URL-less env shim usable — the harness
    // hard-requires LLM_BASE_URL. Key-only shim rows fall back to Echo unless
    // the host advertises provider env, or the shim carries a real url/file.
    const keyOnly = filterVisibleProviders([
      { name: "echo", kind: "echo", source: "env" },
      { name: "openai.default", kind: "openai_compat", source: "env", key_configured: true },
    ]);
    assert.deepEqual(keyOnly.map((r) => r.name), ["echo"]);

    const keyed = filterVisibleProviders([
      { name: "echo", kind: "echo", source: "env" },
      { name: "openai.default", kind: "openai_compat", source: "env", key_configured: true, url: "https://api.openai.com/v1" },
    ]);
    assert.deepEqual(keyed.map((r) => r.name), ["openai.default"]);

    const fromEnv = filterVisibleProviders(fresh, false, { envActive: true });
    assert.deepEqual(fromEnv.map((r) => r.name), ["openai.default"]);
    assert.equal(resolveTurnProvider({ providers: fromEnv, instanceProvider: "" }).provider, "openai.default");

    const configured = filterVisibleProviders([
      ...fresh,
      { name: "openrouter", kind: "openai_compat", source: "file", url: "https://openrouter.ai/api/v1" },
    ]);
    assert.deepEqual(configured.map((r) => r.name), ["openrouter"], "URL-less shim must not ride along real providers");
    assert.equal(resolveTurnProvider({ providers: configured, instanceProvider: "" }).provider, "openrouter", "a single real provider is the active choice");
  });

  it("unconfigured first-class hosted rows neither select nor suppress Echo, but stay visible in settings", () => {
    const rows: ProviderRow[] = [
      { name: "echo", kind: "echo", source: "env" },
      { name: "openrouter", kind: "openai_compat", source: "builtin", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: false, auto_discover: true },
    ];
    assert.deepEqual(filterVisibleProviders(rows).map((r) => r.name), ["echo"]);
    assert.deepEqual(filterProviderRegistry(rows).map((r) => r.name), ["openrouter"], "settings must stay registry-wide");
  });

  it("keyless LM Studio and Ollama stay picker-eligible without a key", () => {
    const rows: ProviderRow[] = [
      { name: "echo", kind: "echo", source: "env" },
      { name: "lmstudio", kind: "openai_compat", source: "builtin", key_env: "LMSTUDIO_API_KEY", key_required: false, key_configured: false, auto_discover: true },
      { name: "ollama", kind: "openai_compat", source: "builtin", key_env: "OLLAMA_API_KEY", key_required: false, key_configured: false, auto_discover: true },
    ];
    assert.deepEqual(filterVisibleProviders(rows).map((r) => r.name), ["lmstudio", "ollama"]);
  });
});

describe("W12D provider settings separation", () => {
  it("renders one unified ACP Devin card with inline Probe/Edit/Disable and no fixture toggle", async () => {
    const rows: ProviderRow[] = [
      { name: "openrouter", kind: "openai_compat", source: "file", models: ["claude-sonnet-5.5"] },
      { name: "acp.devin", kind: "acp-agent", source: "file", command: "devin acp", models: ["adaptive", "swe-2-1-medium"] },
    ];
    const fx = stubProviderFetch(rows);
    const r = await renderInDom(React.createElement(ProvidersPanel, { instance: inst }));
    try {
      await flush(80);
      assert.ok(document.body.textContent?.includes("Model Providers"), "Model Providers section missing");
      assert.ok(document.body.textContent?.includes("Coding Agents · ACP"), "Coding Agents section missing");
      assert.equal(document.querySelectorAll('article[data-provider="acp.devin"]').length, 1, "configured Devin card duplicated");
      assert.equal(document.querySelector('[role="switch"][aria-label="show test providers"]'), null, "test fixtures toggle remains");
      const card = document.querySelector('article[data-provider="acp.devin"]') as HTMLElement;
      assert.ok(card, "unified Devin coding-agent card missing");
      assert.equal(card.dataset.codingAgent, "devin");
      for (const label of ["Probe", "Edit", "Disable"]) assert.ok(card.textContent?.includes(label), `Devin card missing ${label}`);
      assert.ok(card.textContent?.includes("2 models"), "probed model count missing");
      assert.ok(document.body.textContent?.includes("+ Custom ACP agent…"), "custom ACP form missing");
      click([...card.querySelectorAll("button")].find((b) => b.textContent?.includes("Edit")));
      await flush(5);
      assert.ok(card.querySelector('[data-testid="inline-provider-edit"]'), "inline ACP editor is not inside the same card");
      assert.ok(card.querySelector('input[aria-label="Spawn command"]'), "ACP command editor missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("W12D picker and composer ACP split", () => {
  const providers: ProviderRow[] = [
    { name: "openrouter.local", kind: "openai_compat", models: ["anthropic/claude-sonnet-5.5"] },
    { name: "acp.devin", kind: "acp-agent", command: "devin acp", models: ["adaptive", "swe-2-1-medium", "claude-opus-5-5-medium"] },
  ];

  it("separates MODELS from CODING AGENTS, exposes Devin models, hides placeholder vendor monograms, and renders Devin · model", async () => {
    const chosen: unknown[] = [];
    const r = await renderInDom(React.createElement(ProviderModelPicker, {
      placement: "composer",
      providers,
      favorites: [],
      pick: { provider: "acp.devin", model: "swe-2-1-medium" },
      onPick: (p) => chosen.push(p),
      onStar: () => {},
      onRefresh: () => {},
      onOpenSettings: () => {},
    }));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(trigger.textContent?.includes("Devin · Swe 2-1"), "ACP trigger lacks Devin · model");
      assert.ok((trigger.textContent || "").includes("Medium"), "W23: effort tag missing on ACP trigger");
      assert.equal(trigger.querySelector("[data-vendor]"), null, "placeholder vendor monogram must stay hidden on the trigger");
      const pickerSrc = src("src/components/ProviderModelPicker.tsx");
      assert.ok(pickerSrc.includes("<VendorBadge provider={pick.provider}"), "ACP trigger vendor-icon seam missing — real SVG assets plug in here later");
      click(trigger);
      await flush(20);
      assert.equal(document.querySelector("[data-vendor]"), null, "placeholder vendor monograms must stay hidden in picker rows");
      const text = document.body.textContent || "";
      assert.ok(text.includes("MODELS"), "MODELS section missing");
      assert.ok(text.includes("CODING AGENTS · ACP"), "ACP section missing");
      assert.ok(text.includes("3 models"), "agent model count badge missing");
      assert.ok(document.querySelector('[data-testid="acp-models-acp.devin"]'), "active Devin model list not expanded");
      const row = document.querySelector('button[title$="acp.devin:adaptive"]') as HTMLButtonElement;
      assert.ok(row, "selectable Devin probed model row missing");
      click(row);
      assert.deepEqual(chosen[0], { provider: "acp.devin", model: "adaptive" });
    } finally {
      r.unmount();
    }
  });

  it("hides AUTO/FAST/AGENT under ACP and renders the icon-only agent mode control", async () => {
    const props = {
      instance: inst,
      input: "hello",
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
      providers: [{ ...providers[1], modes: ["smart", "ask", "plan"] }],
      pick: { provider: "acp.devin", model: "swe-2-1-medium", options: { acp_mode: "smart" } },
      executionOptions: { acp_mode: "smart" },
      onExecutionOptionsChange: () => {},
      onPick: () => {},
      onStar: () => {},
    };
    const r = await renderInDom(React.createElement(PowerComposer, props as never));
    try {
      assert.equal(document.querySelector('[data-testid="turn-mode-selector"]'), null, "turn-mode radios leaked under ACP");
      // klanker#257/#258: the ACP pill row is gone entirely — agent mode is the
      // icon-only control, thinking/speed live in the picker drill-in.
      assert.equal(document.querySelector('[data-testid="acp-mode-controls"]'), null, "ACP pill row must be gone");
      assert.equal(document.querySelector('button[aria-label="ACP mode"]'), null, "ACP mode select pill must be gone");
      const trigger = document.querySelector('[data-testid="agent-mode-trigger"]') as HTMLButtonElement;
      assert.ok(trigger, "icon-only agent mode control missing");
      assert.ok(trigger.querySelector("svg"), "mode trigger must render the active mode icon");
      assert.equal(trigger.textContent?.trim(), "", "mode trigger must be icon-only");
      assert.equal(document.querySelector("select"), null, "native ACP select remains");
    } finally {
      r.unmount();
    }
  });
});

describe("W12D fixed dialogs and shell cleanup", () => {
  it("passes fixedHeight through Settings and Workspace dialogs with a stable frame", () => {
    assert.ok(src("src/components/ui/Dialog.tsx").includes("fixedHeight?: boolean"), "Dialog fixedHeight prop missing");
    assert.ok(src("src/components/ui/Dialog.tsx").includes("md:h-[min(82vh,640px)] md:max-h-[90vh]"), "fixed height class missing");
    assert.ok(
      src("src/components/SettingsPanel.tsx").includes('title={t("settingsTitle")} wide fixedHeight')
        || src("src/components/SettingsPanel.tsx").includes('title="SETTINGS" wide fixedHeight'),
      "SettingsPanel does not pass fixedHeight",
    );
    assert.ok(src("src/components/WorkspaceModal.tsx").includes("wide fixedHeight"), "WorkspaceModal does not pass fixedHeight");
    assert.ok(src("src/components/SettingsPanel.tsx").includes("flex-1 min-h-0 overflow-y-auto"), "Settings tab scroll contract missing");
    assert.ok(src("src/components/WorkspaceModal.tsx").includes("flex-1 min-h-0 p-4 flex flex-col gap-3 overflow-y-auto"), "Workspace tab scroll contract missing");
  });

  it("gives the Devices settings tab its own bounded scroll container at DOM level", async () => {
    const fx = stubProviderFetch([]);
    const r = await renderInDom(React.createElement(SettingsPanel, {
      settings: { workspace: "", autostart: false, hub_mode: false },
      instance: inst,
      workspace: "alpha",
      initialTab: "devices",
      onClose: () => {},
      onSave: () => {},
    } as never));
    try {
      assert.ok(await waitFor(() => Boolean(document.querySelector('[data-testid="settings-devices-scroll"] [data-testid="devices-sync-tab"]'))), "devices tab never mounted inside its scroller");
      const scroller = document.querySelector('[data-testid="settings-devices-scroll"]') as HTMLElement;
      assert.ok(scroller, "devices scroll container missing");
      for (const cls of ["flex-1", "min-h-0", "overflow-y-auto", "overscroll-y-contain"]) {
        assert.ok(scroller.classList.contains(cls), `devices scroll container missing .${cls}`);
      }
      const diagnostics = scroller.querySelector('details[data-testid="connection-diagnostics"]') as HTMLDetailsElement;
      assert.ok(diagnostics, "collapsed connection diagnostics drawer missing");
      assert.equal(diagnostics.open, false, "diagnostics drawer must start collapsed");
      assert.equal([...scroller.querySelectorAll("details")].filter((el) => el !== diagnostics).length, 0, "unexpected legacy details drawer remains inside devices tab");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("names an incompatible relay instead of online, in the badge and the empty sidebar", async () => {
    const detail = "incompatible relay 0.1.0: /v1/workspaces is not a current klanker route (HTTP 404).";
    const header = await renderInDom(React.createElement(Header, {
      activeInstance: inst,
      selWs: "alpha",
      status: { is_running: false, port: 8787, state: "incompatible", detail },
      onOpenDevices: () => {},
      onOpenSettings: () => {},
      onOpenWorkspace: () => {},
      onOpenNav: () => {},
      onOpenPalette: () => {},
      onToggleWorkbench: () => {},
    }));
    try {
      // klanker#188 W15-06: the permanent devices pill is gone — an
      // incompatible relay surfaces through the degraded-only indicator,
      // which carries the reason in its title.
      assert.equal(document.querySelector('button[aria-label="Devices"]'), null, "permanent devices pill remains");
      const degraded = document.querySelector('button[aria-label="Connection degraded"]') as HTMLButtonElement;
      assert.ok(degraded, "degraded indicator missing for incompatible relay");
      assert.match(degraded.title, /incompatible relay/);
      assert.match(degraded.title, /HTTP 404/);
    } finally {
      header.unmount();
    }
    const list = await renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, {
      workspaces: [],
      wsHostsOf: () => undefined,
      personasOf: () => [],
      sessionRowsOf: () => [],
      selWs: "",
      selPersona: "",
      openChatId: null,
      width: 260,
      collapsed: false,
      onResize: () => {},
      onToggleCollapse: () => {},
      onExpandWs: () => {},
      onExpandPersona: () => {},
      onSelectChat: () => {},
      onNewChat: () => {},
      onDeleteChat: () => {},
      onNewWorkspace: () => {},
      onDeleteWorkspace: () => {},
      onWorkspaceSettings: () => {},
      onNewPersona: () => {},
      onDeletePersona: () => {},
      emptyNote: detail,
    })));
    try {
      assert.match(document.body.textContent || "", /incompatible relay 0\.1\.0/);
      assert.equal((document.body.textContent || "").includes("no workspaces yet"), false);
    } finally {
      list.unmount();
    }
  });

  it("shows Echo on the picker when that is the active provider", async () => {
    const r = await renderInDom(React.createElement(ProviderModelPicker, {
      providers: [{ name: "echo", kind: "echo", label: "Echo", source: "builtin" }],
      favorites: [],
      pick: { provider: "echo", model: "" },
      onPick: () => {},
      onStar: () => {},
    }));
    try {
      const button = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(button, "provider button missing");
      assert.match(button.textContent || "", /Echo/);
    } finally {
      r.unmount();
    }
  });

  it("keeps Header free of logo, expand-sidebar, and theme controls", async () => {
    const r = await renderInDom(React.createElement(Header, {
      activeInstance: inst,
      selWs: "alpha",
      onOpenSettings: () => {},
      onOpenWorkspace: () => {},
      onOpenNav: () => {},
      onOpenPalette: () => {},
      onToggleWorkbench: () => {},
    }));
    try {
      assert.equal(document.querySelector('button[aria-label="Expand sidebar"]'), null, "header expand button remains");
      assert.equal(document.querySelector('button[aria-label="Toggle dark / white theme"]'), null, "header theme toggle remains");
      assert.equal(document.body.textContent?.includes("klanker"), false, "duplicate desktop klanker brand remains");
    } finally {
      r.unmount();
    }
    const header = src("src/components/Header.tsx");
    assert.ok(!header.includes("KlankerMark"), "Header still imports/renders KlankerMark");
    assert.ok(!header.includes("useThemeMode"), "Header still owns theme state");
  });

  it("uses one persistent logo control and removes the separate collapsed rail UI", async () => {
    let toggles = 0;
    const listProps = {
      workspaces: [{ id: "alpha", label: "Alpha", kind: "local" }],
      wsHostsOf: () => undefined,
      personasOf: () => [{ id: "default", name: "Nova", role: "coder" }],
      sessionRowsOf: (): SessionRow[] => [],
      selWs: "alpha",
      selPersona: "default",
      openChatId: null,
      width: 260,
      collapsed: false,
      onResize: () => {},
      onToggleCollapse: () => { toggles += 1; },
      onExpandWs: () => {},
      onExpandPersona: () => {},
      onSelectChat: () => {},
      onNewChat: () => {},
      onDeleteChat: () => {},
      onNewWorkspace: () => {},
      onDeleteWorkspace: () => {},
      onWorkspaceSettings: () => {},
      onNewPersona: () => {},
      onDeletePersona: () => {},
    };
    const renderList = (extra: Record<string, unknown>) => renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, { ...listProps, ...extra } as never)));
    const expanded = await renderList({ collapsed: false });
    try {
      const collapse = document.querySelector('button[aria-label="Collapse sidebar"]') as HTMLButtonElement;
      assert.ok(collapse, "logo collapse button missing");
      assert.ok(collapse.querySelector('svg[aria-label="Klanker"]'), "Klanker mark missing from collapse button");
      assert.equal(collapse.textContent?.includes("KLANKER"), false, "KLANKER wordmark remains in the sidebar header");
      click(collapse);
      assert.equal(toggles, 1);
      assert.equal(document.querySelector('button[aria-label="Collapse sidebar"] svg.lucide-panel-left-close'), null, "separate close icon remains");
    } finally {
      expanded.unmount();
    }
    const collapsed = await renderList({ collapsed: true });
    try {
      const aside = document.querySelector("aside") as HTMLElement;
      assert.ok(aside.querySelector('button[aria-label="Expand sidebar"]'), "persistent expander missing");
      assert.equal(aside.querySelector('[data-testid="sidebar-icon-rail"]'), null, "overlay icon rail remains");
      assert.equal(aside.querySelector('button[aria-label="Settings"]'), null, "bottom rail Settings duplicate remains");
      assert.equal([...aside.querySelectorAll('button[aria-label="Expand sidebar"]')].length, 1, "duplicate rail expander remains");
      assert.ok(aside.querySelector('button[aria-label="Herder Nova"]'), "herder avatar missing from collapsed rail");
      assert.ok(aside.querySelector('button[aria-label="Switch workspace"]'), "collapsed workspace switcher missing");
      const listSrc = src("src/components/KlankerList.tsx");
      assert.ok(listSrc.includes('data-testid="herder-home-entry"'), "herder home entry missing from sidebar source");
      assert.ok(!listSrc.includes("sidebar-icon-rail"), "separate rail implementation remains");
      assert.ok(!listSrc.includes(">KLANKER<"), "KLANKER wordmark remains in source");
    } finally {
      collapsed.unmount();
    }
  });
});
