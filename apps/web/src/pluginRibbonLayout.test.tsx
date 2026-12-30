import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PluginGalleryPanel } from "./components/PluginGalleryPanel.tsx";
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
// pin the replacement contract plus the mobile home of the inventory.
describe("plugin gallery/mobile layout", () => {
  it("shows an empty state when no plugin entries exist", async () => {
    const r = await renderInDom(
      <PluginGalleryPanel entries={[]} order={[]} plugins={[]} onAction={() => {}} />
    );
    try {
      assert.ok(document.querySelector('[data-testid="plugin-gallery-empty"]'), "empty state missing");
      assert.equal(document.querySelector('[data-testid="plugin-gallery-list"]'), null, "list rendered without entries");
      assert.ok(document.querySelector("h1")?.classList.contains("sr-only"), "plugins title is not visually hidden");
      assert.equal(document.querySelector('[data-testid="surface-header-layout"]'), null, "visible title row rendered above the toolbar");
    } finally {
      r.unmount();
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

  it("groups the mobile inventory into Surfaces and plugins when the debug surface escape hatch is enabled", async () => {
    setDesktopMode(false);
    const opened: string[] = [];
    const r = await renderInDom(
      <PluginGalleryPanel entries={entries} order={[]} plugins={[]} onAction={() => {}} onOpenSurface={(view) => opened.push(view)} />
    );
    try {
      assert.ok(document.querySelector('section[aria-label="Surfaces"]'), "Surfaces section missing");
      assert.ok(document.querySelector('section[aria-label="All plugins"]'), "plugin list missing");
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
      assert.equal(pinnedRow.textContent?.includes("pinned"), false, "grey meta line still says pinned");
      const pinBeta = document.querySelector('[data-testid="plugin-pin-two:beta"]') as HTMLButtonElement;
      const pinAlpha = document.querySelector('[data-testid="plugin-pin-one:alpha"]') as HTMLButtonElement;
      assert.ok(pinAlpha, "pin button missing before arranging");
      assert.equal(pinAlpha.className.includes("max-md:hidden"), false, "pin button hidden before arranging");
      assert.equal(pinBeta.getAttribute("aria-pressed"), "true", "pinned state not pressed");
      assert.equal(pinAlpha.getAttribute("aria-pressed"), "false", "unpinned state incorrectly pressed");
      assert.ok(pinAlpha.textContent?.includes("Show in bar"), "unpinned pin label missing");
      assert.ok(pinBeta.textContent?.includes("In bar"), "pinned pin label missing");
      assert.equal(pinAlpha.getAttribute("aria-label"), "Show Alpha app in the bar");
      assert.equal(pinBeta.getAttribute("aria-label"), "Remove Beta app from the bar");
      assert.equal(document.querySelector('[data-testid="plugin-bar-limit"]'), null, "phone bar limit note shown under the limit");
      const arrangeGroup = document.querySelector('[aria-label="Alpha app navigation controls"]') as HTMLElement;
      assert.ok(arrangeGroup, "arrange group missing");
      assert.equal(arrangeGroup.querySelector('[data-testid="plugin-pin-one:alpha"]'), null, "pin button still inside the arrange group");
      const arrange = document.querySelector('[data-testid="plugin-gallery-arrange"]') as HTMLButtonElement;
      assert.ok(arrange, "arrange button missing");
      await act(async () => {
        arrange.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.ok(pinAlpha.className.includes("max-md:hidden"), "pin button does not yield phone room while arranging");
      await act(async () => {
        arrange.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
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

  it("notes the phone bar limit when more than two ordered entries are pinned", async () => {
    const threeEntries: RibbonEntry[] = [
      ...entries,
      {
        key: "three:gamma",
        pluginId: "three",
        contributionId: "gamma",
        label: "Gamma app",
        icon: { kind: "symbol", value: "sparkles" },
        action: "tab:gamma",
      },
    ];
    const r = await renderInDom(
      <PluginGalleryPanel
        entries={threeEntries}
        order={["one:alpha", "two:beta", "three:gamma"]}
        plugins={[]}
        pinnedKeys={new Set(["one:alpha", "two:beta", "three:gamma"])}
        onAction={() => {}}
        onTogglePin={() => {}}
      />
    );
    try {
      assert.ok(document.querySelector('[data-testid="plugin-pin-one:alpha"]'), "pin button missing without reorder controls");
      assert.equal(document.querySelector('[data-testid="plugin-gallery-arrange"]'), null, "arrange rendered without onReorder");
      const note = document.querySelector('[data-testid="plugin-bar-limit"]') as HTMLElement;
      assert.ok(note, "phone bar limit note missing");
      assert.equal(note.textContent, "The bar on the phone shows the first two. Arrange changes the order.");
      assert.ok(note.className.includes("md:hidden"), "limit note is not phone-only");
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
      assert.ok(document.querySelector('section[aria-label="All plugins"]')?.textContent?.includes("(1)"), "filtered count missing");
    } finally {
      r.unmount();
    }
  });

  it("preserves debug-enabled builtin entry behavior without removed builtin surfaces", async () => {
    const host = new PluginHost({} as never, "alpha");
    const debugBuiltins = builtinPluginsForMode(true);
    const builtinEntries = host.ribbonEntries(debugBuiltins);
    assert.equal(debugBuiltins.some((plugin) => plugin.manifest.id === "builtin.missions"), false, "removed missions builtin re-registered");
    const actions: RibbonEntry[] = [];
    const r = await renderInDom(
      <PluginGalleryPanel entries={builtinEntries} order={[]} plugins={debugBuiltins} onAction={(entry) => actions.push(entry)} />
    );
    try {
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
