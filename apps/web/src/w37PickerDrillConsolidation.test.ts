import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { acpModeIcon, acpModeLabel, speedBadgeLabel, FALLBACK_MODE_ICON } from "./acpModes.ts";
import { AgentModePicker } from "./components/AgentModePicker.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// klanker#257/#258/#260 oracle: picker drill consolidation (thinking + speed
// inside the long-press/right-click drill, ultrafast permanently badged on the
// pill), the icon-only agent-mode dropdown, one composer row on mobile, and
// the removal of default/recent provenance labels from model selection.

const localInst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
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

beforeEach(() => {
  localStorage.clear();
  clearSWRCache();
  document.body.innerHTML = "";
});

const devinCaps = {
  name: "acp.devin",
  kind: "acp-agent",
  source: "file",
  command: "devin acp",
  models: ["adaptive", "swe-2-1-low", "swe-2-1-medium", "swe-2-1-high"],
  mode: "smart",
  modes: ["smart", "ask", "plan", "accept-edits", "bypass"],
  thought_level: "low",
  thought_levels: ["low", "high"],
  speed: "standard",
  speeds: ["standard", "ultrafast"],
} as never;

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

function pickerProps(overrides: Record<string, unknown> = {}) {
  return {
    placement: "composer",
    providers: [devinCaps],
    favorites: [],
    pick: { provider: "acp.devin", model: "adaptive", options: {} },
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

async function openPicker() {
  const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
  assert.ok(trigger, "model picker trigger missing");
  await click(trigger);
  await flush(30);
  return trigger;
}

// --- 1. agent-mode icon mapping (klanker#258) ---------------------------------

describe("acp mode icon mapping", () => {
  it("maps the devin mode set to distinct icons with a generic fallback", () => {
    const icons = ["smart", "ask", "plan", "accept-edits", "bypass"].map((m) => acpModeIcon(m));
    assert.equal(new Set(icons).size, 5, "every known mode must have its own distinguishable icon");
    assert.equal(acpModeIcon("some-unheard-mode"), FALLBACK_MODE_ICON, "unknown modes must fall back to the neutral icon");
    assert.equal(acpModeIcon("accept_edits"), acpModeIcon("accept-edits"), "separator style must not matter");
    assert.equal(acpModeIcon("Plan"), acpModeIcon("plan"), "case must not matter");
  });

  it("abbreviates ultrafast as UF and other speeds as short uppercase tags", () => {
    assert.equal(speedBadgeLabel("ultrafast"), "UF");
    assert.equal(speedBadgeLabel("turbo"), "TURB");
    assert.equal(speedBadgeLabel(""), "");
  });
});

// --- 2. icon-only agent-mode control -------------------------------------------

describe("agent mode icon control", () => {
  it("renders a trigger with an accessible label for the active mode", async () => {
    const r = await renderInDom(
      React.createElement(AgentModePicker, { modes: ["smart", "ask", "plan"], value: "ask", onChange: () => {} })
    );
    try {
      const trigger = document.querySelector('[data-testid="agent-mode-trigger"]') as HTMLButtonElement;
      assert.ok(trigger, "mode trigger missing");
      assert.ok((trigger.getAttribute("aria-label") || "").includes(acpModeLabel("ask")), "icon-only control keeps an accessible mode label");
    } finally {
      r.unmount();
    }
  });

  it("dropdown rows emit acp_mode patches on selection", async () => {
    const patches: unknown[] = [];
    const r = await renderInDom(
      React.createElement(AgentModePicker, {
        modes: ["smart", "ask", "plan"],
        value: "smart",
        onChange: (mode) => patches.push({ acp_mode: mode }),
      })
    );
    try {
      await click(document.querySelector('[data-testid="agent-mode-trigger"]') as HTMLButtonElement);
      await flush(30);
      const menu = document.querySelector('[data-testid="agent-mode-menu"]');
      assert.ok(menu, "mode dropdown did not open");
      const rows = [...menu.querySelectorAll("[data-testid^='agent-mode-row-']")];
      assert.equal(rows.length, 3, "one row per advertised mode");
      for (const row of rows) {
        assert.ok((row.textContent || "").trim().length > 0, "row must show the mode name");
      }
      const plan = menu.querySelector('[data-testid="agent-mode-row-plan"]') as HTMLButtonElement;
      await click(plan);
      assert.deepEqual(patches, [{ acp_mode: "plan" }], "mode selection must emit exactly the acp_mode patch");
    } finally {
      r.unmount();
    }
  });

  it("renders nothing when the provider exposes no modes", async () => {
    const r = await renderInDom(React.createElement(AgentModePicker, { modes: [], value: "", onChange: () => {} }));
    try {
      assert.equal(document.querySelector('[data-testid="agent-mode-trigger"]'), null, "mode-less providers must hide the control");
    } finally {
      r.unmount();
    }
  });

  it("composer shows agent modes for ACP and the canonical four-mode control for plain providers", async () => {
    const acp = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers: [devinCaps],
      pick: { provider: "acp.devin", model: "adaptive", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: () => {},
    })));
    try {
      assert.ok(document.querySelector('[data-testid="agent-mode-trigger"]'), "ACP pick with modes must show the icon control");
    } finally {
      acp.unmount();
    }
    const plain = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers: [{ name: "anthropic", kind: "llm", models: ["claude-sonnet-4-5"] }] as never,
      pick: { provider: "anthropic", model: "claude-sonnet-4-5", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: () => {},
    })));
    try {
      assert.ok(document.querySelector('[data-testid="agent-mode-trigger"]'), "plain LLM providers must show the canonical mode control");
    } finally {
      plain.unmount();
    }
    const noCaps = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers: [{ name: "acp.plain", kind: "acp-agent", models: ["adaptive"] }] as never,
      pick: { provider: "acp.plain", model: "adaptive", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: () => {},
    })));
    try {
      assert.equal(document.querySelector('[data-testid="agent-mode-trigger"]'), null, "ACP agents without a modes capability hide the control");
    } finally {
      noCaps.unmount();
    }
  });


  it("plain-LLM mode control persists every canonical mode", async () => {
    const plain = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers: [{ name: "anthropic", kind: "llm", models: ["claude-sonnet-4-5"] }] as never,
      pick: { provider: "anthropic", model: "claude-sonnet-4-5", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: () => {},
    })));
    try {
      for (const mode of ["ask", "plan", "auto", "bypass"]) {
        await click(document.querySelector('[data-testid="agent-mode-trigger"]') as HTMLButtonElement);
        const row = document.querySelector(`[data-testid="agent-mode-row-${mode}"]`) as HTMLButtonElement;
        assert.ok(row, `${mode} row missing`);
        await click(row);
        assert.equal(localStorage.getItem("klanker.turnMode"), mode, `${mode} did not persist`);
      }
    } finally {
      plain.unmount();
    }
  });

  it("composer mode selection writes through onExecutionOptionsChange only", async () => {
    const patches: unknown[] = [];
    const r = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers: [devinCaps],
      pick: { provider: "acp.devin", model: "adaptive", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: (patch: unknown) => patches.push(patch),
    })));
    try {
      await click(document.querySelector('[data-testid="agent-mode-trigger"]') as HTMLButtonElement);
      await flush(30);
      const bypass = document.querySelector('[data-testid="agent-mode-row-bypass"]') as HTMLButtonElement;
      assert.ok(bypass, "bypass mode row missing");
      await click(bypass);
      assert.deepEqual(patches, [{ acp_mode: "bypass" }], "mode pick must ride the server-pick execution-options path");
      assert.equal(localStorage.getItem("klanker.acpPrefs"), null, "mode must never write the retired localStorage cache");
    } finally {
      r.unmount();
    }
  });
});

// --- 3. composer is one row again (klanker#257) --------------------------------

describe("single-row composer", () => {
  it("has no ACP pill row and no per-option selects left in the composer", async () => {
    const r = await renderInDom(React.createElement(PowerComposer, composerProps({
      providers: [devinCaps],
      pick: { provider: "acp.devin", model: "adaptive", options: {} },
      executionOptions: {},
      onExecutionOptionsChange: () => {},
    })));
    try {
      assert.equal(document.querySelector('[data-testid="acp-mode-controls"]'), null, "the ACP pill row must be gone entirely");
      assert.equal(document.querySelector('button[aria-label="ACP mode"]'), null, "ACP mode select pill must be gone");
      assert.equal(document.querySelector('button[aria-label="ACP thinking"]'), null, "ACP thinking select pill must be gone");
      assert.equal(document.querySelector('button[aria-label="ACP speed"]'), null, "ACP speed select pill must be gone");
    } finally {
      r.unmount();
    }
  });
});

// --- 4. drill-in thinking + speed (klanker#257) ---------------------------------

describe("model picker drill consolidation", () => {
  it("right-clicking an ACP row opens thinking and speed sections from probed capabilities", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive", options: {} } });
    try {
      await openPicker();
      const row = document.querySelector('[data-testid="model-picker-scroll"] button[title$="acp.devin:adaptive"]') as HTMLButtonElement;
      assert.ok(row, "adaptive row missing");
      const event = await contextmenu(row);
      assert.ok(event.defaultPrevented, "capable ACP rows must suppress the native menu");
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "drill menu did not open");
      const ids = [...menu.querySelectorAll("[data-menu-item]")].map((el) => el.getAttribute("data-menu-item"));
      assert.ok(ids.includes("thought-low") && ids.includes("thought-high"), "thought-level items missing from drill");
      assert.ok(ids.includes("speed-standard") && ids.includes("speed-ultrafast"), "speed items missing from drill");
      assert.ok(!ids.includes("effort-low"), "plain rows must not invent effort variants");
      assert.ok(
        ids.indexOf("thought-low") < ids.indexOf("speed-standard"),
        "thinking section must come before the speed section"
      );
    } finally {
      r.unmount();
    }
  });

  it("capability-less ACP rows stay menu-free", async () => {
    const bare = { name: "acp.devin", kind: "acp-agent", command: "devin acp", models: ["adaptive"] } as never;
    const r = await renderPicker({ providers: [bare], pick: { provider: "acp.devin", model: "adaptive", options: {} } });
    try {
      await openPicker();
      const row = document.querySelector('[data-testid="model-picker-scroll"] button[title$="acp.devin:adaptive"]') as HTMLButtonElement;
      assert.ok(row, "adaptive row missing");
      const event = await contextmenu(row);
      assert.equal(document.querySelector('[data-testid="context-menu"]'), null, "capability-less rows must not open a drill");
      assert.equal(event.defaultPrevented, true, "menu-free rows still use app-wide native menu suppression");
    } finally {
      r.unmount();
    }
  });

  it("selecting a speed on the active row patches through onExecutionOptionsChange, not a parallel path", async () => {
    const patches: unknown[] = [];
    const picks: unknown[] = [];
    const r = await renderPicker({
      pick: { provider: "acp.devin", model: "adaptive", options: { acp_mode: "smart" } },
      onPick: (p: unknown) => picks.push(p),
      onExecutionOptionsChange: (patch: unknown) => patches.push(patch),
    });
    try {
      await openPicker();
      const row = document.querySelector('[data-testid="model-picker-scroll"] button[title$="acp.devin:adaptive"]') as HTMLButtonElement;
      await contextmenu(row);
      const item = document.querySelector('[data-menu-item="speed-ultrafast"]') as HTMLButtonElement;
      assert.ok(item, "ultrafast drill item missing");
      await click(item);
      assert.deepEqual(patches, [{ speed: "ultrafast" }], "active-row speed must patch the controlled execution-options path");
      assert.equal(picks.length, 0, "active-row patch must not re-commit the pick");
    } finally {
      r.unmount();
    }
  });

  it("selecting a thought level on an inactive row commits the row with merged options", async () => {
    const picks: unknown[] = [];
    const r = await renderPicker({
      pick: { provider: "acp.devin", model: "adaptive", options: { acp_mode: "smart", speed: "ultrafast" } },
      onPick: (p: unknown) => picks.push(p),
      onExecutionOptionsChange: () => {},
    });
    try {
      await openPicker();
      const agentToggle = document.querySelector('[data-acp-agent="acp.devin"] button[aria-expanded]') as HTMLButtonElement;
      if (agentToggle && agentToggle.getAttribute("aria-expanded") !== "true") {
        await click(agentToggle);
        await flush(20);
      }
      const row = document.querySelector('[data-testid="model-picker-scroll"] button[title$="acp.devin:swe-2-1-medium"]')
        || [...document.querySelectorAll('[data-testid="model-picker-scroll"] button[title*="acp.devin:swe-2-1"]')][0];
      assert.ok(row, "swe-2-1 row missing");
      await contextmenu(row as Element);
      const item = document.querySelector('[data-menu-item="thought-high"]') as HTMLButtonElement;
      assert.ok(item, "thought drill item missing");
      await click(item);
      const committed = picks[picks.length - 1] as { provider?: string; model?: string; options?: Record<string, string> };
      assert.equal(committed.provider, "acp.devin");
      assert.equal(committed.options?.thought_level, "high", "drill selection must carry the picked thought level");
      assert.equal(committed.options?.acp_mode, "smart", "same-provider activation must preserve the existing mode option");
      assert.equal(committed.options?.speed, "ultrafast", "same-provider activation must preserve the existing speed option");
    } finally {
      r.unmount();
    }
  });

  it("family drills keep effort variants and gain the speed section", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "swe-2-1-medium", options: {} } });
    try {
      await openPicker();
      const familyRow = document.querySelector('[data-testid="effort-family-swe-2-1"] button') as HTMLButtonElement;
      assert.ok(familyRow, "family row missing");
      await contextmenu(familyRow);
      const menu = document.querySelector('[data-testid="context-menu"]');
      const ids = [...menu!.querySelectorAll("[data-menu-item]")].map((el) => el.getAttribute("data-menu-item"));
      assert.ok(ids.includes("effort-low") && ids.includes("effort-medium") && ids.includes("effort-high"), "effort variants missing");
      assert.ok(ids.includes("speed-standard") && ids.includes("speed-ultrafast"), "family drill must expose the speed section");
    } finally {
      r.unmount();
    }
  });

});

// --- 5. ultrafast speed badge on the model pill --------------------------------

describe("ultrafast speed badge", () => {
  it("shows UF permanently on the trigger while ultrafast is active", async () => {
    const r = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive", options: { speed: "ultrafast" } } });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      const badge = trigger.querySelector('[data-testid="speed-badge"]');
      assert.ok(badge, "ultrafast must be permanently visible on the model pill");
      assert.equal(badge.textContent, "UF");
    } finally {
      r.unmount();
    }
  });

  it("stays hidden for standard speed and for non-ACP picks", async () => {
    const standard = await renderPicker({ pick: { provider: "acp.devin", model: "adaptive", options: { speed: "standard" } } });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.equal(trigger.querySelector('[data-testid="speed-badge"]'), null, "standard speed must not badge");
    } finally {
      standard.unmount();
    }
    const llm = await renderPicker({
      providers: [{ name: "anthropic", kind: "llm", models: ["claude-sonnet-4-5"] }] as never,
      pick: { provider: "anthropic", model: "claude-sonnet-4-5", options: {} },
    });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.equal(trigger.querySelector('[data-testid="speed-badge"]'), null, "plain LLM picks never carry a speed badge");
    } finally {
      llm.unmount();
    }
  });

  it("badges an agent-reported non-standard default even without an explicit option", async () => {
    const fast = { ...devinCaps, speed: "ultrafast" } as never;
    const r = await renderPicker({ providers: [fast], pick: { provider: "acp.devin", model: "adaptive", options: {} } });
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      const badge = trigger.querySelector('[data-testid="speed-badge"]');
      assert.ok(badge, "an agent defaulting to ultrafast still costs more — the badge must show");
      assert.equal(badge.textContent, "UF");
    } finally {
      r.unmount();
    }
  });
});


