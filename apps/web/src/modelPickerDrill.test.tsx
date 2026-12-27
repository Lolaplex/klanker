import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";

const src = (p: string) => readFileSync(p, "utf-8");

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

const devinCaps = {
  name: "acp.devin",
  kind: "acp-agent",
  source: "file",
  command: "devin acp",
  models: ["adaptive", "swe-2-1-low", "swe-2-1-medium", "swe-2-1-high"],
  thought_level: "low",
  thought_levels: ["low", "high"],
  speed: "standard",
  speeds: ["standard", "ultrafast"],
} as never;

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

function renderPicker(props: Record<string, unknown> = {}) {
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

function installHoverableMatchMedia() {
  const matchMedia = ((query: string) => ({
    matches: query.includes("hover: hover") && query.includes("pointer: fine"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true, writable: true });
  Object.defineProperty(globalThis, "matchMedia", { value: matchMedia, configurable: true, writable: true });
}

beforeEach(() => {
  localStorage.clear();
  clearSWRCache();
  document.body.innerHTML = "";
  installHoverableMatchMedia();
});

describe("model picker drill button", () => {
  it("mouseenter/mouseover on the composer trigger never renders the removed pill hover card", async () => {
    const r = await renderPicker();
    try {
      const trigger = document.querySelector('button[aria-label="Choose provider and model"]') as HTMLButtonElement;
      assert.ok(trigger, "model picker trigger missing");
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
        trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
      });
      await flush(450);
      assert.equal(document.querySelector('[data-testid="pill-hover-card"]'), null, "hovering the composer pill must not render a drill card");
    } finally {
      r.unmount();
    }
  });

  it("clicking a row drill button opens the in-place drill while the popover stays open", async () => {
    const r = await renderPicker();
    try {
      const trigger = await openPicker();
      const row = document.querySelector('[data-testid="model-picker-scroll"] button[title$="acp.devin:adaptive"]') as HTMLButtonElement;
      assert.ok(row, "adaptive row missing");
      const drill = row.parentElement?.querySelector('[data-testid="row-drill"]') as HTMLButtonElement | null;
      assert.ok(drill, "row drill button missing");
      assert.equal(drill.getAttribute("aria-label"), "Thinking and speed for Adaptive");
      await click(drill);
      assert.ok(document.querySelector('[data-testid="effort-drill"]'), "in-place effort drill did not open");
      assert.equal(trigger.getAttribute("aria-expanded"), "true", "the model picker popover closed when the drill opened");
    } finally {
      r.unmount();
    }
  });

  it("picker source has no mouse-enter or mouse-leave handlers", () => {
    const s = src("src/components/ProviderModelPicker.tsx");
    assert.ok(!s.includes("onMouseEnter"), "source must not register mouse-enter handlers");
    assert.ok(!s.includes("onMouseLeave"), "source must not register mouse-leave handlers");
  });
});
