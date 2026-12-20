import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./components/Header.tsx";
import { PluginGalleryPanel } from "./components/PluginGalleryPanel.tsx";
import { readFileSync } from "node:fs";
import type { RibbonEntry } from "./plugins/host.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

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

async function flush(ms = 40) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

// MAIN-3: the docked right-edge PluginRibbon is retired — the plugin list
// now lives in the rail's Plugins surface (PluginGalleryPanel). These tests
// pin the replacement contract plus the unchanged mobile overflow sheet.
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

  it("lists entries with labels, highlights active keys, and dispatches the entry action", async () => {
    const actions: string[] = [];
    const r = await renderInDom(
      <PluginGalleryPanel
        entries={entries}
        order={[]}
        plugins={[]}
        activeKeys={new Set(["one:alpha"])}
        onAction={(entry) => actions.push(entry.key)}
      />
    );
    try {
      const list = document.querySelector('[data-testid="plugin-gallery-list"]') as HTMLElement;
      assert.ok(list, "gallery list missing");
      const first = document.querySelector('[data-testid="plugin-gallery-one:alpha"]') as HTMLButtonElement;
      const second = document.querySelector('[data-testid="plugin-gallery-two:beta"]') as HTMLButtonElement;
      assert.ok(first.textContent?.includes("Alpha app"), "first entry label missing");
      assert.ok(second.textContent?.includes("Beta app"), "second entry label missing");
      assert.equal(first.getAttribute("aria-pressed"), "true", "active entry not highlighted");
      assert.notEqual(second.getAttribute("aria-pressed"), "true", "inactive entry incorrectly highlighted");
      assert.ok(second.textContent?.includes("overlay"), "overlay kind not surfaced");
      await act(async () => {
        first.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(actions, ["one:alpha"]);
    } finally {
      r.unmount();
    }
  });

  it("renders Apps & Plugins in the mobile overflow sheet and dispatches the entry action", async () => {
    const actions: RibbonEntry[] = [];
    const r = await renderInDom(
      <Header
        activeInstance={inst}
        selWs="alpha"
        onOpenSettings={() => {}}
        onOpenWorkspace={() => {}}
        onOpenNav={() => {}}
        onOpenPalette={() => {}}
        onToggleWorkbench={() => {}}
        pluginEntries={[{ entry: entries[0] }]}
        onPluginAction={(entry) => actions.push(entry)}
      />
    );
    try {
      const trigger = document.querySelector('button[aria-label="More actions"]') as HTMLButtonElement;
      assert.ok(trigger, "mobile overflow trigger missing");
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      await flush();

      const section = document.querySelector('[data-testid="mobile-plugin-section"]') as HTMLElement;
      assert.ok(section, "Apps & Plugins section missing");
      assert.ok(section.textContent?.includes("Apps & Plugins"), "section title missing");
      const row = document.querySelector('[data-testid="mobile-plugin-one:alpha"]') as HTMLButtonElement;
      assert.ok(row, "plugin row missing");
      assert.ok(row.className.includes("min-h-[44px]"), "plugin row is not touch-sized");
      assert.ok(row.textContent?.includes("Alpha app"), "plugin label missing");

      await act(async () => {
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      await flush();
      assert.deepEqual(actions.map((entry) => entry.key), ["one:alpha"]);
    } finally {
      r.unmount();
    }
  });
});
