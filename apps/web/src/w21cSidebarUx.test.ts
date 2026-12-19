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

