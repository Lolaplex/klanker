import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PrimaryRail, type PrimaryView } from "./components/PrimaryRail.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import { DelegationChips } from "./components/DelegationChips.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { upsertDelegationChip, upsertJobChip, type DelegationChip } from "./services/delegationChips.ts";
import type { NavEntry } from "./plugins/host.ts";
import type { RelayEvent, WorkspaceRow } from "./types/klanker.ts";

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { unmount() { act(() => root.unmount()); host.remove(); } };
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 20));
  });
}

async function rightClick(el: Element): Promise<MouseEvent> {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 });
  await act(async () => {
    el.dispatchEvent(event);
    await new Promise((res) => setTimeout(res, 20));
  });
  return event;
}

const WS: WorkspaceRow[] = [
  { id: "alpha", label: "Alpha" } as WorkspaceRow,
  { id: "beta", label: "Beta" } as WorkspaceRow,
];

const PINNED_BOARD: NavEntry = {
  key: "ws.board:board",
  pluginId: "ws.board",
  contributionId: "board",
  label: "Board",
  icon: { kind: "symbol", value: "layout-grid" },
  action: "tab:board",
  viewId: "plugin:ws.board:board",
};

const PINNED_MINI: NavEntry = {
  key: "ws.board:mini",
  pluginId: "ws.board",
  contributionId: "mini",
  label: "Mini board",
  icon: { kind: "symbol", value: "activity" },
  action: "overlay:mini",
  viewId: "plugin:ws.board:mini",
};

function railProps(overrides: Record<string, unknown> = {}) {
  return {
    active: "overview" as PrimaryView,
    onSelect: () => {},
    mainClientName: "Jarvis",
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

describe("MAIN-3B unified primary rail", () => {
  it("renders the labeled primary rail with direct surfaces and no voice/drawer/persona navigation", async () => {
    const r = await renderRail(railProps());
    try {
      const rail = document.querySelector('[data-testid="primary-rail"]') as HTMLElement;
      assert.ok(rail, "primary rail missing");
      for (const id of ["overview", "plugins"]) {
        assert.ok(rail.querySelector(`[data-testid="primary-rail-${id}"]`), `rail entry ${id} missing`);
      }
      assert.equal(rail.querySelector('[data-testid="primary-rail-specialists"]'), null, "agents live inside the open workspace, not the rail");
      assert.equal(rail.querySelector('[data-testid="primary-rail-computer-use"]'), null, "Computer Use must not consume primary rail chrome");
      assert.equal(rail.querySelector('[data-testid="primary-rail-voice"]'), null, "voice must not be a rail surface");
      assert.equal(rail.querySelector('[data-testid="primary-rail-nav"]'), null, "drawer trigger present");
      assert.equal(rail.querySelector('[data-testid="klanker-sidebar"]'), null, "legacy KlankerList mounted in rail");
      assert.equal(rail.querySelector('[data-testid="main-client-rail-name"]'), null, "Klanker identity must stay in the topbar, not duplicate in the rail");
      assert.equal(rail.querySelector('[data-testid="main-client-rail-identity"]'), null, "Klanker identity must stay in the topbar, not duplicate in the rail");
      assert.equal(rail.querySelector('[data-testid="primary-rail-workspaces"]'), null, "workspaces page navigation removed");
      assert.equal(rail.querySelector('[data-testid="primary-rail-missions"]'), null, "topics navigation removed");
      await until(() => rail.querySelector('[data-testid="rail-new-workspace"]'), "the workspace creation action");
    } finally { r.unmount(); }
  });

  it("places Add workspace at the end of the scrolling list, not in a fixed block", async () => {
    for (const collapsed of [true, false]) {
      const r = await renderRail(railProps({ collapsed, onToggleCollapse: () => {} }));
      try {
        const rail = document.querySelector('[data-testid="primary-rail"]') as HTMLElement;
        const list = rail.querySelector('[role="list"]') as HTMLElement;
        assert.ok(list, "scrolling list missing");
        const button = await until(() => rail.querySelector('[data-testid="rail-new-workspace"]') as HTMLElement | null, "the workspace creation action");
        assert.ok(list.contains(button), `Add workspace must live inside the scrolling list (collapsed=${collapsed})`);
        assert.equal(rail.querySelector('[data-testid="rail-workspace-actions"]'), null, "rail-workspace-actions must not render without sync progress");
        assert.equal(button.closest('[data-testid="rail-workspace-actions"]'), null, "Add workspace must not sit in a fixed block");
        const chips = Array.from(list.querySelectorAll('[data-testid^="rail-ws-chip-"]'));
        if (chips.length > 0) {
          const lastChip = chips[chips.length - 1];
          assert.ok(
            (lastChip.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
            "Add workspace must come after the workspace chips",
          );
        }
      } finally { r.unmount(); }
    }
  });

  it("renders the sync pill block only while sync progress is active", async () => {
    const r = await renderRail(railProps({ collapsed: false, onToggleCollapse: () => {}, syncStatus: { phase: "syncing", total_count: 3, synced_count: 1 } }));
    try {
      const rail = document.querySelector('[data-testid="primary-rail"]') as HTMLElement;
      const block = rail.querySelector('[data-testid="rail-workspace-actions"]') as HTMLElement;
      assert.ok(block, "sync progress block missing during active sync");
      assert.equal(block.querySelector('[data-testid="rail-new-workspace"]'), null, "Add workspace must not live in the sync block");
      assert.ok(!(block.className || "").includes("border-t"), "sync block must not carry a top border");
    } finally { r.unmount(); }
  });

  it("keeps pinned plugins before Plugins in rail-secondary-entries", async () => {
    const r = await renderRail(railProps({ collapsed: false, onToggleCollapse: () => {}, pluginEntries: [PINNED_BOARD, PINNED_MINI] }));
    try {
      const block = document.querySelector('[data-testid="rail-secondary-entries"]') as HTMLElement;
      assert.ok(block, "secondary entries block missing");
      const order = Array.from(block.querySelectorAll("button")).map((button) => button.getAttribute("data-testid"));
      const pluginsIdx = order.indexOf("primary-rail-plugins");
      const boardIdx = order.indexOf("primary-rail-plugin-ws.board:board");
      const miniIdx = order.indexOf("primary-rail-plugin-ws.board:mini");
      assert.ok(boardIdx !== -1 && miniIdx !== -1 && pluginsIdx !== -1, `expected entries missing: ${order.join(",")}`);
      assert.ok(boardIdx < pluginsIdx && miniIdx < pluginsIdx, "pinned plugins must come before Plugins");
      assert.equal(pluginsIdx, order.length - 1, "Plugins must be last in rail-secondary-entries");
    } finally { r.unmount(); }
  });

  it("routes direct view selection without a tab strip or the removed topic count badge", async () => {
    const seen: string[] = [];
    const r = await renderRail(railProps({ active: "overview", onSelect: (v: string) => seen.push(v) }));
    try {
      assert.equal((document.querySelector('[data-testid="primary-rail-overview"]') as HTMLElement).getAttribute("aria-current"), "page");
      assert.equal(document.querySelector('[data-testid="herder-active-dot"]'), null, "Klanker live status dot must stay in the topbar identity");
      assert.equal(document.querySelector('[data-testid="missions-active-count"]'), null, "topic count badge removed");
      await click(document.querySelector('[data-testid="primary-rail-plugins"]') as HTMLElement);
      assert.deepEqual(seen, ["plugins"]);
      assert.equal(document.querySelector('[data-testid="plugin-tab-strip"]'), null, "VSCode-style tab strip rendered");
    } finally { r.unmount(); }
  });

  it("renders pinned plugins as labeled navigation with stable route dispatch", async () => {
    const seen: string[] = [];
    const r = await renderRail(railProps({
      active: "plugin:ws.board:board" as PrimaryView,
      onSelect: (v: string) => seen.push(v),
      pluginEntries: [PINNED_BOARD],
    }));
    try {
      const pinned = document.querySelector('[data-testid="primary-rail-plugin-ws.board:board"]') as HTMLButtonElement;
      assert.ok(pinned, "pinned rail entry missing");
      assert.equal(pinned.getAttribute("data-nav-key"), "ws.board:board");
      assert.equal(pinned.getAttribute("aria-current"), "page", "active pinned route not highlighted");
      assert.equal(pinned.getAttribute("role"), "listitem");
      assert.equal(pinned.getAttribute("aria-label"), "Board");
      await click(pinned);
      assert.deepEqual(seen, ["plugin:ws.board:board"]);
    } finally { r.unmount(); }
  });

  it("opens no one-action context menu on Overview or Plugins rail entries", async () => {
    const r = await renderRail(railProps());
    try {
      assert.equal(document.querySelector('[data-testid="primary-rail-specialists"]'), null, "agents must not reappear as a rail entry");
      for (const id of ["overview", "plugins"]) {
        const entry = document.querySelector(`[data-testid="primary-rail-${id}"]`) as HTMLElement;
        assert.ok(entry, `rail entry ${id} missing`);
        const event = await rightClick(entry);
        assert.equal(event.defaultPrevented, true, `native menu was not suppressed on ${id}`);
        assert.equal(document.querySelector('[data-testid="context-menu"]'), null, `one-action context menu opened on ${id}`);
      }
    } finally { r.unmount(); }
  });
});

describe("MAIN-3B mobile bottom navigation", () => {
  it("renders Overview, Chats and Plugins only", async () => {
    const r = await renderInDom(React.createElement(MobileTabBar, { active: "overview" as PrimaryView, onSelect: () => {} }));
    try {
      const bar = document.querySelector('[data-testid="mobile-tabbar"]') as HTMLElement;
      assert.ok(bar, "mobile tab bar missing");
      for (const id of ["overview", "chats", "plugins"]) assert.ok(bar.querySelector(`[data-testid="mobile-tab-${id}"]`), `mobile tab ${id} missing`);
      assert.equal(bar.querySelector('[data-testid="mobile-tab-specialists"]'), null, "agents live inside the open workspace, not mobile navigation");
      assert.equal(bar.querySelector('[data-testid="mobile-tab-missions"]'), null, "topics tab removed");
      assert.equal(bar.querySelector('[data-testid="mobile-tab-voice"]'), null, "voice must not be a mobile tab");
      assert.equal(bar.querySelector('[data-testid="mobile-tab-nav"]'), null, "drawer/menu tab present");
    } finally { r.unmount(); }
  });

  it("keeps mobile navigation within five slots with up to two pinned favorites", async () => {
    const seen: string[] = [];
    const r = await renderInDom(React.createElement(MobileTabBar, {
      active: "plugin:ws.board:board" as PrimaryView,
      onSelect: (v: string) => seen.push(v),
      pluginEntries: [PINNED_BOARD, PINNED_MINI],
    }));
    try {
      const bar = document.querySelector('[data-testid="mobile-tabbar"]') as HTMLElement;
      assert.equal(bar.querySelectorAll("button").length, 5, "mobile bottom bar renders the core entries plus two favorites");
      const pinned = bar.querySelector('[data-testid="mobile-tab-plugin-ws.board:board"]') as HTMLButtonElement;
      assert.ok(pinned, "first pinned favorite missing");
      assert.equal(pinned.getAttribute("data-nav-key"), "ws.board:board");
      assert.equal(pinned.getAttribute("aria-current"), "page");
      const order = Array.from(bar.querySelectorAll("button")).map((button) => button.getAttribute("data-testid"));
      assert.deepEqual(order, [
        "mobile-tab-chats",
        "mobile-tab-overview",
        "mobile-tab-plugin-ws.board:board",
        "mobile-tab-plugin-ws.board:mini",
        "mobile-tab-plugins",
      ]);
      await click(pinned);
      assert.deepEqual(seen, ["plugin:ws.board:board"]);
    } finally { r.unmount(); }
  });

  it("routes every mobile tab tap directly to its primary surface", async () => {
    const seen: string[] = [];
    const r = await renderInDom(React.createElement(MobileTabBar, { active: "overview" as PrimaryView, onSelect: (v: string) => seen.push(v) }));
    try {
      assert.equal(document.querySelector('[data-testid="mobile-tab-specialists"]'), null, "agents must not reappear as a mobile tab");
      await click(document.querySelector('[data-testid="mobile-tab-chats"]') as HTMLElement);
      await click(document.querySelector('[data-testid="mobile-tab-plugins"]') as HTMLElement);
      assert.deepEqual(seen, ["chats", "plugins"]);
    } finally { r.unmount(); }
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

  it("renders inline dispatch cards with a one-click inspect escape hatch", async () => {
    const opened: string[] = [];
    const row = upsertDelegationChip([], ev("delegation.blocked", "awaiting approval"))[0];
    const r = await renderInDom(React.createElement(DelegationChips, { rows: [row], onOpen: (chip: DelegationChip) => opened.push(chip.missionId) }));
    try {
      const chip = document.querySelector('[data-delegation-chip="t1"]') as HTMLElement;
      assert.ok(chip, "delegation chip missing");
      assert.equal(chip.getAttribute("data-delegation-kind"), "delegation.blocked");
      assert.ok(document.querySelector('[data-approve-dispatch="t1"]'), "blocked approve action missing");
      assert.ok(document.querySelector('[data-reply-dispatch="t1"]'), "blocked reply action missing");
      await click(document.querySelector('[data-inspect-dispatch="t1"]') as HTMLElement);
      assert.deepEqual(opened, ["m1"]);
    } finally { r.unmount(); }
  });

  it("does not call a helper failed that the person stopped", async () => {
    const [row] = upsertJobChip([], {
      id: 3, kind: "job.failed", workspace: "alpha", ts: 12,
      payload: { job_id: "job-2", mission_id: "m1", specialist_id: "nova", title: "build report", status: "canceled" },
    });
    const r = await renderInDom(React.createElement(DelegationChips, { rows: [row] }));
    try {
      const chip = document.querySelector('[data-delegation-chip="job-2"]') as HTMLElement;
      assert.equal(chip.querySelector(".text-red-500"), null);
    } finally { r.unmount(); }
  });

  it("folds canonical job events into live dispatch rows", async () => {
    const jobEvent: RelayEvent = {
      id: 2,
      kind: "job.progress",
      workspace: "alpha",
      ts: 11,
      payload: { job_id: "job-1", run_id: "run-1", mission_id: "m1", specialist_id: "nova", title: "build report", step_summary: "collecting evidence", status: "running" },
    };
    const rows = upsertJobChip([], jobEvent);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].jobId, "job-1");
    assert.equal(rows[0].stepSummary, "collecting evidence");
    const r = await renderInDom(React.createElement(DelegationChips, { rows }));
    try {
      const chip = document.querySelector('[data-delegation-chip="job-1"]') as HTMLElement;
      assert.ok(chip, "job dispatch card missing");
      assert.equal(chip.getAttribute("data-dispatch-status"), "running");
      assert.ok((chip.textContent || "").includes("build report"), "job title missing");
      assert.ok(document.querySelector('[data-inspect-dispatch="job-1"]'), "inspect action missing");
    } finally { r.unmount(); }
  });

  it("ignores standalone main-klanker job lifecycle events in the chat stream", () => {
    const job = (kind: string): RelayEvent => ({
      id: 3,
      kind,
      workspace: "alpha",
      ts: 12,
      payload: { job_id: "plain-turn-1", run_id: "plain-turn-1", title: "ordinary chat answer", step_summary: "answering in chat", status: "running" },
    });
    let rows: DelegationChip[] = [];
    rows = upsertJobChip(rows, job("job.started"));
    rows = upsertJobChip(rows, job("job.progress"));
    rows = upsertJobChip(rows, job("job.done"));
    assert.deepEqual(rows, []);
  });

  it("folds specialist-only job events as delegated work", () => {
    const rows = upsertJobChip([], {
      id: 4,
      kind: "job.started",
      workspace: "alpha",
      ts: 13,
      payload: { job_id: "job-specialist-only", specialist_id: "nova", title: "outsourced report", status: "running" },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].specialist, "nova");
    assert.equal(rows[0].jobId, "job-specialist-only");
  });

  it("lets job updates fold into an already tracked delegation without restating identity", () => {
    let rows = upsertDelegationChip([], ev("delegation.started"));
    rows = upsertJobChip(rows, {
      id: 5,
      kind: "job.progress",
      workspace: "alpha",
      ts: 14,
      payload: { job_id: "t1", step_summary: "specialist still working", status: "running" },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].specialist, "Buchhaltung");
    assert.equal(rows[0].missionId, "m1");
    assert.equal(rows[0].stepSummary, "specialist still working");
  });
});
