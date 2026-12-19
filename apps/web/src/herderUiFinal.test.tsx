import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { KlankerList, type ActiveMissionRow, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { SpecialistsTab } from "./components/SpecialistsTab.tsx";

// HERDER-UI-FINAL oracle: the sidebar is exactly three sections — the one
// fixed Herder entry, the Active Missions lane, and the workspace switcher.
// The legacy persona tree, continuum toggle, new-chat buttons and chat dump
// are gone for good; old sessions live behind Ctrl/⌘K Omnisearch.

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

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [{ id: "mainpc", label: "mainpc" }],
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "klanker", name: "Klanker", role: "herder" }],
    sessionRowsOf: (): SessionRow[] => [],
    selWs: "mainpc",
    selPersona: "klanker",
    openChatId: null,
    width: 260,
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
    ...overrides,
  } as never;
}

function renderList(props: Record<string, unknown>) {
  return renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, props as never)));
}

const MISSIONS: ActiveMissionRow[] = [
  { id: "job-1", title: "Refactor auth module", status: "running", ws: "mainpc" },
  { id: "job-2", title: "Nightly inbox triage", status: "waiting", ws: "mainpc" },
  { id: "job-3", title: "Finished report compile", status: "done", ws: "mainpc" },
];

describe("HERDER-UI-FINAL oracle (a): legacy chrome is gone", () => {
  it("renders no continuum toggle, no new-chat button, no persona tree, no chat dump", async () => {
    const r = await renderList(baseProps({
      personasOf: () => [
        { id: "klanker", name: "Klanker", role: "herder" },
        { id: "buchhaltung", name: "Buchhaltung", role: "finance" },
      ],
      sessionRowsOf: (): SessionRow[] => [
        { chatId: "c1", session: "s1", label: "old chat", pending: false },
      ],
    }));
    try {
      const html = r.html();
      assert.equal(document.querySelector('[data-testid="continuum-mode-toggle"]'), null, "continuum toggle still rendered");
      assert.equal(document.querySelector('[data-testid="all-chats-view"]'), null, "all-chats dump still rendered");
      assert.equal(document.querySelector('[data-sidebar-item="persona"]'), null, "persona tree rows still rendered");
      assert.equal(document.querySelector('[data-session-row]'), null, "session rows still rendered in sidebar");
      assert.ok(!html.includes("+ new chat"), "'+ new chat' affordance still rendered");
      assert.ok(!html.includes("new Klanker"), "'new Klanker' affordance still rendered");
      assert.equal(document.querySelector('[data-testid="origin-filter-pills"]'), null, "origin filter clutter still rendered");
    } finally {
      r.unmount();
    }
  });
});

describe("HERDER-UI-FINAL oracle (b): exactly three sections", () => {
  it("renders herder entry, active missions section and workspace switcher", async () => {
    const r = await renderList(baseProps({ activeMissions: MISSIONS }));
    try {
      const herder = document.querySelector('[data-testid="herder-home-entry"]') as HTMLElement;
      assert.ok(herder, "herder-home-entry missing");
      assert.ok(herder.textContent?.includes("Klanker"), "herder entry does not show the herder name");
      const section = document.querySelector('[data-testid="active-missions-section"]') as HTMLElement;
      assert.ok(section, "active-missions-section missing");
      assert.ok(section.textContent?.includes("Active Missions"), "Active Missions heading missing");
      assert.ok(document.querySelector('[data-testid="workspace-switcher-footer"]'), "workspace switcher footer missing");
      // live rows
      assert.ok(document.querySelector('[data-mission-row="job-1"]'), "running mission row missing");
      assert.ok(section.textContent?.includes("Refactor auth module"), "mission title missing");
      assert.ok(section.textContent?.includes("running"), "running status badge missing");
      // active-worker count on the herder entry (running + waiting = 2)
      const badge = document.querySelector('[data-active-count-badge="true"]') as HTMLElement;
      assert.ok(badge, "active worker count badge missing");
      assert.ok(badge.textContent?.includes("2"), `badge should count 2 active, got ${badge.textContent}`);
    } finally {
      r.unmount();
    }
  });

  it("shows the quiet empty state when no missions are active", async () => {
    const r = await renderList(baseProps({ activeMissions: [] }));
    try {
      const empty = document.querySelector('[data-testid="missions-empty"]') as HTMLElement;
      assert.ok(empty, "empty state missing");
      assert.equal(empty.textContent, "No active missions");
    } finally {
      r.unmount();
    }
  });

  it("1-click archives a done mission and the row click is the escape hatch", async () => {
    const archived: string[] = [];
    const opened: string[] = [];
    const r = await renderList(baseProps({
      activeMissions: MISSIONS,
      onArchiveMission: (id: string) => archived.push(id),
      onOpenMission: (m: ActiveMissionRow) => opened.push(m.id),
    }));
    try {
      const archiveBtn = document.querySelector('button[aria-label="Archive mission Finished report compile"]') as HTMLElement;
      assert.ok(archiveBtn, "archive button missing on done mission");
      await click(archiveBtn);
      assert.deepEqual(archived, ["job-3"]);
      const row = document.querySelector('[data-mission-row="job-1"] button') as HTMLElement;
      await click(row);
      assert.deepEqual(opened, ["job-1"]);
    } finally {
      r.unmount();
    }
  });

  it("clicking the herder entry returns to the herder main stream", async () => {
    let herderSelected = 0;
    const r = await renderList(baseProps({ onSelectHerder: () => { herderSelected += 1; } }));
    try {
      await click(document.querySelector('[data-testid="herder-home-entry"]') as HTMLElement);
      assert.equal(herderSelected, 1);
    } finally {
      r.unmount();
    }
  });

  it("hides the multi-klanker switcher with a single user klanker, shows it with several", async () => {
    const solo = await renderList(baseProps({ userKlankers: [{ id: "klanker", name: "Klanker" }] }));
    try {
      assert.equal(document.querySelector('[data-testid="herder-switcher"]'), null, "switcher must stay hidden with <= 1 user klanker");
    } finally {
      solo.unmount();
    }
    const multi = await renderList(baseProps({
      userKlankers: [
        { id: "klanker", name: "Klanker" },
        { id: "", name: "Second" },
      ],
    }));
    try {
      assert.ok(document.querySelector('[data-testid="herder-switcher"]'), "switcher missing with multiple user klankers");
    } finally {
      multi.unmount();
    }
  });
});

describe("HERDER-UI-FINAL oracle (c): workspace switch keeps the stream + topbar context", () => {
  it("workspace switcher click routes through onSelectWorkspace (context only, no stream reset prop involved)", async () => {
    const switches: string[] = [];
    const r = await renderList(baseProps({
      workspaces: [
        { id: "mainpc", label: "mainpc" },
        { id: "veadio", label: "veadio" },
      ],
      onSelectWorkspace: (ws: string) => switches.push(ws),
    }));
    try {
      const footer = document.querySelector('[data-testid="workspace-switcher-footer"]') as HTMLElement;
      assert.ok(footer, "workspace footer missing");
      const switchBtn = footer.querySelector('button[aria-label="Switch workspace"], button[aria-label*="veadio"], button') as HTMLElement;
      assert.ok(switchBtn, "no workspace switch control in footer");
      await click(switchBtn);
      // The footer either switches directly or opens a menu; a switch to
      // veadio must be reachable from the footer surface.
      const menuItem = document.querySelector('[data-workspace-id="veadio"] button, button[aria-label*="veadio"]') as HTMLElement;
      if (menuItem) await click(menuItem);
      assert.ok(switches.includes("veadio") || document.body.innerHTML.includes("veadio"), "workspace switch to veadio not reachable");
    } finally {
      r.unmount();
    }
  });

  it("Header renders the `Klanker · <workspace>` context breadcrumb", async () => {
    const { Header } = await import("./components/Header.tsx");
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: { id: "local", name: "local", kind: "local" } as never,
        selWs: "mainpc",
        workspaceLabel: "mainpc",
        selPersona: "klanker",
        personaLabel: "Klanker",
        status: null as never,
        onOpenDevices: () => {},
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        onOpenPalette: () => {},
      } as never)
    );
    try {
      const ctx = document.querySelector('[data-testid="herder-context"]') as HTMLElement;
      assert.ok(ctx, "herder context breadcrumb missing");
      assert.ok(ctx.textContent?.includes("Klanker"), "herder name missing in topbar context");
      assert.ok(ctx.textContent?.includes("·"), "`·` separator missing in topbar context");
      assert.ok(ctx.textContent?.includes("mainpc"), "workspace missing in topbar context");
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
          { id: "buchhaltung", name: "Buchhaltung", role: "finance", accepts_messages: true },
          { id: "qa", name: "QA", role: "testing", accepts_messages: false },
        ],
      } as never)
    );
    try {
      const tab = document.querySelector('[data-testid="specialists-tab"]') as HTMLElement;
      assert.ok(tab, "specialists tab missing");
      assert.ok(tab.textContent?.includes("@Buchhaltung"), "Buchhaltung specialist missing");
      assert.ok(tab.textContent?.includes("@QA"), "QA specialist missing");
      assert.ok(tab.textContent?.includes("finance"), "role chip missing");
      const liveRow = document.querySelector('[data-specialist-row="buchhaltung"]') as HTMLElement;
      assert.equal(liveRow.dataset.specialistActive, "true");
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
