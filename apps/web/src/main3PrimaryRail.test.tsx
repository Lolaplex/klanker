import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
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
    active: "herder" as PrimaryView,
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
  it("renders exactly one labeled rail with direct surfaces and no voice/drawer/persona navigation", async () => {
    const r = await renderRail(railProps());
    try {
      const rail = document.querySelector('[data-testid="primary-rail"]') as HTMLElement;
      assert.ok(rail, "primary rail missing");
      for (const id of ["herder", "missions", "specialists", "plugins"]) {
        assert.ok(rail.querySelector(`[data-testid="primary-rail-${id}"]`), `rail entry ${id} missing`);
      }
      assert.ok((rail.querySelector('[data-testid="primary-rail-herder"]')?.textContent || "").includes("Chat"), "Chat nav label missing");
      assert.equal(rail.querySelector('[data-testid="primary-rail-computer-use"]'), null, "Computer Use must not consume primary rail chrome");
      assert.equal(rail.querySelector('[data-testid="primary-rail-voice"]'), null, "voice must not be a rail surface");
      assert.equal(rail.querySelector('[data-testid="primary-rail-nav"]'), null, "drawer trigger present");
      assert.equal(rail.querySelector('[data-testid="klanker-sidebar"]'), null, "legacy KlankerList mounted in rail");
      assert.equal(rail.querySelector('[data-testid="main-client-rail-name"]'), null, "Klanker identity must stay in the topbar, not duplicate in the rail");
      assert.equal(rail.querySelector('[data-testid="main-client-rail-identity"]'), null, "Klanker identity must stay in the topbar, not duplicate in the rail");
      assert.ok(rail.querySelector('[data-testid="workspace-switcher-footer"]'), "workspace-context footer control missing");
      assert.equal(rail.style.width, "224px", "expanded rail width missing");
      assert.equal(rail.style.minWidth, "224px", "expanded rail min width missing");
      assert.ok(rail.className.includes("hidden") && rail.className.includes("md:flex"), "rail must yield to bottom navigation on mobile");
    } finally { r.unmount(); }
  });

  it("routes direct view selection without a tab strip and keeps the mission count badge", async () => {
    const seen: string[] = [];
    const r = await renderRail(railProps({ active: "missions", onSelect: (v: string) => seen.push(v), activeMissionCount: 3 }));
    try {
      assert.equal((document.querySelector('[data-testid="primary-rail-missions"]') as HTMLElement).getAttribute("aria-current"), "page");
      assert.equal(document.querySelector('[data-testid="herder-active-dot"]'), null, "Klanker live status dot must stay in the topbar identity");
      assert.equal((document.querySelector('[data-testid="missions-active-count"]')?.textContent || "").trim(), "3");
      await click(document.querySelector('[data-testid="primary-rail-specialists"]') as HTMLElement);
      assert.deepEqual(seen, ["specialists"]);
      assert.equal(document.querySelector('[data-testid="plugin-tab-strip"]'), null, "VSCode-style tab strip rendered");
    } finally { r.unmount(); }
  });

  it("renders pinned plugins between core surfaces and the Plugins manager with stable route dispatch", async () => {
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
      const order = Array.from(document.querySelectorAll('[data-testid="primary-rail"] [role="listitem"]'))
        .map((el) => el.getAttribute("data-testid"));
      assert.deepEqual(order, [
        "primary-rail-herder",
        "primary-rail-missions",
        "primary-rail-specialists",
        "primary-rail-plugin-ws.board:board",
        "primary-rail-plugins",
      ]);
      await click(pinned);
      assert.deepEqual(seen, ["plugin:ws.board:board"]);
    } finally { r.unmount(); }
  });

  it("opens no one-action context menu on Chat, Missions, Specialists or Plugins rail entries", async () => {
    const r = await renderRail(railProps());
    try {
      for (const id of ["herder", "missions", "specialists", "plugins"]) {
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
  it("renders Chat, Missions, Specialists and More only", async () => {
    const r = await renderInDom(React.createElement(MobileTabBar, { active: "herder" as PrimaryView, onSelect: () => {} }));
    try {
      const bar = document.querySelector('[data-testid="mobile-tabbar"]') as HTMLElement;
      assert.ok(bar, "mobile tab bar missing");
      for (const id of ["herder", "missions", "specialists", "plugins"]) assert.ok(bar.querySelector(`[data-testid="mobile-tab-${id}"]`), `mobile tab ${id} missing`);
      assert.equal(bar.querySelector('[data-testid="mobile-tab-voice"]'), null, "voice must not be a mobile tab");
      assert.equal(bar.querySelector('[data-testid="mobile-tab-nav"]'), null, "drawer/menu tab present");
      const text = bar.textContent || "";
      for (const label of ["Chat", "Missions", "Specialists", "More"]) assert.ok(text.includes(label), `mobile label ${label} missing`);
      assert.equal(bar.querySelector('[data-testid="mobile-tab-plugins"]')?.getAttribute("aria-label"), "More", "mobile plugins destination is not truthfully labelled More");
      assert.ok(bar.className.includes("md:hidden"), "tab bar must be mobile-only");
    } finally { r.unmount(); }
  });

  it("keeps mobile navigation to five slots with at most one pinned favorite", async () => {
    const seen: string[] = [];
    const r = await renderInDom(React.createElement(MobileTabBar, {
      active: "plugin:ws.board:board" as PrimaryView,
      onSelect: (v: string) => seen.push(v),
      pluginEntries: [PINNED_BOARD, PINNED_MINI],
    }));
    try {
      const bar = document.querySelector('[data-testid="mobile-tabbar"]') as HTMLElement;
      assert.equal(bar.querySelectorAll("button").length, 5, "mobile bottom bar must stay within five slots");
      assert.ok(bar.className.includes("overflow-hidden"), "mobile bottom bar must never horizontally scroll");
      const pinned = bar.querySelector('[data-testid="mobile-tab-plugin-ws.board:board"]') as HTMLButtonElement;
      assert.ok(pinned, "first pinned favorite missing");
      assert.equal(pinned.getAttribute("data-nav-key"), "ws.board:board");
      assert.equal(pinned.getAttribute("aria-current"), "page");
      assert.equal(bar.querySelector('[data-testid="mobile-tab-plugin-ws.board:mini"]'), null, "second pinned plugin crowded the finite mobile bar");
      const order = Array.from(bar.querySelectorAll("button")).map((button) => button.getAttribute("data-testid"));
      assert.deepEqual(order, [
        "mobile-tab-herder",
        "mobile-tab-missions",
        "mobile-tab-specialists",
        "mobile-tab-plugin-ws.board:board",
        "mobile-tab-plugins",
      ]);
      await click(pinned);
      assert.deepEqual(seen, ["plugin:ws.board:board"]);
    } finally { r.unmount(); }
  });

  it("routes every mobile tab tap directly to its primary surface", async () => {
    const seen: string[] = [];
    const r = await renderInDom(React.createElement(MobileTabBar, { active: "herder" as PrimaryView, onSelect: (v: string) => seen.push(v) }));
    try {
      await click(document.querySelector('[data-testid="mobile-tab-missions"]') as HTMLElement);
      await click(document.querySelector('[data-testid="mobile-tab-specialists"]') as HTMLElement);
      await click(document.querySelector('[data-testid="mobile-tab-plugins"]') as HTMLElement);
      assert.deepEqual(seen, ["missions", "specialists", "plugins"]);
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

describe("MAIN-3C shell contract (App.tsx source)", () => {
  const app = readFileSync("src/App.tsx", "utf-8");

  it("has no legacy double navigation or equal-rank persona tree in primary chrome", () => {
    assert.ok(!app.includes("<NavDrawer"), "App still renders the legacy drawer");
    assert.ok(!/import\s*\{[^}]*NavDrawer/.test(app), "NavDrawer still imported by the shell");
    assert.ok(!app.includes("<KlankerList"), "KlankerList still rendered by the shell");
    assert.ok(!app.includes("onSelectPersona:"), "equal-rank persona switcher still wired in primary navigation");
    assert.ok(!app.includes("onNewPersona:"), "persona management leaked into primary navigation");
  });

  it("has no VSCode-style plugin tab strip and routes rail selections directly", () => {
    assert.ok(!app.includes("<PluginTabStrip"), "VSCode-style tab strip still rendered");
    assert.ok(!/import\s*\{[^}]*PluginTabStrip/.test(app), "PluginTabStrip still imported");
    assert.ok(!app.includes("const onSelectTab"), "tab-strip selection logic still present");
    assert.ok(app.includes("const selectPrimaryView"), "direct primary-view selection missing");
    assert.ok(app.includes("openMissionsTab();"), "missions does not route directly to its main surface");
  });

  it("treats voice as a lazy overlay and never as a primary view", () => {
    assert.ok(!app.includes('primaryView === "voice"'), "voice still has a primary surface branch");
    assert.ok(app.includes('const LiveVoiceOverlay = lazy(() => import("./components/LiveVoiceOverlay"))'), "voice overlay is not lazy");
    assert.ok(app.includes("<LiveVoiceOverlay"), "voice overlay not rendered");
    assert.ok(app.includes("onOpenLiveVoice={() => setLiveVoiceOpen(true)}"), "live-voice entry point missing");
  });

  it("uses one attention bell and keeps developer surfaces behind the debug gate", () => {
    assert.ok(app.includes("<AttentionCenter"), "unified AttentionCenter not mounted in header chrome");
    assert.equal(app.includes("<NeedsYouPanel"), false, "split NeedsYou bell still mounted");
    assert.equal(app.includes("<NotificationCenter"), false, "split notification bell still mounted");
    assert.ok(app.includes('localStorage.getItem("klanker.debug") === "1"') || readFileSync("src/plugins/usePlugins.ts", "utf-8").includes('localStorage.getItem("klanker.debug") === "1"'), "debug localStorage gate missing");
    assert.ok(app.includes('primaryView === "computer-use" && shellDebugMode'), "Computer Use surface is not debug-gated");
    assert.ok(app.includes("onOpenSurface={shellDebugMode ? selectPrimaryView : undefined}"), "mobile Computer Use escape hatch is not debug-gated");
  });

  it("feeds pinned plugin entries into desktop rail, mobile bar and gallery controls", () => {
    assert.ok(app.includes("loadPinnedPlugins"), "pinned plugin state is not loaded");
    assert.ok(app.includes("savePinnedPlugins"), "pinned plugin state is not persisted");
    assert.ok(app.includes("saveRibbonOrder"), "shared plugin ordering is not persisted");
    assert.equal((app.match(/pluginEntries=\{pinnedPluginEntries\}/g) || []).length, 2, "pinned entries must feed both rail and mobile bar");
    assert.ok(app.includes("pinnedKeys={pinnedPluginKeySet}"), "gallery does not receive pinned state");
    assert.ok(app.includes("onTogglePin={togglePluginPin}"), "gallery pin control is not wired");
    assert.ok(app.includes("onReorder={reorderPluginEntry}"), "gallery reorder control is not wired");
  });

  it("loads, displays and lazily personalizes the singular Klanker", () => {
    assert.ok(app.includes("api.getMainClient(activeInstance)"), "main-client profile is not loaded");
    assert.ok(app.includes('const PersonaEditorModal = lazy(() => import("./components/PersonaEditorModal")'), "authentic Klanker customizer is not lazy");
    assert.ok(app.includes('workspace="__user__"'), "Klanker customizer does not use the user plane");
    assert.ok(app.includes('persona="main_client"'), "Klanker customizer does not edit the singular main client");
    assert.ok(app.includes("mainClient={mainClient}"), "Klanker customizer profile not wired");
    assert.ok(app.includes("mainClientName={mainClient.name}"), "Klanker name not wired");
    assert.ok(app.includes("mainClientAvatar={mainClient.avatar}"), "Klanker avatar not wired");
    assert.ok(app.includes("speakerName={mainClient.name"), "composer/chat speaker does not use Klanker name");
  });

  it("uses the shared SurfaceShell across Missions, Specialists and Plugins", () => {
    for (const path of [
      "src/components/missions/MissionsOverview.tsx",
      "src/components/missions/MissionDetail.tsx",
      "src/components/SpecialistsTab.tsx",
      "src/components/PluginGalleryPanel.tsx",
    ]) {
      const src = readFileSync(path, "utf-8");
      assert.ok(src.includes("SurfaceShell"), `${path} does not use the shared SurfaceShell`);
      assert.ok(src.includes("<SurfaceShell"), `${path} does not render the shared SurfaceShell frame`);
    }
  });

  it("keeps the mobile More inventory canonical and free of first-class surface duplicates", () => {
    const gallery = readFileSync("src/components/PluginGalleryPanel.tsx", "utf-8");
    assert.ok(gallery.includes('"(min-width: 768px)"'), "responsive More/Plugins media query missing");
    assert.ok(gallery.includes('isDesktop ? "Plugins" : "More"'), "truthful responsive surface title missing");
    assert.ok(gallery.includes('label={tr("Surfaces")}'), "mobile Surfaces section missing");
    assert.ok(gallery.includes('label={tr("Installed plugins")}'), "installed-plugin inventory section missing");
    assert.ok(!gallery.includes("plugin-gallery-open-specialists"), "duplicate Specialists shortcut still rendered");
    const builtins = readFileSync("src/plugins/builtin.ts", "utf-8");
    const missionsBlock = /id: "builtin\.missions"[\s\S]*?row: \{ id: "builtin\.meet"/.exec(builtins)?.[0] || "";
    assert.ok(missionsBlock.includes("sidebarDefault: false"), "builtin Missions is not excluded from plugin inventory");
  });

  it("workspace switching changes context only and never replaces the stream view", () => {
    const body = /onSwitchWorkspace: \(ws: string\) => \{([\s\S]*?)\n    \},/.exec(app)?.[1] || "";
    assert.ok(body.includes("setSelWs(ws)"), "workspace control does not switch workspace context");
    assert.ok(!body.includes("setActivePluginTab"), "workspace switch resets the stream view");
    assert.ok(!body.includes("setPrimaryView"), "workspace switch leaves the current primary surface");
    assert.ok(!body.includes("selectChat") && !body.includes("newChat"), "workspace switch force-opens a chat");
  });

  it("enqueues rapid follow-ups and lazy-loads inline dispatch cards", () => {
    assert.ok(app.includes("queue_if_busy: true"), "turn posts do not opt into the soft busy queue");
    assert.ok(app.includes("upsertJobChip"), "canonical job SSE events are not folded into dispatch cards");
    assert.ok(app.includes("onCancelDelegation={cancelDelegationTarget}"), "dispatch cancel action is not wired");
    const chat = readFileSync("src/components/ChatConsole.tsx", "utf-8");
    assert.ok(chat.includes('React.lazy(() => import("./DelegationChips")'), "dispatch cards are not lazy-loaded");
  });
});
