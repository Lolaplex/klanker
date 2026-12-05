import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import {
  applyOrder,
  defaultSidebarPrefs,
  dropEdge,
  loadSidebarPrefs,
  reorderIds,
  saveSidebarPrefs,
  sortByMode,
} from "./sidebarPrefs.ts";

// Wave 21C oracle (klanker#171): Omnus-style sidebar UX — last-chatted
// default sort for Klankers and chats, drag & drop custom ordering with
// auto-flip, All Chats flat view with Klanker badges, and the sidebar
// background right-click menu.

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

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [{ id: "alpha", label: "Alpha" }],
    wsHostsOf: () => undefined,
    personasOf: () => [
      { id: "nova", name: "Nova", role: "coder" },
      { id: "rex", name: "Rex", role: "reviewer" },
    ],
    sessionRowsOf: (): SessionRow[] => [],
    selWs: "alpha",
    selPersona: "nova",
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

const prefsKey = "klanker.sidebar.prefs.v1.alpha";

async function contextmenu(el: Element, x = 40, y = 40) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

async function fireDrag(type: string, el: Element) {
  await act(async () => {
    el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 20));
  });
}

function personaRow(id: string): HTMLElement {
  const el = document.querySelector(`[data-sidebar-item="persona"][data-persona-id="${id}"]`) as HTMLElement;
  assert.ok(el, `persona row ${id} missing`);
  return el;
}

beforeEach(() => {
  localStorage.clear();
});

describe("sidebarPrefs pure helpers", () => {
  it("sorts by last activity descending in last_active mode with A–Z tiebreak", () => {
    const items = [
      { id: "old", ts: 100, label: "Zed" },
      { id: "new", ts: 300, label: "Anna" },
      { id: "mid", ts: 200, label: "Mike" },
    ];
    const out = sortByMode(items, "last_active", [], (i) => i.id, (i) => i.ts, (i) => i.label);
    assert.deepEqual(out.map((i) => i.id), ["new", "mid", "old"]);
  });

  it("sorts A–Z in name mode regardless of activity", () => {
    const items = [
      { id: "a", ts: 300, label: "Zulu" },
      { id: "b", ts: 100, label: "Alpha" },
    ];
    const out = sortByMode(items, "name", [], (i) => i.id, (i) => i.ts, (i) => i.label);
    assert.deepEqual(out.map((i) => i.id), ["b", "a"]);
  });

  it("custom mode follows the saved order and never drops unlisted items", () => {
    const items = [
      { id: "x", ts: 1, label: "X" },
      { id: "y", ts: 2, label: "Y" },
      { id: "z", ts: 3, label: "Z" },
    ];
    const out = applyOrder(items, ["z", "x"], (i) => i.id, (i) => i.ts, (i) => i.label);
    assert.deepEqual(out.map((i) => i.id), ["z", "x", "y"]);
  });

  it("reorderIds inserts before/after the target edge and keeps hidden ids", () => {
    assert.deepEqual(reorderIds(["a", "b", "c"], "a", "c", "bottom", []), ["b", "c", "a"]);
    assert.deepEqual(reorderIds(["a", "b", "c"], "c", "a", "top", []), ["c", "a", "b"]);
    assert.deepEqual(reorderIds(["a", "b"], "a", "b", "bottom", ["hidden"]), ["b", "a", "hidden"]);
  });

  it("dropEdge splits on the vertical midpoint", () => {
    assert.equal(dropEdge(5, { top: 0, height: 20 }), "top");
    assert.equal(dropEdge(15, { top: 0, height: 20 }), "bottom");
  });

  it("persists and reloads per-workspace prefs with safe defaults", () => {
    assert.deepEqual(loadSidebarPrefs("alpha"), defaultSidebarPrefs());
    saveSidebarPrefs("alpha", { view: "flat", sort: "custom", personaOrder: ["b"], chatOrder: ["c1"] });
    assert.deepEqual(loadSidebarPrefs("alpha"), { view: "flat", sort: "custom", personaOrder: ["b"], chatOrder: ["c1"] });
    assert.deepEqual(loadSidebarPrefs("beta"), defaultSidebarPrefs(), "prefs leak across workspaces");
    localStorage.setItem(prefsKey, "{broken json");
    assert.deepEqual(loadSidebarPrefs("alpha"), defaultSidebarPrefs());
  });
});

describe("KlankerList W21C ordering", () => {
  const sessionsByPersona: Record<string, SessionRow[]> = {
    nova: [
      { chatId: "c-n1", session: "ses-n1", label: "nova old thread", pending: false, last_active: "2024-01-01T10:00:00Z" },
      { chatId: "c-n2", session: "ses-n2", label: "nova recent thread", pending: false, last_active: "2024-03-01T10:00:00Z" },
    ],
    rex: [
      { chatId: "c-r1", session: "ses-r1", label: "rex newest thread", pending: false, last_active: "2024-06-01T10:00:00Z" },
    ],
  };
  const rowsProps = () =>
    baseProps({
      sessionRowsOf: (_ws: string, persona: string) => sessionsByPersona[persona] || [],
    });

  it("orders Klankers by last chatted by default, not alphabetically", async () => {
    const r = await renderList(rowsProps());
    try {
      // Nova sorts before Rex alphabetically, but Rex chatted more recently.
      const rows = [...document.querySelectorAll('[data-sidebar-item="persona"]')];
      assert.ok(rows.length >= 2, "persona rows missing");
      const ids = rows.map((el) => el.getAttribute("data-persona-id"));
      assert.deepEqual(ids.slice(0, 2), ["rex", "nova"], `default order must be last-active desc, got ${ids}`);
    } finally {
      r.unmount();
    }
  });

  it("orders Klankers A–Z in name mode", async () => {
    saveSidebarPrefs("alpha", { ...defaultSidebarPrefs(), sort: "name" });
    const r = await renderList(rowsProps());
    try {
      const ids = [...document.querySelectorAll('[data-sidebar-item="persona"]')].map((el) => el.getAttribute("data-persona-id"));
      assert.deepEqual(ids.slice(0, 2), ["nova", "rex"]);
    } finally {
      r.unmount();
    }
  });

  it("drag & drop reorders Klankers, flips sort to custom and persists", async () => {
    const r = await renderList(rowsProps());
    try {
      // Default order is [rex, nova]; drag nova onto rex bottom edge -> [nova? no:
      // nova removed, inserted after rex bottom] => [rex, nova]... use rex onto nova bottom instead.
      const rows = [...document.querySelectorAll('[data-sidebar-item="persona"]')] as HTMLElement[];
      const rexRow = rows.find((el) => el.getAttribute("data-persona-id") === "rex")!;
      const novaRow = rows.find((el) => el.getAttribute("data-persona-id") === "nova")!;
      // jsdom rects are all zeros -> clientY 0 is not < 0 -> bottom edge.
      await fireDrag("dragstart", rexRow);
      await fireDrag("dragover", novaRow);
      await fireDrag("drop", novaRow);
      const saved = loadSidebarPrefs("alpha");
      assert.equal(saved.sort, "custom", "drop must flip sort mode to custom");
      assert.deepEqual(saved.personaOrder.slice(0, 2), ["nova", "rex"], `unexpected custom order ${saved.personaOrder}`);
      const ids = [...document.querySelectorAll('[data-sidebar-item="persona"]')].map((el) => el.getAttribute("data-persona-id"));
      assert.deepEqual(ids.slice(0, 2), ["nova", "rex"], "rendered order did not follow the drop");
    } finally {
      r.unmount();
    }
  });
});

describe("KlankerList All Chats flat view", () => {
  const shared: SessionRow[] = [
    { chatId: "c-shared", session: "ses-shared", label: "joint review", pending: false, last_active: "2024-06-01T10:00:00Z" },
  ];
  const flatProps = () =>
    baseProps({
      sessionRowsOf: (_ws: string, persona: string) => {
        if (persona === "nova") return [{ chatId: "c-n1", session: "ses-n1", label: "nova solo", pending: false, last_active: "2024-05-01T10:00:00Z" }, ...shared];
        if (persona === "rex") return shared;
        return [];
      },
    });

  it("lists chats flat with single- and multi-Klanker badges, deduped", async () => {
    saveSidebarPrefs("alpha", { ...defaultSidebarPrefs(), view: "flat" });
    const r = await renderList(flatProps());
    try {
      const flat = document.querySelector('[data-testid="all-chats-view"]');
      assert.ok(flat, "flat view container missing");
      const chatRows = [...flat!.querySelectorAll('[data-flat-chat="true"]')];
      assert.equal(chatRows.length, 2, "shared session must dedupe to one row");
      // last_active desc: shared (Jun) before nova solo (May)
      const labels = chatRows.map((el) => el.textContent || "");
      assert.ok(labels[0].includes("joint review"), `first row should be the most recent chat, got ${labels[0]}`);
      const badges = chatRows[0].querySelectorAll("[data-klanker-badge]");
      assert.equal(badges.length, 2, "multi-Klanker chat needs both badges");
      const badgeText = chatRows[0].textContent || "";
      assert.ok(badgeText.includes("Nova") && badgeText.includes("Rex"), "badge names missing");
      const soloBadges = chatRows[1].querySelectorAll("[data-klanker-badge]");
      assert.equal(soloBadges.length, 1, "single-Klanker chat renders exactly one badge");
      assert.ok(!badgeText.toLowerCase().includes("persona"), "UI copy must never say persona");
    } finally {
      r.unmount();
    }
  });
});

describe("KlankerList sidebar background context menu", () => {
  it("opens on empty sidebar space with view, sort and quick actions", async () => {
    const r = await renderList(baseProps());
    try {
      const space = document.querySelector('[data-sidebar-emptyspace="true"]') as HTMLElement;
      assert.ok(space, "fill-height empty space missing");
      await contextmenu(space);
      const text = document.body.textContent || "";
      for (const label of ["Grouped by Klanker", "All Chats", "Last chatted", "Custom (drag order)", "Name (A–Z)", "+ New Klanker", "+ New Chat", "Collapse all"]) {
        assert.ok(text.includes(label), `menu item '${label}' missing`);
      }
      // active defaults checkmarked: Grouped by Klanker + Last chatted
      const checks = document.querySelectorAll('[data-testid="menu-check"]');
      assert.equal(checks.length, 2, `expected exactly 2 active checkmarks, got ${checks.length}`);
    } finally {
      r.unmount();
    }
  });

  it("never hijacks Klanker row context menus", async () => {
    const r = await renderList(baseProps());
    try {
      const row = personaRow("nova");
      await contextmenu(row);
      const text = document.body.textContent || "";
      assert.ok(!text.includes("Custom (drag order)"), "background sort menu leaked onto a Klanker row");
      assert.ok(!text.includes("Collapse all"), "background quick actions leaked onto a Klanker row");
    } finally {
      r.unmount();
    }
  });

  it("switching to All Chats via the menu persists the view per workspace", async () => {
    const r = await renderList(baseProps());
    try {
      const space = document.querySelector('[data-sidebar-emptyspace="true"]') as HTMLElement;
      await contextmenu(space);
      const item = [...document.querySelectorAll('[role="menuitem"], button')].find((el) => el.textContent?.includes("All Chats")) as HTMLElement;
      assert.ok(item, "All Chats menu item missing");
      await click(item);
      assert.equal(loadSidebarPrefs("alpha").view, "flat", "view not persisted");
    } finally {
      r.unmount();
    }
  });

  it("selecting Name (A–Z) persists the sort mode", async () => {
    const r = await renderList(baseProps());
    try {
      const space = document.querySelector('[data-sidebar-emptyspace="true"]') as HTMLElement;
      await contextmenu(space);
      const item = [...document.querySelectorAll("button")].find((el) => el.textContent?.includes("Name (A–Z)")) as HTMLElement;
      assert.ok(item, "Name sort menu item missing");
      await click(item);
      assert.equal(loadSidebarPrefs("alpha").sort, "name", "sort mode not persisted");
    } finally {
      r.unmount();
    }
  });
});
