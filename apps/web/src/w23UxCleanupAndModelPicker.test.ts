import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { cleanDisplayLabel, ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { WorkspaceModal } from "./components/WorkspaceModal.tsx";
import { UpdaterSection } from "./components/UpdaterSection.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import { useLongPress } from "./hooks/useLongPress.ts";
import { defaultFamilyModel, groupEffortFamilies, splitEffortSuffix } from "./modelEffort.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

// Wave 23 oracle: UX cleanup (workspace advanced, single UPDATES heading,
// trimmed sidebar menu, no AUTO/FAST/AGENT, no standalone Think:) plus the
// Devin-style unified model+thinking picker with ACP effort families.

const localInst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 40) => act(async () => new Promise((res) => setTimeout(res, ms)));

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

async function contextmenu(el: Element, x = 40, y = 20): Promise<MouseEvent> {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y });
  await act(async () => {
    el.dispatchEvent(event);
    await new Promise((res) => setTimeout(res, 30));
  });
  return event;
}

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? { ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

function installTauriMock(handler: (cmd: string) => unknown) {
  const calls: string[] = [];
  (window as { __TAURI__?: unknown }).__TAURI__ = {
    core: {
      invoke: async (cmd: string) => {
        calls.push(cmd);
        return handler(cmd);
      },
    },
  };
  return calls;
}

const src = (p: string) => readFileSync(p, "utf-8");

beforeEach(() => {
  localStorage.clear();
  clearSWRCache();
  delete (window as { __TAURI__?: unknown }).__TAURI__;
});

// --- 1. effort family helpers -------------------------------------------------

describe("modelEffort helpers", () => {
  it("splits effort suffixes and leaves plain ids untouched", () => {
    assert.deepEqual(splitEffortSuffix("swe-2-1-high"), { base: "swe-2-1", effort: "high" });
    assert.deepEqual(splitEffortSuffix("claude-opus-5-5-medium"), { base: "claude-opus-5-5", effort: "medium" });
    assert.equal(splitEffortSuffix("adaptive"), null);
    assert.equal(splitEffortSuffix("claude-sonnet-4-5"), null);
    assert.equal(splitEffortSuffix("o3-mini"), null);
    assert.equal(splitEffortSuffix(""), null);
  });

  it("groups 2+ effort variants of the same base into one family, preserving order", () => {
    const rows = [
      { provider: "acp.devin", model: "adaptive" },
      { provider: "acp.devin", model: "swe-2-1-low" },
      { provider: "acp.devin", model: "swe-2-1-medium" },
      { provider: "acp.devin", model: "swe-2-1-high" },
      { provider: "acp.devin", model: "swe-2-high" },
    ];
    const entries = groupEffortFamilies(rows);
    assert.equal(entries.length, 3, "family must collapse 3 variants into one entry without dropping rows");
    assert.equal(entries[0].type, "row", "adaptive stays a plain row");
    assert.equal(entries[1].type, "family");
    const fam = entries[1];
    if (fam.type !== "family") throw new Error("unreachable");
    assert.equal(fam.base, "swe-2-1");
    assert.deepEqual(fam.variants.map((v) => v.model), ["swe-2-1-low", "swe-2-1-medium", "swe-2-1-high"]);
    assert.equal(entries[2].type, "row", "single-variant swe-2-high stays an ungrouped row");
    if (entries[2].type === "row") assert.equal(entries[2].row.model, "swe-2-high");
  });

  it("never groups across providers and defaults to medium then first", () => {
    const rows = [
      { provider: "acp.a", model: "m-low" },
      { provider: "acp.b", model: "m-high" },
    ];
    const entries = groupEffortFamilies(rows);
    assert.equal(entries.length, 2, "same base across different providers must not merge");
    const fam = groupEffortFamilies([
      { provider: "acp.devin", model: "x-low" },
      { provider: "acp.devin", model: "x-medium" },
      { provider: "acp.devin", model: "x-high" },
    ])[0];
    if (fam.type !== "family") throw new Error("unreachable");
    assert.equal(defaultFamilyModel(fam, undefined), "x-medium");
    assert.equal(defaultFamilyModel(fam, "x-high"), "x-high");
    const noMedium = groupEffortFamilies([
      { provider: "acp.devin", model: "y-low" },
      { provider: "acp.devin", model: "y-high" },
    ])[0];
    if (noMedium.type !== "family") throw new Error("unreachable");
    assert.equal(defaultFamilyModel(noMedium, undefined), "y-low");
  });
});

// --- 2. unified model picker ---------------------------------------------------

const acpProviders = [
  {
    name: "anthropic",
    kind: "llm",
    source: "file",
    models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
  },
  {
    name: "acp.devin",
    kind: "acp-agent",
    source: "file",
    command: "devin acp",
    models: ["adaptive", "swe-2-1-low", "swe-2-1-medium", "swe-2-1-high", "swe-2-high"],
  },
] as never;

function pickerProps(overrides: Record<string, unknown> = {}) {
  return {
    placement: "composer",
    providers: acpProviders,
    favorites: [],
    pick: { provider: "", model: "" },
    onPick: () => {},
    onStar: () => {},
    ...overrides,
  } as never;
}

function renderPicker(props: Record<string, unknown>) {
  return renderInDom(
    React.createElement(ContextMenuProvider, null, React.createElement(ProviderModelPicker, pickerProps(props)))
  );
}

/** Rows inside the picker panel — the trigger button itself carries the same
 *  `title` (fullLabel), so queries must be scoped to the scroll list. */
function panelRow(title: string): HTMLButtonElement | null {
  return document.querySelector(`[data-testid="model-picker-scroll"] button[title$="${title}"]`);
}

/** W25e: provider sections collapse exactly like ACP sections — expand the
 *  group before querying its rows. */
async function expandProviderGroup(name: string) {
  const toggle = document.querySelector(`[data-testid="provider-group-${name}"] button[aria-expanded]`) as HTMLButtonElement | null;
  if (toggle && toggle.getAttribute("aria-expanded") !== "true") {
    await click(toggle);
    await flush(20);
  }
}

async function openPicker() {
  const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
  await click(trigger);
  await flush(30);
  return trigger;
}

async function typePickerSearch(value: string) {
  const input = document.querySelector('input[placeholder="Search models or agents…"]') as HTMLInputElement;
  assert.ok(input, "picker search input missing");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 20));
  });
}

function pointer(el: Element, type: string, opts: { x?: number; y?: number; pointerId?: number; isPrimary?: boolean } = {}) {
  el.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: opts.x ?? 12,
      clientY: opts.y ?? 8,
      pointerType: "touch",
      pointerId: opts.pointerId ?? 1,
      isPrimary: opts.isPrimary ?? true,
    } as never)
  );
}

describe("unified model picker effort families", () => {
  it("collapses swe-2-1 variants into one family row with no inline pills and a default Medium badge", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "swe-2-1-medium" } });
    try {
      await openPicker();
      const expanded = document.querySelector('[data-testid="acp-models-acp.devin"]');
      assert.ok(expanded, "active agent model list not expanded");
      const family = document.querySelector('[data-testid="effort-family-swe-2-1"]');
      assert.ok(family, "swe-2-1 effort family row missing");
      // klanker#259: the base label is the prettified fallback now — wire
      // ids stay on the tooltip/wire, never in the visible label text.
      assert.ok(family.textContent?.includes("Swe 2-1"), "family base label missing");
      assert.ok(!family.textContent?.includes("swe-2-1-medium"), "family row must not print the suffixed wire id as its label");
      assert.equal(family.querySelector('[data-testid="effort-picker"]'), null, "W25: inline effort pills removed");
      assert.equal(family.querySelector('[role="radiogroup"]'), null, "W25: no effort radiogroup on the row");
      const badge = family.querySelector('[data-testid="effort-tag"]');
      assert.ok(badge, "family row must show the effective effort badge");
      assert.equal(badge.textContent, "Medium", "no memory + no in-family pick must default to medium");
    } finally {
      r.unmount();
    }
  });

  it("right-clicking a manually expanded ACP family row opens the effort dropdown, suppresses the native menu and commits the exact wire id", async () => {
    const chosen: unknown[] = [];
    const r = await renderPicker({
      pick: { provider: "", model: "" },
      onPick: (p: unknown) => chosen.push(p),
    });
    try {
      await openPicker();
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      assert.ok(agentToggle, "agent expand toggle missing");
      if (agentToggle.getAttribute("aria-expanded") !== "true") await click(agentToggle);
      await flush(20);
      const rowButton = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      assert.ok(rowButton, "family row button missing");
      const event = await contextmenu(rowButton);
      assert.ok(event.defaultPrevented, "family row must suppress the native browser context menu");
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "right-click did not open the effort context dropdown");
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      assert.deepEqual(
        items.map((i) => i.textContent?.trim()),
        ["Low", "Medium", "High"],
        "effort dropdown must list the available levels in canonical order"
      );
      const high = menu.querySelector('[data-menu-item="effort-high"]') as HTMLButtonElement;
      assert.ok(high, "high effort menu item missing");
      await click(high);
      assert.deepEqual(chosen[chosen.length - 1], { provider: "acp.devin", model: "swe-2-1-high" }, "menu pick must commit the exact wire model id");
      assert.equal(
        JSON.parse(localStorage.getItem("klanker.modelEffort") || "{}")["acp.devin:swe-2-1"],
        undefined,
        "klanker#256: exact effort-variant picks must not write retired local memory"
      );
    } finally {
      r.unmount();
    }
  });

  it("only lists efforts actually available for the family", async () => {
    const providers = [
      { name: "acp.devin", kind: "acp-agent", source: "file", command: "devin acp", models: ["swe-2-1-low", "swe-2-1-high"] },
    ] as never;
    const r = await renderPicker({ providers, pick: { provider: "acp.devin", model: "swe-2-1-low" } });
    try {
      await openPicker();
      const rowButton = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      await contextmenu(rowButton);
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "effort dropdown missing");
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      assert.deepEqual(items.map((i) => i.textContent?.trim()), ["Low", "High"], "medium must not appear when the family lacks it");
    } finally {
      r.unmount();
    }
  });

  it("keeps expanded ACP effort families complete when variants are starred", async () => {
    const chosen: unknown[] = [];
    const r = await renderPicker({
      favorites: [
        { provider: "acp.devin", model: "swe-2-1-low" },
        { provider: "acp.devin", model: "swe-2-1-high" },
      ],
      pick: { provider: "", model: "" },
      onPick: (p: unknown) => chosen.push(p),
    });
    try {
      await openPicker();
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      assert.ok(agentToggle, "agent expand toggle missing");
      if (agentToggle.getAttribute("aria-expanded") !== "true") await click(agentToggle);
      await flush(20);
      const rowButton = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      assert.ok(rowButton, "starred effort variants must not break the family row");
      const event = await contextmenu(rowButton);
      assert.ok(event.defaultPrevented, "complete family row must suppress the native browser context menu");
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "effort dropdown missing for a family with starred variants");
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      assert.deepEqual(items.map((i) => i.textContent?.trim()), ["Low", "Medium", "High"], "starred variants must stay in the effort menu");
      const low = menu.querySelector('[data-menu-item="effort-low"]') as HTMLButtonElement;
      assert.ok(low, "starred low effort menu item missing");
      await click(low);
      assert.deepEqual(chosen[chosen.length - 1], { provider: "acp.devin", model: "swe-2-1-low" }, "menu pick must commit the starred variant's exact wire id");
    } finally {
      r.unmount();
    }
  });

  it("leaves single non-family ACP rows menu-free without suppressing the native menu", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive" } });
    try {
      await openPicker();
      const row = panelRow("acp.devin:adaptive") as HTMLButtonElement;
      assert.ok(row, "adaptive row missing");
      const event = await contextmenu(row);
      assert.equal(document.querySelector('[data-testid="context-menu"]'), null, "adaptive has no effort variants — no effort menu must open");
      assert.equal(event.defaultPrevented, false, "rows without a menu must leave the native browser menu alone");
    } finally {
      r.unmount();
    }
  });

  it("legacy per-model memory seeds plain family activation across remounts", async () => {
    localStorage.setItem("klanker.modelEffort", JSON.stringify({ "acp.devin:swe-2-1": "high" }));
    const chosen: unknown[] = [];
    const r = await renderPicker({ pick: { provider: "", model: "" }, onPick: (p: unknown) => chosen.push(p) });
    try {
      await openPicker();
      // expand the agent manually since nothing is picked
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      assert.ok(agentToggle, "agent expand toggle missing");
      if (agentToggle.getAttribute("aria-expanded") !== "true") await click(agentToggle);
      await flush(20);
      const family = document.querySelector('[data-testid="effort-family-swe-2-1"]');
      assert.ok(family, "family row missing");
      const badge = family.querySelector('[data-testid="effort-tag"]');
      assert.equal(badge?.textContent, "High", "row badge must show the remembered effort");
    } finally {
      r.unmount();
    }
    // remount: memory survives in localStorage, plain click uses it
    const chosen2: unknown[] = [];
    const r2 = await renderPicker({ pick: { provider: "", model: "" }, onPick: (p: unknown) => chosen2.push(p) });
    try {
      await openPicker();
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      if (agentToggle.getAttribute("aria-expanded") !== "true") await click(agentToggle);
      await flush(20);
      const rowButton = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      await click(rowButton);
      assert.deepEqual(chosen2[chosen2.length - 1], { provider: "acp.devin", model: "swe-2-1-high" }, "plain click must activate the remembered effort variant");
    } finally {
      r2.unmount();
    }
  });

  it("plain click without memory defaults to medium, else first variant", async () => {
    const chosen: unknown[] = [];
    const r = await renderPicker({ pick: { provider: "", model: "" }, onPick: (p: unknown) => chosen.push(p) });
    try {
      await openPicker();
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      if (agentToggle.getAttribute("aria-expanded") !== "true") await click(agentToggle);
      await flush(20);
      const rowButton = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      await click(rowButton);
      assert.deepEqual(chosen[chosen.length - 1], { provider: "acp.devin", model: "swe-2-1-medium" }, "default activation must be the medium variant");
    } finally {
      r.unmount();
    }
  });

  it("keeps single-variant effort models as rows with a muted effort tag and never drops them", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive" } });
    try {
      await openPicker();
      assert.equal(document.querySelector('[data-testid="effort-family-swe-2"]'), null, "single variant must not become a family");
      const row = panelRow("acp.devin:swe-2-high");
      assert.ok(row, "swe-2-high row missing");
      const tag = row.querySelector('[data-testid="effort-tag"]');
      assert.ok(tag, "muted effort tag missing on single-variant row");
      assert.equal(tag.textContent, "High");
      assert.ok(panelRow("acp.devin:adaptive"), "non-suffixed adaptive row dropped");
    } finally {
      r.unmount();
    }
  });

  it("shows the trigger effort tag for the picked effort-variant model", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "swe-2-1-high" } });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(trigger.textContent?.includes("Swe 2-1"), "base label missing on trigger");
      const tag = trigger.querySelector('[data-testid="trigger-effort-tag"]');
      assert.ok(tag, "trigger effort tag missing");
      assert.ok(tag.textContent?.includes("High"), "trigger effort tag must read High");
    } finally {
      r.unmount();
    }
  });

  it("keeps favorite rows exact (ungrouped wire ids)", async () => {
    const r = await renderPicker({
      favorites: [{ provider: "acp.devin", model: "swe-2-1-low" }],
      pick: { provider: "", model: "" },
    });
    try {
      await openPicker();
      assert.ok(panelRow("acp.devin:swe-2-1-low"), "starred exact wire id row missing");
      await typePickerSearch("swe-2-1");
      assert.ok(panelRow("acp.devin:swe-2-1-low"), "starred exact wire id must stay ungrouped in flat search");
    } finally {
      r.unmount();
    }
  });

  it("renders provider-supplied discovery names with the wire id on the tooltip (klanker#259)", async () => {
    const providers = [
      {
        name: "openrouter",
        kind: "openai_compat",
        source: "file",
        models: ["anthropic/claude-haiku-4.5", "qwen/qwen3-max"],
        model_names: {
          "anthropic/claude-haiku-4.5": "Anthropic: Claude Haiku 4.5",
          "qwen/qwen3-max": "Qwen: Qwen3 Max",
        },
      },
    ] as never;
    const r = await renderPicker({ providers, pick: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" } });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(trigger.textContent?.includes("Anthropic: Claude Haiku 4.5"), "trigger must show the discovery name");
      await openPicker();
      await expandProviderGroup("openrouter");
      const row = panelRow("openrouter:anthropic/claude-haiku-4.5") as HTMLButtonElement;
      assert.ok(row, "row keyed by exact wire id missing — the tooltip stays tied to the raw id");
      assert.ok(row.title.includes("Anthropic: Claude Haiku 4.5"), "tooltip must carry the full display name");
      assert.ok(row.title.includes("openrouter:anthropic/claude-haiku-4.5"), "tooltip must carry the raw wire id");
      assert.ok(row.textContent?.includes("Anthropic: Claude Haiku 4.5"), "row must render the discovery name");
      assert.ok(
        [...row.querySelectorAll("span")].some((el) => el.textContent === "anthropic/claude-haiku-4.5"),
        "meaningfully different raw id must print on the subtle second line"
      );
      // `-max` reads as an effort suffix on the wire; the explicit name is the
      // authoritative label, so the redundant suffix badge stays off.
      const maxRow = panelRow("openrouter:qwen/qwen3-max") as HTMLButtonElement;
      assert.ok(maxRow.textContent?.includes("Qwen: Qwen3 Max"), "named row missing verbatim label");
      assert.equal(maxRow.querySelector('[data-testid="effort-tag"]'), null, "explicit name suppresses the redundant suffix badge");
      await typePickerSearch("haiku");
      assert.ok(panelRow("openrouter:anthropic/claude-haiku-4.5"), "search must match the discovery name");
    } finally {
      r.unmount();
    }
  });

  it("wraps cleaned long OpenRouter labels and exposes raw ids for near-identical variants", async () => {
    assert.equal(
      cleanDisplayLabel("DeepSeek: DeepSeek V4.1 Flash 128K"),
      "DeepSeek V4.1 Flash 128K",
      "repeated vendor prefix must collapse"
    );
    assert.equal(
      cleanDisplayLabel("deepseek: DeepSeek V4.1 Flash 128K"),
      "DeepSeek V4.1 Flash 128K",
      "vendor-prefix repeat detection must be case-insensitive"
    );
    assert.equal(
      cleanDisplayLabel("Anthropic: Claude Haiku 4.5"),
      "Anthropic: Claude Haiku 4.5",
      "non-repeated vendor prefixes must pass through verbatim"
    );

    const freeId = "deepseek/deepseek-v4.1-flash-128k:free";
    const thinkingId = "deepseek/deepseek-v4.1-flash-128k:thinking";
    const labels = {
      [freeId]: "DeepSeek V4.1 Flash 128K Experimental Ultra Long Context Free",
      [thinkingId]: "DeepSeek V4.1 Flash 128K Experimental Ultra Long Context Thinking",
    };
    const providers = [
      {
        name: "openrouter",
        kind: "openai_compat",
        source: "file",
        models: [freeId, thinkingId],
        model_names: {
          [freeId]: `DeepSeek: ${labels[freeId]}`,
          [thinkingId]: `DeepSeek: ${labels[thinkingId]}`,
        },
      },
    ] as never;
    const r = await renderPicker({ providers, pick: { provider: "", model: "" } });
    try {
      await openPicker();
      await typePickerSearch("deepseek");
      for (const id of [freeId, thinkingId]) {
        const row = panelRow(`openrouter:${id}`) as HTMLButtonElement;
        assert.ok(row, `${id} row missing`);
        assert.equal(row.querySelector("[data-vendor]"), null, "placeholder vendor monogram must stay hidden");
        assert.ok(row.title.includes(labels[id]), "row tooltip must carry the full cleaned display name");
        assert.ok(row.title.includes(`openrouter:${id}`), "row tooltip must carry the raw wire id");
        const primary = [...row.querySelectorAll("span")].find((el) => el.textContent === labels[id]) as HTMLElement | undefined;
        assert.ok(primary, `full cleaned label missing for ${id}`);
        assert.match(primary.className, /whitespace-normal/, "primary label must wrap instead of truncating");
        assert.match(primary.className, /break-words/, "primary label must break long words cleanly");
        assert.match(primary.className, /leading-snug/, "wrapped label needs compact multi-line leading");
        assert.doesNotMatch(primary.className, /truncate/, "primary label must not use single-line truncation");
        const raw = [...row.querySelectorAll("span")].find((el) => el.textContent === id) as HTMLElement | undefined;
        assert.ok(raw, `raw compact model id missing under ${id}`);
        assert.match(raw.className, /text-\[10px\]/, "raw id second line must use the subtle 10px treatment");
        assert.match(raw.className, /font-mono/, "raw id second line must stay monospace");
        assert.match(raw.className, /text-ink-dim/, "raw id second line must stay visually subordinate");
        assert.match(raw.className, /break-all/, "raw id second line must break instead of overflowing");
        const providerPill = [...row.querySelectorAll("span")].find((el) => el.textContent === "OpenRouter") as HTMLElement | undefined;
        assert.ok(providerPill, "flat search row must keep the provider pill");
        assert.match(providerPill.className, /shrink-0/, "provider pill must never be squished by a multi-line label");
        assert.match(row.className, /items-center/, "single- and multi-line row controls must stay vertically centered");
        assert.match(row.parentElement?.className || "", /items-center/, "favorite star must stay centered beside a multi-line row");
      }
    } finally {
      r.unmount();
    }
  });
});

// --- 2b. standard-provider reasoning via row context menu (W25) ---------------

describe("model picker reasoning context menu", () => {
  it("has no reasoning footer section for standard or ACP picks", async () => {
    localStorage.setItem("klanker.reasoning", "auto");
    const r = await renderPicker({ pick: { provider: "anthropic", model: "claude-sonnet-4-5" } });
    try {
      await openPicker();
      assert.equal(document.querySelector('[data-testid="reasoning-effort-section"]'), null, "W25: reasoning footer section must be removed");
    } finally {
      r.unmount();
    }
    const r2 = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive" } });
    try {
      await openPicker();
      assert.equal(document.querySelector('[data-testid="reasoning-effort-section"]'), null, "W25: no reasoning footer for ACP picks either");
    } finally {
      r2.unmount();
    }
  });

  it("right-clicking a standard model row opens Off/Low/Medium/High and picking one commits model + reasoning", async () => {
    localStorage.setItem("klanker.reasoning", "auto");
    const chosen: unknown[] = [];
    const r = await renderPicker({
      pick: { provider: "anthropic", model: "claude-sonnet-4-5" },
      onPick: (p: unknown) => chosen.push(p),
    });
    try {
      const trigger = await openPicker();
      const row = panelRow("anthropic:claude-sonnet-4-5") as HTMLButtonElement;
      assert.ok(row, "claude-sonnet-4-5 row missing");
      await contextmenu(row);
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "right-click did not open the reasoning context dropdown");
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      assert.deepEqual(items.map((i) => i.textContent?.trim()), ["Off", "Low", "Medium", "High"], "reasoning levels missing or unordered");
      const high = menu.querySelector('[data-menu-item="reasoning-high"]') as HTMLButtonElement;
      assert.ok(high, "high reasoning item missing");
      await click(high);
      assert.deepEqual(
        chosen[chosen.length - 1],
        { provider: "anthropic", model: "claude-sonnet-4-5", options: { reasoning: "high" } },
        "menu pick must commit the model with reasoning in its server-pick options"
      );
      assert.equal(localStorage.getItem("klanker.reasoning"), "auto", "reasoning must not write the retired global key");
      assert.equal(
        JSON.parse(localStorage.getItem("klanker.modelEffort") || "{}")["anthropic:claude-sonnet-4-5"],
        undefined,
        "reasoning must not write retired per-model memory"
      );
      await flush(20);
      const tag = trigger.querySelector('[data-testid="trigger-effort-tag"]');
      assert.ok(tag?.textContent?.includes("High"), "trigger must show the reasoning effort next to the model");
    } finally {
      r.unmount();
    }
  });

  it("legacy per-model memory seeds plain activation while unsaved models inherit the current reasoning level", async () => {
    localStorage.setItem("klanker.reasoning", "high");
    localStorage.setItem("klanker.modelEffort", JSON.stringify({ "anthropic:claude-haiku-4-5": "low" }));
    const chosen: unknown[] = [];
    const r = await renderPicker({ pick: { provider: "", model: "" }, onPick: (p: unknown) => chosen.push(p) });
    try {
      await openPicker();
      await expandProviderGroup("anthropic");
      const haiku = panelRow("anthropic:claude-haiku-4-5") as HTMLButtonElement;
      assert.ok(haiku, "haiku row missing");
      const badge = haiku.querySelector('[data-testid="effort-tag"]');
      assert.ok(badge, "saved reasoning level must show as a subtle row badge");
      assert.equal(badge.textContent, "Low");
      const sonnet = panelRow("anthropic:claude-sonnet-4-5") as HTMLButtonElement;
      assert.equal(sonnet.querySelector('[data-testid="effort-tag"]'), null, "unsaved model must not show a reasoning badge");
      await click(haiku);
      assert.deepEqual(
        chosen[chosen.length - 1],
        { provider: "anthropic", model: "claude-haiku-4-5", options: { reasoning: "low" } },
        "remembered per-model level must seed the server-pick options"
      );
      assert.equal(localStorage.getItem("klanker.reasoning"), "high", "legacy global key must stay read-only");
    } finally {
      r.unmount();
    }
    const chosen2: unknown[] = [];
    localStorage.setItem("klanker.reasoning", "high");
    localStorage.setItem("klanker.modelEffort", JSON.stringify({ "anthropic:claude-haiku-4-5": "low" }));
    const r2 = await renderPicker({ pick: { provider: "", model: "" }, onPick: (p: unknown) => chosen2.push(p) });
    try {
      await openPicker();
      await expandProviderGroup("anthropic");
      const sonnet = panelRow("anthropic:claude-sonnet-4-5") as HTMLButtonElement;
      await click(sonnet);
      assert.deepEqual(
        chosen2[chosen2.length - 1],
        { provider: "anthropic", model: "claude-sonnet-4-5", options: { reasoning: "high" } },
        "model without memory must inherit the current reasoning level into the pick"
      );
      assert.equal(localStorage.getItem("klanker.reasoning"), "high", "model without memory must leave the global reasoning level untouched");
    } finally {
      r2.unmount();
    }
  });

  it("omits the trigger effort tag when reasoning is auto", async () => {
    localStorage.setItem("klanker.reasoning", "auto");
    const r = await renderPicker({ pick: { provider: "anthropic", model: "claude-sonnet-4-5" } });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.equal(trigger.querySelector('[data-testid="trigger-effort-tag"]'), null, "auto effort must stay hidden for a minimal bar");
    } finally {
      r.unmount();
    }
  });
});

// --- 2c. long-press utility + picker integration (W25) -------------------------

function LongPressHarness({ onFire, onClickRow }: { onFire: (meta: string, point: { x: number; y: number }) => void; onClickRow: () => void }) {
  const bind = useLongPress<string>((meta, point) => onFire(meta, point));
  return React.createElement("button", { type: "button", "data-testid": "lp-row", onClick: onClickRow, ...bind("row-meta") }, "row");
}

describe("useLongPress utility", () => {
  async function renderHarness(spy: { fired: [string, { x: number; y: number }][]; clicks: number }) {
    return renderInDom(
      React.createElement(LongPressHarness, {
        onFire: (meta: string, point: { x: number; y: number }) => spy.fired.push([meta, point]),
        onClickRow: () => spy.clicks++,
      })
    );
  }

  it("does not fire at 499ms but fires at 500ms with the press point", async () => {
    const spy = { fired: [] as [string, { x: number; y: number }][], clicks: 0 };
    const r = await renderHarness(spy);
    try {
      const row = document.querySelector('[data-testid="lp-row"]') as HTMLElement;
      // mocked timers make the 499/500 boundary exact — real-time waits race
      // the millisecond tick boundary between arming and assertion.
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        pointer(row, "pointerdown", { x: 30, y: 40 });
        mock.timers.tick(499);
        assert.equal(spy.fired.length, 0, "long-press must not fire before 500ms");
        mock.timers.tick(1);
        assert.equal(spy.fired.length, 1, "long-press must fire once the 500ms threshold passed");
        assert.equal(spy.fired[0][0], "row-meta");
        assert.deepEqual(spy.fired[0][1], { x: 30, y: 40 }, "press point must be the pointerdown coordinates");
      } finally {
        mock.timers.reset();
      }
    } finally {
      r.unmount();
    }
  });

  it("cancels on moves beyond 10px but tolerates smaller jitter", async () => {
    const spy = { fired: [] as [string, { x: number; y: number }][], clicks: 0 };
    const r = await renderHarness(spy);
    try {
      const row = document.querySelector('[data-testid="lp-row"]') as HTMLElement;
      pointer(row, "pointerdown", { x: 10, y: 10 });
      await act(async () => new Promise((res) => setTimeout(res, 100)));
      pointer(row, "pointermove", { x: 10, y: 21 });
      await act(async () => new Promise((res) => setTimeout(res, 550)));
      assert.equal(spy.fired.length, 0, "11px move must cancel the press");
      pointer(row, "pointerup");
      // 9px jitter stays armed
      pointer(row, "pointerdown", { x: 10, y: 10 });
      await act(async () => new Promise((res) => setTimeout(res, 100)));
      pointer(row, "pointermove", { x: 19, y: 10 });
      await act(async () => new Promise((res) => setTimeout(res, 500)));
      assert.equal(spy.fired.length, 1, "9px jitter must not cancel the press");
    } finally {
      r.unmount();
    }
  });

  it("cancels on pointerup, pointercancel and a second touch", async () => {
    const spy = { fired: [] as [string, { x: number; y: number }][], clicks: 0 };
    const r = await renderHarness(spy);
    try {
      const row = document.querySelector('[data-testid="lp-row"]') as HTMLElement;
      pointer(row, "pointerdown");
      await act(async () => new Promise((res) => setTimeout(res, 100)));
      pointer(row, "pointerup");
      await act(async () => new Promise((res) => setTimeout(res, 500)));
      assert.equal(spy.fired.length, 0, "early pointerup must cancel");
      pointer(row, "pointerdown");
      await act(async () => new Promise((res) => setTimeout(res, 100)));
      pointer(row, "pointercancel");
      await act(async () => new Promise((res) => setTimeout(res, 500)));
      assert.equal(spy.fired.length, 0, "pointercancel must cancel");
      pointer(row, "pointerdown", { pointerId: 1 });
      await act(async () => new Promise((res) => setTimeout(res, 100)));
      pointer(row, "pointerdown", { pointerId: 2, isPrimary: false });
      await act(async () => new Promise((res) => setTimeout(res, 500)));
      assert.equal(spy.fired.length, 0, "second touch must cancel the active press");
    } finally {
      r.unmount();
    }
  });

  it("ignores mouse long-presses (desktop uses right-click)", async () => {
    const spy = { fired: [] as [string, { x: number; y: number }][], clicks: 0 };
    const r = await renderHarness(spy);
    try {
      const row = document.querySelector('[data-testid="lp-row"]') as HTMLElement;
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 5, clientY: 5, pointerType: "mouse", pointerId: 1 } as never));
      await act(async () => new Promise((res) => setTimeout(res, 560)));
      assert.equal(spy.fired.length, 0, "mouse pointer must never arm the long-press");
    } finally {
      r.unmount();
    }
  });

  it("suppresses the click that follows a recognized long-press but keeps plain clicks", async () => {
    const spy = { fired: [] as [string, { x: number; y: number }][], clicks: 0 };
    const r = await renderHarness(spy);
    try {
      const row = document.querySelector('[data-testid="lp-row"]') as HTMLElement;
      // plain click without press: activates
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.equal(spy.clicks, 1, "plain click must activate the row");
      // full long-press sequence: fires, then the trailing click is swallowed
      pointer(row, "pointerdown");
      await act(async () => new Promise((res) => setTimeout(res, 560)));
      assert.equal(spy.fired.length, 1, "press did not fire");
      pointer(row, "pointerup");
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.equal(spy.clicks, 1, "click after long-press must be suppressed");
      // subsequent clean click still activates
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.equal(spy.clicks, 2, "click suppression must be consumed once");
    } finally {
      r.unmount();
    }
  });

  it("long-pressing a manually expanded picker family row opens the effort dropdown without activating the row", async () => {
    const chosen: unknown[] = [];
    const r = await renderPicker({
      pick: { provider: "", model: "" },
      onPick: (p: unknown) => chosen.push(p),
    });
    try {
      await openPicker();
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      assert.ok(agentToggle, "agent expand toggle missing");
      if (agentToggle.getAttribute("aria-expanded") !== "true") await click(agentToggle);
      await flush(20);
      const rowButton = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      pointer(rowButton, "pointerdown", { x: 24, y: 16 });
      await act(async () => new Promise((res) => setTimeout(res, 560)));
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "long-press did not open the effort context dropdown");
      assert.ok(menu.textContent?.includes("High"), "effort levels missing from the long-press dropdown");
      pointer(rowButton, "pointerup");
      rowButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      await flush(20);
      assert.equal(chosen.length, 0, "the trailing click must not activate the row underneath");
    } finally {
      r.unmount();
    }
  });
});

// --- 2c2. collapsible provider sections (W25e) ----------------------------------

describe("collapsible provider sections", () => {
  it("collapses provider groups by default with a chevron header and expands on click", async () => {
    const r = await renderPicker({ pick: { provider: "", model: "" } });
    try {
      await openPicker();
      const group = document.querySelector('[data-testid="provider-group-anthropic"]') as HTMLElement;
      assert.ok(group, "anthropic provider group missing");
      const toggle = group.querySelector('button[aria-expanded]') as HTMLButtonElement;
      assert.ok(toggle, "group header must be an expand/collapse toggle like the ACP sections");
      assert.equal(toggle.getAttribute("aria-expanded"), "false", "inactive provider group must default to collapsed");
      assert.ok(toggle.textContent?.includes("2 models"), "collapsed header must show the model count");
      assert.ok(toggle.querySelector("svg"), "chevron missing");
      assert.equal(panelRow("anthropic:claude-sonnet-4-5"), null, "collapsed group must hide its rows");
      assert.equal(document.querySelector('[data-testid="provider-models-anthropic"]'), null);
      await click(toggle);
      await flush(20);
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.ok(panelRow("anthropic:claude-sonnet-4-5"), "expanded group must show its rows");
      await click(toggle);
      await flush(20);
      assert.equal(panelRow("anthropic:claude-sonnet-4-5"), null, "re-collapsed group must hide its rows again");
    } finally {
      r.unmount();
    }
  });

  it("auto-expands the provider group holding the active pick, mirroring the ACP default", async () => {
    const r = await renderPicker({ pick: { provider: "anthropic", model: "claude-sonnet-4-5" } });
    try {
      await openPicker();
      const toggle = document.querySelector('[data-testid="provider-group-anthropic"] button[aria-expanded]') as HTMLButtonElement;
      assert.equal(toggle.getAttribute("aria-expanded"), "true", "active provider group must auto-expand like active ACP agents");
      assert.ok(panelRow("anthropic:claude-sonnet-4-5"), "active pick row missing in auto-expanded group");
    } finally {
      r.unmount();
    }
  });

  it("keeps right-click effort menus working on rows inside collapsed-then-expanded groups", async () => {
    localStorage.setItem("klanker.reasoning", "auto");
    const r = await renderPicker({ pick: { provider: "", model: "" } });
    try {
      await openPicker();
      await expandProviderGroup("anthropic");
      const row = panelRow("anthropic:claude-haiku-4-5") as HTMLButtonElement;
      assert.ok(row, "haiku row missing after expand");
      await contextmenu(row);
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "right-click on a grouped provider row must still open the effort menu");
      assert.ok(menu.textContent?.includes("Medium"), "effort levels missing from the menu");
    } finally {
      r.unmount();
    }
  });
});

// --- 2d. single scroll context (W25) --------------------------------------------

describe("model picker single scroll context", () => {
  it("expanded agent model lists have no nested overflow container", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive" } });
    try {
      await openPicker();
      const expanded = document.querySelector('[data-testid="acp-models-acp.devin"]') as HTMLElement;
      assert.ok(expanded, "expanded agent list missing");
      assert.ok(!expanded.className.includes("overflow-y-auto"), "inner list must not scroll independently");
      assert.ok(!expanded.className.includes("max-h-80"), "inner list must not be height-capped");
      assert.ok(!expanded.className.includes("overscroll"), "inner list must not trap overscroll");
      const outer = document.querySelector('[data-testid="model-picker-scroll"]') as HTMLElement;
      assert.ok(outer, "outer scroll container missing");
      assert.ok(outer.className.includes("overflow-y-auto"), "outer list must remain the single scroll context");
      let nested = 0;
      for (const el of expanded.querySelectorAll("*")) {
        if ((el as HTMLElement).className?.includes?.("overflow-y-auto")) nested++;
      }
      assert.equal(nested, 0, "no nested overflow-y container inside the expanded list");
    } finally {
      r.unmount();
    }
  });
});

// --- 3. composer cleanup --------------------------------------------------------

function composerProps(overrides: Record<string, unknown> = {}) {
  return {
    instance: localInst,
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
    providers: [],
    ...overrides,
  } as never;
}

describe("composer cleanup", () => {
  it("agent mode control emits server-pick patches and never writes localStorage prefs", async () => {
    const patches: unknown[] = [];
    const providers = [{
      name: "acp.devin",
      kind: "acp-agent",
      source: "file",
      command: "devin acp",
      models: ["adaptive"],
      modes: ["smart", "careful"],
      thought_levels: ["shallow", "deep"],
      speeds: ["fast", "slow"],
    }] as never;
    const r = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers,
      pick: { provider: "acp.devin", model: "adaptive", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: (patch: unknown) => patches.push(patch),
    })));
    try {
      // klanker#257/#258: the pill-row selects are gone — mode is the icon-only
      // dropdown; thinking/speed live in the model picker's drill-in.
      assert.equal(document.querySelector('button[aria-label="ACP mode"]'), null, "ACP mode select pill must be gone");
      assert.equal(document.querySelector('[data-testid="acp-mode-controls"]'), null, "ACP pill row must be gone");
      const trigger = document.querySelector('[data-testid="agent-mode-trigger"]') as HTMLButtonElement;
      assert.ok(trigger, "icon-only agent mode control missing");
      await click(trigger);
      await flush(30);
      const careful = document.querySelector('[data-testid="agent-mode-row-careful"]') as HTMLElement | null;
      assert.ok(careful, "careful mode row missing");
      await click(careful);
      assert.deepEqual(patches[patches.length - 1], { acp_mode: "careful" });
      assert.equal(localStorage.getItem("klanker.acpPrefs"), null, "ACP mode must not write the retired localStorage pref cache");
    } finally {
      r.unmount();
    }
  });

  it("renders no AUTO/FAST/AGENT selector and no standalone Think: selector", async () => {
    const r = await renderInDom(React.createElement(PowerComposer, composerProps()));
    try {
      assert.equal(document.querySelector('[data-testid="turn-mode-selector"]'), null, "AUTO/FAST/AGENT selector still rendered");
      assert.equal(document.querySelector('[data-testid="reasoning-selector"]'), null, "standalone Think: selector still rendered");
      assert.equal(document.querySelector('[data-turn-mode]'), null, "turn-mode radios leaked");
      const html = r.html();
      assert.ok(!html.includes("Think: Auto"), "Think: copy leaked");
    } finally {
      r.unmount();
    }
  });

  it("passes the canonical plain-LLM turn mode after one-time legacy cleanup", () => {
    const app = src("src/App.tsx");
    assert.ok(app.includes("readTurnMode()"), "App no longer passes the selected plain-LLM turn mode");
    const tm = src("src/services/turnMode.ts");
    assert.match(tm, /export type TurnMode = "ask" \| "plan" \| "auto" \| "bypass"/);
    assert.match(tm, /migrateLegacyTurnMode/);
    const api = src("src/services/api.ts");
    assert.match(api, /turn_mode: "ask" \| "plan" \| "auto" \| "bypass"/, "streamChat does not expose canonical turn modes");
    const main = src("src/main.tsx");
    assert.match(main, /migrateLegacyTurnMode\(\);/, "boot does not invoke the legacy turn-mode cleanup");
  });
});

// --- 4. workspace modal advanced cleanup ----------------------------------------

describe("workspace modal advanced cleanup", () => {
  const ws = {
    id: "alpha",
    label: "alpha",
    sync_policy: "local",
    workdir: "C:/proj/alpha",
    browser_profile: "automation",
    approval_mode: "ask",
  } as unknown as WorkspaceRow;

  const modalProps = {
    instance: localInst,
    workspace: ws,
    onSaved: () => {},
    onClose: () => {},
    onOpenStoreInspector: () => {},
  } as never;

  it("drops workdir, browser profile and approval mode inputs from Advanced", async () => {
    const fx = stubFetch(() => ({ ok: true }));
    const r = await renderInDom(React.createElement(WorkspaceModal, modalProps));
    try {
      await flush(60);
      const advanced = document.querySelector('[data-testid="general-advanced"]');
      assert.ok(advanced, "advanced details section missing");
      assert.equal(document.querySelector('input[placeholder="session cwd override"]'), null, "workdir input still rendered");
      assert.equal(document.querySelector('[aria-label="Browse for workdir"]'), null, "workdir browse button still rendered");
      assert.equal(document.querySelector('input[placeholder="e.g. automation"]'), null, "browser profile input still rendered");
      assert.equal(document.querySelector('[aria-label="approval mode"]'), null, "approval mode select still rendered");
      const html = advanced.innerHTML;
      assert.ok(!html.includes("Advanced: Raw Data Inspector"), "double Advanced label remains");
      assert.ok(html.includes("Raw Data Inspector"), "Raw Data Inspector link missing");
      assert.ok(html.includes("workspace id"), "workspace provenance missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

// --- 5. single UPDATES heading ---------------------------------------------------

describe("settings updates dedup", () => {
  it("renders Updates exactly once inside desktop runtime and nothing outside it", async () => {
    installTauriMock((cmd) =>
      cmd === "check_for_updates" ? { available: true, current_version: "0.9.0", version: "0.10.0", body: "x" } : null
    );
    const r = await renderInDom(React.createElement(UpdaterSection));
    try {
      await flush(30);
      const headings = [...document.querySelectorAll("div")].filter((d) => d.textContent?.trim() === "Updates");
      assert.equal(headings.length, 1, "duplicate Updates headings stacked");
      assert.ok(document.querySelector('[data-testid="updates-card"]'), "updates card missing inside desktop runtime");
    } finally {
      r.unmount();
    }
    delete (window as { __TAURI__?: unknown }).__TAURI__;
    const r2 = await renderInDom(React.createElement(UpdaterSection));
    try {
      await flush(20);
      assert.equal(document.querySelector('[data-testid="updates-card"]'), null, "updates card must hide outside desktop runtime");
      assert.ok(!r2.html().includes("Updates"), "empty Updates card leaked outside desktop runtime");
    } finally {
      r2.unmount();
    }
  });

  it("SettingsPanel does not wrap UpdaterSection in a second Updates card", () => {
    const sp = src("src/components/SettingsPanel.tsx");
    const idx = sp.indexOf("<UpdaterSection");
    assert.ok(idx > 0, "UpdaterSection not used in SettingsPanel");
    const before = sp.slice(Math.max(0, idx - 300), idx);
    assert.ok(!before.includes(">Updates</div>"), "SettingsPanel still prints its own Updates heading above UpdaterSection");
  });
});

// --- 6. trimmed sidebar menu -------------------------------------------------------

function sidebarProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [{ id: "alpha", label: "Alpha" }],
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "nova", name: "Nova", role: "coder" }],
    sessionRowsOf: (): SessionRow[] => [],
    selWs: "alpha",
    selPersona: "nova",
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
    ...overrides,
  } as never;
}

describe("trimmed sidebar background menu", () => {
  it("keeps view + sort + collapse all and drops the quick-create actions", async () => {
    const r = await renderInDom(
      React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, sidebarProps()))
    );
    try {
      const target = document.querySelector('[data-sidebar-emptyspace="true"]') as HTMLElement;
      assert.ok(target, "fill-height empty space missing");
      await contextmenu(target);
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "background menu did not open");
      const text = menu.textContent || "";
      for (const label of ["Grouped by Klanker", "All Chats", "Channel", "Last chatted", "Custom (drag order)", "Name (A–Z)", "Collapse all"]) {
        assert.ok(text.includes(label), `menu item '${label}' missing`);
      }
      assert.ok(!text.includes("+ New Klanker"), "+ New Klanker must be removed from the menu");
      assert.ok(!text.includes("+ New Chat"), "+ New Chat must be removed from the menu");
      const items = menu.querySelectorAll('[role="menuitem"]');
      assert.equal(items.length, 7, `expected exactly 7 menu items, got ${items.length}`);
    } finally {
      r.unmount();
    }
  });
});
