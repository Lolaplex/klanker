import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PluginGalleryPanel } from "./components/PluginGalleryPanel.tsx";
import { readFileSync } from "node:fs";
import { PluginHost, type RibbonEntry } from "./plugins/host.ts";
import { builtinPluginsForMode } from "./plugins/builtin.ts";

const entries: RibbonEntry[] = [
  {
    key: "one:alpha",
    pluginId: "one",
    contributionId: "alpha",
    label: "Alpha app",
    icon: { kind: "symbol", value: "activity" },
    action: "tab:alpha",
  },
  {
    key: "two:beta",
    pluginId: "two",
    contributionId: "beta",
    label: "Beta app",
    icon: { kind: "symbol", value: "globe" },
    action: "overlay:beta",
  },
];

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

function setDesktopMode(desktop: boolean) {
  const impl = (query: string) => ({
    matches: desktop && query.includes("min-width"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }) as MediaQueryList;
  Object.defineProperty(window, "matchMedia", { value: impl, configurable: true, writable: true });
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 10));
  });
}

// MAIN-3: the docked right-edge PluginRibbon is retired — the plugin list
// now lives in the rail's Plugins surface (PluginGalleryPanel). These tests
// pin the replacement contract plus the canonical mobile More inventory home.
describe("plugin gallery/mobile layout", () => {
  it("the retired right-edge ribbon component is gone from the plugin mounts", () => {
    const mounts = readFileSync("src/plugins/mounts.tsx", "utf-8");
    assert.equal(/export function PluginRibbon/.test(mounts), false, "PluginRibbon component still exists — the right rail must stay retired");
    assert.ok(!mounts.includes('data-testid="plugin-ribbon"'), "plugin-ribbon chrome still rendered");
  });

  it("shows an empty state when no plugin entries exist", async () => {
    const r = await renderInDom(
      <PluginGalleryPanel entries={[]} order={[]} plugins={[]} onAction={() => {}} />
    );
    try {
      assert.ok(document.querySelector('[data-testid="plugin-gallery-empty"]'), "empty state missing");
      assert.equal(document.querySelector('[data-testid="plugin-gallery-list"]'), null, "list rendered without entries");
    } finally {
      r.unmount();
    }
  });

  it("labels the same surface More below md and Plugins at md+", async () => {
    for (const [desktop, title] of [[false, "More"], [true, "Plugins"]] as const) {
      setDesktopMode(desktop);
      const r = await renderInDom(
        <PluginGalleryPanel entries={entries} order={[]} plugins={[]} onAction={() => {}} />
      );
      try {
        const shell = document.querySelector('[data-testid="plugin-gallery"] > div[aria-label]') as HTMLElement;
        assert.ok(shell, "surface shell missing");
        assert.equal(shell.getAttribute("aria-label"), title);
        assert.equal(shell.querySelector("h1")?.textContent, title);
      } finally {
        r.unmount();
      }
    }
  });

  it("hides the Computer Use escape hatch unless the shell explicitly enables debug surfaces", async () => {
    setDesktopMode(false);
    const r = await renderInDom(
      <PluginGalleryPanel entries={entries} order={[]} plugins={[]} onAction={() => {}} />
    );
    try {
      assert.equal(document.querySelector('[data-testid="plugin-gallery-open-computer-use"]'), null, "Computer Use surfaced without the debug escape hatch");
      assert.equal(document.querySelector('[data-testid="plugin-gallery-mobile-home"]'), null, "empty Surfaces section rendered without enabled surfaces");
    } finally {
      r.unmount();
    }
  });

  it("groups the mobile inventory into Surfaces and Installed plugins when the debug surface escape hatch is enabled", async () => {
    setDesktopMode(false);
    const opened: string[] = [];
    const r = await renderInDom(
      <PluginGalleryPanel entries={entries} order={[]} plugins={[]} onAction={() => {}} onOpenSurface={(view) => opened.push(view)} />
    );
    try {
      assert.ok(document.querySelector('section[aria-label="Surfaces"]'), "Surfaces section missing");
      assert.ok(document.querySelector('section[aria-label="Installed plugins"]'), "Installed plugins section missing");
      assert.equal(document.querySelectorAll('[data-testid="plugin-gallery-open-computer-use"]').length, 1, "Computer Use shortcut count wrong");
      assert.equal(document.querySelector('[data-testid="plugin-gallery-open-specialists"]'), null, "duplicate Specialists shortcut rendered");
      await act(async () => {
        (document.querySelector('[data-testid="plugin-gallery-open-computer-use"]') as HTMLButtonElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(opened, ["computer-use"]);
    } finally {
      r.unmount();
    }
  });

  it("lists entries in ribbon order, highlights active keys, and dispatches original tab/overlay actions", async () => {
    const actions: RibbonEntry[] = [];
    const r = await renderInDom(
      <PluginGalleryPanel
        entries={entries}
        order={["two:beta", "one:alpha"]}
        plugins={[]}
        activeKeys={new Set(["one:alpha"])}
        onAction={(entry) => actions.push(entry)}
      />
    );
    try {
      const list = document.querySelector('[data-testid="plugin-gallery-list"]') as HTMLElement;
      assert.ok(list, "gallery list missing");
      assert.deepEqual(
        Array.from(list.querySelectorAll('li [data-testid^="plugin-gallery-"]')).map((button) => button.getAttribute("data-testid")),
        ['plugin-gallery-two:beta', 'plugin-gallery-one:alpha'],
        "ribbon order not preserved"
      );
      const first = document.querySelector('[data-testid="plugin-gallery-one:alpha"]') as HTMLButtonElement;
      const second = document.querySelector('[data-testid="plugin-gallery-two:beta"]') as HTMLButtonElement;
      assert.ok(first.textContent?.includes("Alpha app"), "first entry label missing");
      assert.ok(second.textContent?.includes("Beta app"), "second entry label missing");
      assert.equal(first.getAttribute("aria-pressed"), "true", "active entry not highlighted");
      assert.notEqual(second.getAttribute("aria-pressed"), "true", "inactive entry incorrectly highlighted");
      assert.ok(second.textContent?.includes("overlay"), "overlay kind not surfaced");
      await act(async () => {
        first.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        second.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(actions.map((entry) => [entry.key, entry.action]), [["one:alpha", "tab:alpha"], ["two:beta", "overlay:beta"]]);
    } finally {
      r.unmount();
    }
  });

  it("exposes pin state plus pin and reorder controls on each installed row", async () => {
    const pins: [string, boolean][] = [];
    const moves: [string, number][] = [];
    const r = await renderInDom(
      <PluginGalleryPanel
        entries={entries}
        order={["one:alpha", "two:beta"]}
        plugins={[]}
        pinnedKeys={new Set(["two:beta"])}
        onAction={() => {}}
        onTogglePin={(entry, pinned) => pins.push([entry.key, pinned])}
        onReorder={(key, direction) => moves.push([key, direction])}
      />
    );
    try {
      const pinnedRow = document.querySelector('[data-testid="plugin-gallery-two:beta"]') as HTMLButtonElement;
      assert.ok(pinnedRow.textContent?.includes("pinned"), "pinned row does not indicate navigation state");
      const pinBeta = document.querySelector('[data-testid="plugin-pin-two:beta"]') as HTMLButtonElement;
      const pinAlpha = document.querySelector('[data-testid="plugin-pin-one:alpha"]') as HTMLButtonElement;
      assert.equal(pinBeta.getAttribute("aria-pressed"), "true", "pinned state not pressed");
      assert.equal(pinAlpha.getAttribute("aria-pressed"), "false", "unpinned state incorrectly pressed");
      const firstUp = document.querySelector('[data-testid="plugin-move-up-one:alpha"]') as HTMLButtonElement;
      const secondUp = document.querySelector('[data-testid="plugin-move-up-two:beta"]') as HTMLButtonElement;
      const secondDown = document.querySelector('[data-testid="plugin-move-down-two:beta"]') as HTMLButtonElement;
      assert.equal(firstUp.disabled, true, "first row can move above the inventory");
      assert.equal(secondDown.disabled, true, "last row can move below the inventory");
      await act(async () => {
        pinAlpha.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        pinBeta.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        secondUp.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(pins, [["one:alpha", false], ["two:beta", true]]);
      assert.deepEqual(moves, [["two:beta", -1]]);
    } finally {
      r.unmount();
    }
  });

  it("keeps search filtering scoped to real plugin entries", async () => {
    const r = await renderInDom(
      <PluginGalleryPanel entries={entries} order={[]} plugins={[]} onAction={() => {}} />
    );
    try {
      const input = document.querySelector('[data-testid="plugin-gallery-search"]') as HTMLInputElement;
      assert.ok(input, "search input missing");
      await setInputValue(input, "beta");
      assert.equal(document.querySelector('[data-testid="plugin-gallery-one:alpha"]'), null, "non-matching entry still visible");
      assert.ok(document.querySelector('[data-testid="plugin-gallery-two:beta"]'), "matching entry missing");
      assert.ok(document.querySelector('section[aria-label="Installed plugins"]')?.textContent?.includes("(1)"), "filtered count missing");
    } finally {
      r.unmount();
    }
  });

  it("omits duplicated builtin Missions while preserving debug-enabled builtin entry behavior", async () => {
    const host = new PluginHost({} as never, "alpha");
    const debugBuiltins = builtinPluginsForMode(true);
    const builtinEntries = host.ribbonEntries(debugBuiltins);
    assert.ok(!builtinEntries.some((entry) => entry.key === "builtin.missions:missions"), "builtin missions still exposed as a ribbon entry");
    const actions: RibbonEntry[] = [];
    const r = await renderInDom(
      <PluginGalleryPanel entries={builtinEntries} order={[]} plugins={debugBuiltins} onAction={(entry) => actions.push(entry)} />
    );
    try {
      assert.equal(document.querySelector('[data-testid="plugin-gallery-builtin.missions:missions"]'), null, "Missions row duplicated in gallery");
      const list = document.querySelector('[data-testid="plugin-gallery-list"]') as HTMLElement;
      assert.ok(list, "builtin gallery list missing");
      assert.ok(!list.textContent?.includes("Missions"), "Missions label duplicated in gallery inventory");
      const input = document.querySelector('[data-testid="plugin-gallery-search"]') as HTMLInputElement;
      await setInputValue(input, "probe");
      const probe = document.querySelector('[data-testid="plugin-gallery-builtin.probe:probe"]') as HTMLButtonElement;
      assert.ok(probe, "search did not find the builtin Probe entry");
      await act(async () => {
        probe.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(actions.map((entry) => [entry.key, entry.action]), [["builtin.probe:probe", "tab:probe"]]);
    } finally {
      r.unmount();
    }
  });
});
