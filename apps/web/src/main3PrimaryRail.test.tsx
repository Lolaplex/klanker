import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { PrimaryRail, type PrimaryView } from "./components/PrimaryRail.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import { NavDrawer } from "./components/NavDrawer.tsx";
import { DelegationChips } from "./components/DelegationChips.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { upsertDelegationChip, type DelegationChip } from "./services/delegationChips.ts";
import type { RelayEvent, WorkspaceRow } from "./types/klanker.ts";

// MAIN-3 oracle: radical navigation refactor. Exactly one slim primary rail
// (52–56px) beneath a full-width topbar; the wide KlankerList sidebar and the
// right-edge PluginRibbon are gone as primary chrome. Secondary navigation
// lives in an on-demand drawer, mobile gets a bottom tab bar, and workspace
// switching never leaves the Herder main stream.

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount() {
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
  { id: "alpha", label: "Alpha" } as WorkspaceRow,
  { id: "beta", label: "Beta" } as WorkspaceRow,
];

function railProps(overrides: Record<string, unknown> = {}) {
  return {
    active: "herder" as PrimaryView,
    onSelect: () => {},
    onOpenDrawer: () => {},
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
  return renderInDom(
    React.createElement(ContextMenuProvider, null, React.createElement(PrimaryRail, props as never))
  );
}

describe("MAIN-3 primary rail entries", () => {
  it("renders the slim rail with Herder, Voice, Computer Use, Missions, Plugins, Specialists and the workspace footer", async () => {
    const r = await renderRail(railProps());
    try {
      const rail = document.querySelector('[data-testid="primary-rail"]');
      assert.ok(rail, "primary rail missing");
      for (const id of ["herder", "voice", "computer-use", "missions", "plugins", "specialists"]) {
        assert.ok(rail.querySelector(`[data-testid="primary-rail-${id}"]`), `rail entry ${id} missing`);
      }
      assert.ok(rail.querySelector('[data-testid="primary-rail-nav"]'), "drawer trigger missing");
      assert.ok(rail.querySelector('[data-testid="workspace-switcher-footer"]'), "workspace-context footer control missing");
    } finally {
      r.unmount();
    }
  });

  it("carries no infinity toggle, no '+ new chat' and no 'new Klanker' defaults", async () => {
    const r = await renderRail(railProps());
    try {
      const html = document.body.innerHTML;
      assert.equal(document.querySelector('[data-testid="unbounded-active-mark"]'), null, "infinity toggle mark present");
      assert.equal(document.querySelector('[data-testid="continuum-mode-toggle"]'), null, "continuum toggle present");
      assert.ok(!html.includes("+ new chat"), "'+ new chat' affordance present");
      assert.ok(!html.includes("new Klanker"), "'new Klanker' affordance present");
    } finally {
      r.unmount();
    }
  });

  it("is the only slim rail: 56px wide (w-14), hidden on mobile", async () => {
    const r = await renderRail(railProps());
    try {
      const rail = document.querySelector('[data-testid="primary-rail"]') as HTMLElement;
      assert.ok(rail.className.includes("w-14"), `rail width is not 56px: ${rail.className}`);
      assert.ok(rail.className.includes("hidden") && rail.className.includes("md:flex"), "rail must yield to the bottom tab bar on mobile");
    } finally {
      r.unmount();
    }
  });

  it("dispatches selection for every entry and marks the active one", async () => {
    const seen: string[] = [];
    const r = await renderRail(railProps({ active: "missions", onSelect: (v: string) => seen.push(v) }));
    try {
      const missions = document.querySelector('[data-testid="primary-rail-missions"]') as HTMLElement;
      assert.equal(missions.getAttribute("aria-current"), "page", "active entry not exposed to AT");
      const voice = document.querySelector('[data-testid="primary-rail-voice"]') as HTMLElement;
      await click(voice);
      assert.deepEqual(seen, ["voice"]);
    } finally {
      r.unmount();
    }
  });

  it("renders the Herder live-work dot and the active mission counter badge", async () => {
    const r = await renderRail(railProps({ herderActive: true, activeMissionCount: 3 }));
    try {
      assert.ok(document.querySelector('[data-testid="herder-active-dot"]'), "Herder live status dot missing");
      const badge = document.querySelector('[data-testid="missions-active-count"]');
      assert.ok(badge, "missions active counter missing");
      assert.equal((badge.textContent || "").trim(), "3");
    } finally {
      r.unmount();
    }
  });
});

describe("MAIN-3 mobile bottom tab bar", () => {
  it("renders the exact mobile contract: Chat, Voice, Missions and More", async () => {
    const r = await renderInDom(
      React.createElement(MobileTabBar, { active: "herder" as PrimaryView, onSelect: () => {}, onOpenDrawer: () => {} })
    );
    try {
      const bar = document.querySelector('[data-testid="mobile-tabbar"]');
      assert.ok(bar, "mobile tab bar missing");
      for (const id of ["herder", "voice", "missions", "plugins"]) {
        assert.ok(bar.querySelector(`[data-testid="mobile-tab-${id}"]`), `mobile tab ${id} missing`);
      }
      assert.equal(document.querySelector('[data-testid="mobile-tab-nav"]'), null, "separate menu tab present — More is the fourth modality tab");
      const text = bar.textContent || "";
      for (const label of ["Chat", "Voice", "Missions", "More"]) assert.ok(text.includes(label), `mobile label ${label} missing`);
      assert.ok((bar as HTMLElement).className.includes("md:hidden"), "tab bar must be mobile-only");
    } finally {
      r.unmount();
    }
  });

  it("routes every mobile tab tap to its primary surface", async () => {
    const seen: string[] = [];
    const r = await renderInDom(
      React.createElement(MobileTabBar, {
        active: "herder" as PrimaryView,
        onSelect: (v: string) => seen.push(v),
        onOpenDrawer: () => {},
      })
    );
    try {
      await click(document.querySelector('[data-testid="mobile-tab-voice"]') as HTMLElement);
      await click(document.querySelector('[data-testid="mobile-tab-missions"]') as HTMLElement);
      await click(document.querySelector('[data-testid="mobile-tab-plugins"]') as HTMLElement);
      assert.deepEqual(seen, ["voice", "missions", "plugins"]);
    } finally {
      r.unmount();
    }
  });
});

describe("MAIN-3 on-demand navigation drawer", () => {
  const listProps = {
    workspaces: WS,
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "klanker", name: "Klanker", role: "herder" }],
    sessionRowsOf: () => [],
    selWs: "alpha",
    selPersona: "klanker",
    openChatId: null,
    width: 288,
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
  } as never;

  it("renders nothing while closed — the tree is not primary chrome", async () => {
    const r = await renderInDom(
      React.createElement(ContextMenuProvider, null,
        React.createElement(NavDrawer, { open: false, onClose: () => {}, listProps }))
    );
    try {
      assert.equal(document.querySelector('[data-testid="nav-drawer"]'), null, "drawer rendered while closed");
      assert.equal(document.querySelector('[data-testid="klanker-sidebar"]'), null, "sidebar tree mounted while closed");
    } finally {
      r.unmount();
    }
  });

  it("hosts the secondary navigation tree when open and closes on demand", async () => {
    let closed = 0;
    const r = await renderInDom(
      React.createElement(ContextMenuProvider, null,
        React.createElement(NavDrawer, { open: true, onClose: () => { closed += 1; }, listProps }))
    );
    try {
      assert.ok(document.querySelector('[data-testid="nav-drawer"]'), "drawer missing");
      assert.ok(document.querySelector('[data-testid="klanker-sidebar"]'), "secondary navigation tree missing inside drawer");
      await click(document.querySelector('[data-testid="nav-drawer-close"]') as HTMLElement);
      assert.equal(closed, 1, "close button did not fire");
    } finally {
      r.unmount();
    }
  });
});

describe("MAIN-3 inline delegation chips", () => {
  const ev = (kind: string, summary = "inspect ledger"): RelayEvent => ({
    id: 1,
    kind,
    workspace: "alpha",
    ts: 10,
    payload: { mission_id: "m1", task_id: "t1", specialist: "Buchhaltung", summary },
  });

  it("folds lifecycle events into one row per delegated task", () => {
    let rows: DelegationChip[] = [];
    rows = upsertDelegationChip(rows, ev("delegation.started"));
    rows = upsertDelegationChip(rows, ev("delegation.done", "ledger inspected"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "delegation.done");
    assert.equal(rows[0].summary, "ledger inspected");
    assert.equal(rows[0].missionId, "m1");
    assert.equal(rows[0].specialist, "Buchhaltung");
  });

  it("renders compact inline rows with a one-click mission escape hatch", async () => {
    const opened: string[] = [];
    const row = upsertDelegationChip([], ev("delegation.blocked", "awaiting approval"))[0];
    const r = await renderInDom(
      React.createElement(DelegationChips, { rows: [row], onOpen: (chip: DelegationChip) => opened.push(chip.missionId) })
    );
    try {
      const chip = document.querySelector('[data-delegation-chip="t1"]') as HTMLElement;
      assert.ok(chip, "delegation chip missing");
      assert.equal(chip.getAttribute("data-delegation-kind"), "delegation.blocked");
      assert.ok((chip.textContent || "").includes("Buchhaltung"), "specialist missing");
      assert.ok((chip.textContent || "").includes("awaiting approval"), "summary missing");
      await click(chip);
      assert.deepEqual(opened, ["m1"]);
    } finally {
      r.unmount();
    }
  });
});

describe("MAIN-3 shell contract (App.tsx source)", () => {
  const app = readFileSync("src/App.tsx", "utf-8");

  it("never mounts the retired right-edge PluginRibbon", () => {
    assert.ok(!/<PluginRibbon[\s>]/.test(app), "App still renders the right plugin rail");
    assert.ok(!app.includes('from "./plugins/mounts"') || !/import\s*{[^}]*PluginRibbon/.test(app.split("\n").slice(0, 60).join("\n")), "PluginRibbon still imported by the shell");
  });

  it("never statically imports the wide KlankerList as primary chrome", () => {
    assert.ok(!/^import\s+{\s*KlankerList\s*}\s+from/m.test(app), "KlankerList is still a static shell import — the drawer must stay lazy");
    assert.ok(/import type \{[^}]*\}\s*from "\.\/components\/KlankerList"/.test(app) || !app.includes("KlankerList"), "type-only KlankerList imports are fine, value imports are not");
  });

  it("lazy-loads the drawer and every heavy primary surface", () => {
    for (const mod of ["NavDrawer", "VoicePanel", "ComputerUsePanel", "PluginGalleryPanel", "SpecialistsTab"]) {
      assert.ok(app.includes(`lazy(() => import("./components/${mod}")`), `${mod} is not React.lazy in the shell`);
    }
  });

  it("renders the full-width topbar above exactly one slim rail row", () => {
    assert.ok(app.includes('data-testid="primary-rail"') || app.includes("<PrimaryRail"), "PrimaryRail missing from shell");
    assert.ok(app.includes("<MobileTabBar"), "mobile bottom tab bar missing from shell");
    assert.ok(app.includes("flex flex-col bg-main"), "app shell is not a column — the topbar cannot span 100% width");
  });

  it("the fixed Chat tab always returns to the Herder stream surface", () => {
    const body = /const onSelectTab = \(view: string\) => \{([\s\S]*?)\s*\};/.exec(app)?.[1] || "";
    assert.ok(body.includes('view === "chat"'), "chat branch missing from tab selection");
    assert.ok(body.includes('setPrimaryView("herder")'), "selecting Chat does not restore the Herder surface");
    assert.ok(body.includes("setActivePluginTab(null)"), "selecting Chat does not leave the plugin surface");
  });

  it("workspace switching changes context only and never touches the Herder stream view", () => {
    const railHandler = /onSwitchWorkspace=\{\(ws\) => \{([\s\S]*?)\}\}/.exec(app)?.[1] || "";
    assert.ok(railHandler.includes("setSelWs(ws)"), "rail workspace control does not switch workspace context");
    assert.ok(!railHandler.includes("setActivePluginTab"), "workspace switch replaces the stream view (plugin tab reset)");
    assert.ok(!railHandler.includes("setPrimaryView"), "workspace switch leaves the Herder surface (primary view reset)");
    assert.ok(!railHandler.includes("selectChat") && !railHandler.includes("newChat"), "workspace switch force-opens a chat");
    const drawerHandler = /onSelectWorkspace: \(ws\) => \{([\s\S]*?)\},/.exec(app)?.[1] || "";
    assert.ok(!drawerHandler.includes("setActivePluginTab"), "drawer workspace switch replaces the stream view");
    assert.ok(!drawerHandler.includes("setPrimaryView"), "drawer workspace switch leaves the Herder surface");
  });

  it("wires delegation SSE rows into the stream and live counters into both rails", () => {
    assert.ok(app.includes('ev.kind.startsWith("delegation.")'), "delegation SSE branch missing");
    assert.ok(app.includes("upsertDelegationChip(rows, ev)"), "delegation events are not folded into stream chips");
    assert.ok(app.includes("delegationRows={delegationChips}"), "ChatConsole does not receive delegation rows");
    assert.ok(app.includes("onOpenDelegation={openDelegationTarget}"), "delegation escape hatch is not wired");
    assert.ok(app.includes("setMissionFocusId(row.missionId || null)"), "delegation escape hatch does not target the mission detail");
    assert.ok(app.includes("focusMissionId: missionFocusId"), "mission focus is not passed into the missions surface");
    assert.ok(app.includes("herderActive={activeMissionCount > 0}"), "Herder live status dot not wired");
    assert.ok(app.includes("activeMissionCount={activeMissionCount}"), "mission counter badge not wired");
    assert.ok(app.includes('ev.kind === "mission.updated"'), "mission.updated invalidation missing");
    assert.ok(app.includes('"mission-count"'), "curated mission count lane missing");
  });
});
