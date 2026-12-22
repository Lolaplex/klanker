import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { readFileSync } from "node:fs";
import { PrimaryRail, type PrimaryView } from "./components/PrimaryRail.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { SpecialistsTab } from "./components/SpecialistsTab.tsx";
import type { WorkspaceRow } from "./types/klanker.ts";

// MAIN-3B oracle: primary chrome is one labeled rail on desktop and the
// Chat/Missions/Specialists/More bottom bar on mobile. The Main Klanker is
// singular and customizable; legacy drawer, persona tree, plugin tab strip
// and voice-as-tab navigation are gone for good.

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

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

const WS: WorkspaceRow[] = [
  { id: "mainpc", label: "mainpc" } as WorkspaceRow,
  { id: "veadio", label: "veadio" } as WorkspaceRow,
];

function railProps(overrides: Record<string, unknown> = {}) {
  return {
    active: "herder" as PrimaryView,
    onSelect: () => {},
    mainClientName: "Klanker",
    mainClientAvatar: "",
    onCustomizeMainClient: () => {},
    workspaces: WS,
    activeWs: WS[0],
    badgeOf: () => ({ kind: "local" as const, count: 0, tooltip: "" }),
    onSwitchWorkspace: () => {},
    onNewWorkspace: () => {},
    onWorkspaceSettings: () => {},
    ...overrides,
  };
}

function renderRail(props: Record<string, unknown>) {
  return renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(PrimaryRail, props as never)));
}

describe("HERDER-UI-FINAL oracle (a): MAIN-3B legacy chrome is gone", () => {
  it("renders no drawer trigger, persona tree, chat dump, plugin tab strip or voice navigation", async () => {
    const r = await renderRail(railProps());
    try {
      const html = r.html();
      assert.equal(document.querySelector('[data-testid="continuum-mode-toggle"]'), null, "continuum toggle still rendered");
      assert.equal(document.querySelector('[data-testid="all-chats-view"]'), null, "all-chats dump still rendered");
      assert.equal(document.querySelector('[data-sidebar-item="persona"]'), null, "persona tree rows still rendered");
      assert.equal(document.querySelector('[data-session-row]'), null, "session rows still rendered in primary navigation");
      assert.equal(document.querySelector('[data-testid="plugin-tab-strip"]'), null, "VSCode-style plugin tab strip rendered");
      assert.equal(document.querySelector('[data-testid="primary-rail-voice"]'), null, "voice surfaced as primary navigation");
      assert.ok(!html.includes("+ new chat"), "'+ new chat' affordance still rendered");
      assert.ok(!html.includes("new Klanker"), "'new Klanker' affordance still rendered");
      assert.equal(document.querySelector('[data-testid="herder-switcher"]'), null, "multi-herder switcher contradicts the singular Main Klanker");

      const app = readFileSync("src/App.tsx", "utf-8");
      assert.ok(!app.includes("<NavDrawer"), "App still renders the legacy drawer");
      assert.ok(!app.includes("<KlankerList"), "App still renders the legacy sidebar tree");
      assert.ok(!app.includes("<PluginTabStrip"), "App still renders the legacy plugin tab strip");
    } finally {
      r.unmount();
    }
  });
});

describe("HERDER-UI-FINAL oracle (b): rail and mobile bottom bar are the primary navigation", () => {
  it("renders direct surfaces, mission count and workspace footer without duplicate identity chrome", async () => {
    const r = await renderRail(railProps({ herderActive: true, activeMissionCount: 2 }));
    try {
      const rail = document.querySelector('[data-testid="primary-rail"]') as HTMLElement;
      assert.ok(rail, "primary rail missing");
      assert.equal(rail.querySelector('[data-testid="main-client-rail-name"]'), null, "duplicate Klanker name rendered in the rail");
      assert.equal(rail.querySelector('[data-testid="main-client-rail-identity"]'), null, "duplicate Klanker identity rendered in the rail");
      assert.equal(rail.querySelector('[data-testid="herder-active-dot"]'), null, "background-work status dot must stay in the topbar identity");
      for (const id of ["herder", "missions", "specialists", "plugins"]) {
        assert.ok(rail.querySelector(`[data-testid="primary-rail-${id}"]`), `rail entry ${id} missing`);
      }
      assert.ok((rail.querySelector('[data-testid="primary-rail-herder"]')?.textContent || "").includes("Chat"), "Chat nav label missing");
      assert.equal(rail.querySelector('[data-testid="primary-rail-computer-use"]'), null, "Computer Use must not consume primary rail chrome");
      assert.equal((rail.querySelector('[data-testid="missions-active-count"]')?.textContent || "").trim(), "2");
      assert.ok(rail.querySelector('[data-testid="workspace-switcher-footer"]'), "workspace switcher footer missing");
    } finally {
      r.unmount();
    }
  });

  it("clicking rail entries routes directly to primary surfaces", async () => {
    const selected: string[] = [];
    const r = await renderRail(railProps({ onSelect: (view: string) => selected.push(view) }));
    try {
      for (const id of ["herder", "missions", "specialists", "plugins"]) {
        await click(document.querySelector(`[data-testid="primary-rail-${id}"]`) as HTMLElement);
      }
      assert.deepEqual(selected, ["herder", "missions", "specialists", "plugins"]);
    } finally {
      r.unmount();
    }
  });

  it("mobile bottom navigation exposes exactly Chat, Missions, Specialists and More", async () => {
    const selected: string[] = [];
    const r = await renderInDom(React.createElement(MobileTabBar, { active: "herder" as PrimaryView, onSelect: (view: string) => selected.push(view), activeMissionCount: 2 }));
    try {
      const bar = document.querySelector('[data-testid="mobile-tabbar"]') as HTMLElement;
      assert.ok(bar, "mobile bottom bar missing");
      const text = bar.textContent || "";
      for (const label of ["Chat", "Missions", "Specialists", "More"]) assert.ok(text.includes(label), `${label} tab missing`);
      for (const id of ["herder", "missions", "specialists", "plugins"]) assert.ok(bar.querySelector(`[data-testid="mobile-tab-${id}"]`), `${id} tab hook missing`);
      assert.equal(bar.querySelector('[data-testid="mobile-tab-plugins"]')?.getAttribute("aria-label"), "More", "mobile plugin inventory tab is not labelled More");
      assert.equal(bar.querySelector('[data-testid="mobile-tab-voice"]'), null, "voice must stay an overlay, never a tab");
      assert.equal((bar.querySelector('[data-testid="mobile-missions-active-count"]')?.textContent || "").trim(), "2");
      await click(bar.querySelector('[data-testid="mobile-tab-missions"]') as HTMLElement);
      assert.deepEqual(selected, ["missions"]);
    } finally {
      r.unmount();
    }
  });
});

describe("HERDER-UI-FINAL oracle (c): workspace switch keeps the stream + topbar context", () => {
  it("workspace switcher click routes through onSwitchWorkspace without touching primary-view state", async () => {
    const switches: string[] = [];
    const r = await renderRail(railProps({ onSwitchWorkspace: (ws: string) => switches.push(ws) }));
    try {
      await click(document.querySelector('button[aria-label="Switch workspace"]') as HTMLElement);
      const item = document.querySelector('button[aria-label="Switch to workspace veadio"]') as HTMLElement;
      assert.ok(item, "veadio workspace row missing");
      await click(item);
      assert.deepEqual(switches, ["veadio"]);

      const app = readFileSync("src/App.tsx", "utf-8");
      const body = /onSwitchWorkspace: \(ws: string\) => \{([\s\S]*?)\n    \},/.exec(app)?.[1] || "";
      assert.ok(body.includes("setSelWs(ws)"), "workspace switch does not alter workspace context");
      assert.ok(!body.includes("setPrimaryView"), "workspace switch resets the primary surface");
      assert.ok(!body.includes("selectChat") && !body.includes("newChat"), "workspace switch force-opens a chat");
    } finally {
      r.unmount();
    }
  });

  it("Header renders Klanker identity left and passive workspace context", async () => {
    const { Header } = await import("./components/Header.tsx");
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: { id: "local", name: "local", kind: "local" } as never,
        selWs: "mainpc",
        workspaceLabel: "mainpc",
        mainClientName: "Klanker",
        mainClientActive: true,
        status: null as never,
        onOpenDevices: () => {},
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
      } as never)
    );
    try {
      assert.ok(document.querySelector('[data-testid="topbar-identity-slot"]'), "desktop topbar identity slot missing");
      assert.equal((document.querySelector('[data-testid="klanker-identity-name"]')?.textContent || "").trim(), "Klanker");
      assert.ok(document.querySelector('[data-testid="main-client-topbar-identity"]'), "mobile Klanker identity entry missing");
      assert.ok(document.querySelector('[data-testid="herder-active-dot"]'), "background-work status dot missing from topbar identity");
      const ctx = document.querySelector('[data-testid="workspace-context-label"]') as HTMLElement;
      assert.ok(ctx, "passive workspace context missing");
      assert.ok(ctx.textContent?.includes("mainpc"), "workspace missing in passive context");
      assert.equal(document.querySelector('[data-testid="topbar-context-pill"]'), null, "legacy topbar context pill resurrected");
      assert.equal(document.querySelector('[data-testid="workspace-context-pill"]'), null, "legacy workspace switch pill resurrected");
    } finally {
      r.unmount();
    }
  });
});

describe("HERDER-UI-FINAL oracle (d): specialists surface", () => {
  it("SpecialistsTab renders the roster with role, status badge and active toggle", async () => {
    const r = await renderInDom(
      React.createElement(SpecialistsTab, {
        workspace: "mainpc",
        specialists: [
          { id: "buchhaltung", name: "Buchhaltung", role: "finance", accepts_messages: true, capabilities: ["ledger", "invoice"] },
          { id: "qa", name: "QA", role: "testing", accepts_messages: false },
        ],
        jobs: [
          { id: "job-1", status: "running", prompt: "reconcile ledger", specialist_id: "buchhaltung", step_summary: "reconciling ledger" },
        ],
      } as never)
    );
    try {
      const tab = document.querySelector('[data-testid="specialists-tab"]') as HTMLElement;
      assert.ok(tab, "specialists tab missing");
      assert.ok(tab.textContent?.includes("Buchhaltung"), "Buchhaltung specialist missing");
      assert.ok(tab.textContent?.includes("QA"), "QA specialist missing");
      assert.ok(!tab.textContent?.includes("@Buchhaltung"), "Buchhaltung specialist keeps @ prefix");
      assert.ok(!tab.textContent?.includes("@QA"), "QA specialist keeps @ prefix");
      assert.ok(tab.textContent?.includes("finance"), "role chip missing");
      const liveRow = document.querySelector('[data-specialist-row="buchhaltung"]') as HTMLElement;
      assert.equal(liveRow.dataset.specialistActive, "true");
      assert.ok(document.querySelector('[data-specialist-avatar="buchhaltung"] [data-state]'), "animated specialist activity avatar missing");
      assert.ok(document.querySelector('[data-specialist-job="buchhaltung"]'), "active specialist job pill missing");
      assert.ok((document.querySelector('[data-specialist-capabilities="buchhaltung"]')?.textContent || "").includes("ledger"), "capability pill missing");
      const offRow = document.querySelector('[data-specialist-row="qa"]') as HTMLElement;
      assert.equal(offRow.dataset.specialistActive, "false");
      assert.ok(document.querySelector('[data-testid="new-specialist-btn"]'), "new specialist creation button missing");
    } finally {
      r.unmount();
    }
  });

  it("specialist toggle round-trips through the callback and creation delegates", async () => {
    const toggles: [string, boolean][] = [];
    let created = 0;
    const r = await renderInDom(
      React.createElement(SpecialistsTab, {
        workspace: "mainpc",
        specialists: [{ id: "qa", name: "QA", accepts_messages: false }],
        onToggleSpecialist: (id: string, active: boolean) => { toggles.push([id, active]); },
        onNewSpecialist: () => { created += 1; },
      } as never)
    );
    try {
      await click(document.querySelector('[data-specialist-toggle="qa"]') as HTMLElement);
      assert.deepEqual(toggles, [["qa", true]]);
      await click(document.querySelector('[data-testid="new-specialist-btn"]') as HTMLElement);
      assert.equal(created, 1);
    } finally {
      r.unmount();
    }
  });

  it("PowerComposer mention rows badge personas as specialists", async () => {
    // Pure contract probe: the mention row renders `specialist` for persona
    // kinds so specialists are never hidden behind the Herder persona.
    const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("./components/PowerComposer.tsx", import.meta.url), "utf8"));
    assert.ok(src.includes('"specialist"'), "composer never renders the specialist badge");
    assert.ok(src.includes('data-mention-kind'), "composer mention rows lost their kind hook");
  });
});
