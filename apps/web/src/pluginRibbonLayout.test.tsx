import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./components/Header.tsx";
import { PluginRibbon } from "./plugins/mounts.tsx";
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

describe("plugin ribbon floating/mobile layout", () => {
  it("returns null when no ribbon entries exist", async () => {
    const r = await renderInDom(
      <PluginRibbon entries={[]} order={[]} plugins={[]} onAction={() => {}} onReorder={() => {}} />
    );
    try {
      assert.equal(document.querySelector('[data-testid="plugin-ribbon"]'), null);
      assert.equal(r.host.innerHTML, "");
    } finally {
      r.unmount();
    }
  });

  it("uses floating non-layout desktop positioning and preserves click plus drag reorder", async () => {
    const actions: string[] = [];
    const reorders: string[][] = [];
    const r = await renderInDom(
      <PluginRibbon
        entries={entries}
        order={[]}
        plugins={[]}
        onAction={(entry) => actions.push(entry.key)}
        onReorder={(order) => reorders.push(order)}
      />
    );
    try {
      const ribbon = document.querySelector('[data-testid="plugin-ribbon"]') as HTMLElement;
      assert.ok(ribbon, "ribbon missing");
      const cls = ribbon.className;
      for (const needle of ["hidden md:flex", "fixed", "right-3", "top-16", "max-h-[60vh]", "bg-surface/90", "backdrop-blur-md"]) {
        assert.ok(cls.includes(needle), `floating ribbon missing ${needle}`);
      }
      assert.equal(cls.includes("w-11"), false, "ribbon must not reserve a fixed layout width");
      assert.equal(cls.includes("shrink-0"), false, "ribbon must not participate as a flex rail");
      assert.equal(cls.includes("border-l"), false, "ribbon must not render as a full-height rail");

      const first = document.querySelector('[data-ribbon-key="one:alpha"]') as HTMLButtonElement;
      const second = document.querySelector('[data-ribbon-key="two:beta"]') as HTMLButtonElement;
      assert.ok(first?.draggable, "first entry lost drag handle");
      assert.ok(second?.draggable, "second entry lost drag handle");
      assert.equal(first.title, "Alpha app");

      await act(async () => {
        first.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(actions, ["one:alpha"]);

      await act(async () => {
        first.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
        second.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(reorders, [["two:beta", "one:alpha"]]);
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
