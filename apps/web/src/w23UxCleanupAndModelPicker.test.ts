import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { WorkspaceModal } from "./components/WorkspaceModal.tsx";
import { UpdaterSection } from "./components/UpdaterSection.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import { writeReasoningLevel } from "./services/turnMode.ts";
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

async function contextmenu(el: Element, x = 40, y = 20) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    await new Promise((res) => setTimeout(res, 30));
  });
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

describe("unified model picker effort families", () => {
  it("collapses swe-2-1 variants into one family row whose pills commit exact wire ids", async () => {
    const chosen: unknown[] = [];
    const r = await renderInDom(
      React.createElement(ProviderModelPicker, pickerProps({
        pick: { provider: "acp.devin", model: "swe-2-1-medium" },
        onPick: (p: unknown) => chosen.push(p),
      }))
    );
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      await click(trigger);
      await flush(30);
      const expanded = document.querySelector('[data-testid="acp-models-acp.devin"]');
      assert.ok(expanded, "active agent model list not expanded");
      const family = document.querySelector('[data-testid="effort-family-swe-2-1"]');
      assert.ok(family, "swe-2-1 effort family row missing");
      assert.ok(family.textContent?.includes("swe-2-1"), "family base label missing");
      assert.ok(!family.textContent?.includes("swe-2-1-medium"), "family row must not print the suffixed wire id as its label");
      for (const effort of ["Low", "Medium", "High"]) {
        assert.ok(family.textContent?.includes(effort), `effort pill ${effort} missing`);
      }
      const high = family.querySelector('[data-effort="high"]') as HTMLButtonElement;
      assert.ok(high, "high effort pill missing");
      assert.equal(high.getAttribute("data-model"), "swe-2-1-high");
      await click(high);
      assert.deepEqual(chosen[chosen.length - 1], { provider: "acp.devin", model: "swe-2-1-high" }, "pill must commit the exact wire model id");
    } finally {
      r.unmount();
    }
  });

  it("keeps single-variant effort models as rows with a muted effort tag and never drops them", async () => {
    const r = await renderInDom(React.createElement(ProviderModelPicker, pickerProps({ pick: { provider: "acp.devin", model: "adaptive" } })));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      await click(trigger);
      await flush(30);
      assert.equal(document.querySelector('[data-testid="effort-family-swe-2"]'), null, "single variant must not become a family");
      const row = document.querySelector('button[title="acp.devin:swe-2-high"]');
      assert.ok(row, "swe-2-high row missing");
      const tag = row.querySelector('[data-testid="effort-tag"]');
      assert.ok(tag, "muted effort tag missing on single-variant row");
      assert.equal(tag.textContent, "High");
      assert.ok(document.querySelector('button[title="acp.devin:adaptive"]'), "non-suffixed adaptive row dropped");
    } finally {
      r.unmount();
    }
  });

  it("shows the trigger effort tag for the picked effort-variant model", async () => {
    const r = await renderInDom(React.createElement(ProviderModelPicker, pickerProps({ pick: { provider: "acp.devin", model: "swe-2-1-high" } })));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(trigger.textContent?.includes("swe-2-1"), "base label missing on trigger");
      const tag = trigger.querySelector('[data-testid="trigger-effort-tag"]');
      assert.ok(tag, "trigger effort tag missing");
      assert.ok(tag.textContent?.includes("High"), "trigger effort tag must read High");
    } finally {
      r.unmount();
    }
  });

  it("integrates reasoning effort inside the picker for standard providers and hides it for ACP picks", async () => {
    const chosen: unknown[] = [];
    writeReasoningLevel("auto");
    const r = await renderInDom(
      React.createElement(ProviderModelPicker, pickerProps({
        pick: { provider: "anthropic", model: "claude-sonnet-4-5" },
        onPick: (p: unknown) => chosen.push(p),
      }))
    );
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      await click(trigger);
      await flush(30);
      const section = document.querySelector('[data-testid="reasoning-effort-section"]');
      assert.ok(section, "reasoning effort section missing inside the model picker");
      assert.ok(section.textContent?.includes("Reasoning effort"), "section heading missing");
      const highBtn = section.querySelector('[data-effort-level="high"]') as HTMLButtonElement;
      assert.ok(highBtn, "high reasoning pill missing");
      await click(highBtn);
      assert.equal(localStorage.getItem("klanker.reasoning"), "high", "reasoning effort did not persist");
      await flush(20);
      const tag = trigger.querySelector('[data-testid="trigger-effort-tag"]');
      assert.ok(tag?.textContent?.includes("High"), "trigger must show the reasoning effort next to the model");
    } finally {
      r.unmount();
    }
    writeReasoningLevel("auto");
    const r2 = await renderInDom(React.createElement(ProviderModelPicker, pickerProps({ pick: { provider: "acp.devin", model: "adaptive" } })));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      await click(trigger);
      await flush(30);
      assert.equal(document.querySelector('[data-testid="reasoning-effort-section"]'), null, "ACP picks must not show the llm reasoning section");
    } finally {
      r2.unmount();
    }
  });

  it("omits the trigger effort tag when reasoning is auto", async () => {
    writeReasoningLevel("auto");
    const r = await renderInDom(React.createElement(ProviderModelPicker, pickerProps({ pick: { provider: "anthropic", model: "claude-sonnet-4-5" } })));
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.equal(trigger.querySelector('[data-testid="trigger-effort-tag"]'), null, "auto effort must stay hidden for a minimal bar");
    } finally {
      r.unmount();
    }
  });

  it("keeps favorite rows exact (ungrouped wire ids)", async () => {
    const r = await renderInDom(
      React.createElement(ProviderModelPicker, pickerProps({
        favorites: [{ provider: "acp.devin", model: "swe-2-1-low" }],
        pick: { provider: "", model: "" },
      }))
    );
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      await click(trigger);
      await flush(30);
      assert.ok(document.querySelector('button[title="acp.devin:swe-2-1-low"]'), "starred exact wire id row missing");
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

  it("keeps the auto wire field while dropping client turn-mode plumbing", () => {
    const app = src("src/App.tsx");
    assert.ok(app.includes('turn_mode: "auto"'), "App no longer passes turn_mode as permanent auto");
    assert.doesNotMatch(app, /readTurnMode|writeTurnMode|TurnMode/, "App still imports turn-mode plumbing");
    const tm = src("src/services/turnMode.ts");
    assert.doesNotMatch(tm, /readTurnMode|writeTurnMode|export type TurnMode|export const TURN_MODE_STORAGE_KEY/);
    assert.match(tm, /migrateLegacyTurnMode/);
    const api = src("src/services/api.ts");
    assert.match(api, /turn_mode: "auto";/, "streamChat still exposes non-auto turn modes");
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
      for (const label of ["Grouped by Klanker", "All Chats", "Last chatted", "Custom (drag order)", "Name (A–Z)", "Collapse all"]) {
        assert.ok(text.includes(label), `menu item '${label}' missing`);
      }
      assert.ok(!text.includes("+ New Klanker"), "+ New Klanker must be removed from the menu");
      assert.ok(!text.includes("+ New Chat"), "+ New Chat must be removed from the menu");
      const items = menu.querySelectorAll('[role="menuitem"]');
      assert.equal(items.length, 6, `expected exactly 6 menu items, got ${items.length}`);
    } finally {
      r.unmount();
    }
  });
});
