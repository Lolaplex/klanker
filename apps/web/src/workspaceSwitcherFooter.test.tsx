import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceSwitcherFooter } from "./components/WorkspaceSwitcherFooter.tsx";
import { WorkspaceSwitcherMenu } from "./components/WorkspaceSwitcherMenuContent.tsx";
import { WORKSPACE_ORDER_STORAGE_KEY } from "./lib/workspaceOrder.ts";
import type { SyncStatus, WorkspaceRow } from "./types/klanker.ts";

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

function ws(id: string, label?: string): WorkspaceRow {
  return { id, label } as WorkspaceRow;
}

function renderFooter(workspaces: WorkspaceRow[], activeWs = workspaces[0] || null) {
  return renderInDom(React.createElement(WorkspaceSwitcherFooter, {
    workspaces,
    activeWs,
    badgeOf: () => ({ kind: "local" as const, count: 0, tooltip: "" }),
    iconMode: false,
    onSwitchWorkspace: () => {},
    onNewWorkspace: () => {},
    onWorkspaceSettings: () => {},
  }));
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

async function openSwitcher() {
  const trigger = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
  assert.ok(trigger, "workspace switcher trigger missing");
  await click(trigger);
  await until(() => document.querySelector('[data-testid="workspace-switcher-list"]'), "the workspace menu");
}

function rowIds(): string[] {
  return [...document.querySelectorAll('[data-workspace-row="true"]')].map((el) => el.getAttribute("data-workspace-id") || "");
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.style.removeProperty("--klanker-workspace-switcher-width");
});

describe("WorkspaceSwitcherFooter solo-workspace chrome", () => {
  it("keeps one freshly minted local ws_<hex> workspace quiet instead of fake multi-workspace chrome", async () => {
    const rows = [{ id: "ws_0458a6092b45", label: "mainpc", sync_policy: "local" } as WorkspaceRow];
    const r = await renderFooter(rows, rows[0]);
    try {
      assert.equal(document.querySelector('button[aria-label="Switch workspace"]'), null, "generated solo local workspace rendered switcher chrome");
      assert.ok(document.querySelector('button[aria-label="Workspace menu"]'), "quiet workspace menu missing");
    } finally {
      r.unmount();
    }
  });

  it("keeps an explicitly named solo workspace on full chrome", async () => {
    const rows = [ws("alpha", "Alpha")];
    const r = await renderFooter(rows, rows[0]);
    try {
      assert.ok(document.querySelector('button[aria-label="Switch workspace"]'), "named solo workspace lost full chrome");
    } finally {
      r.unmount();
    }
  });
});

describe("WorkspaceSwitcherFooter shared menu contract", () => {
  it("renders labels/actions through the shared menu and invokes the footer switch callback", async () => {
    const rows = [ws("ws_0458a6092b45", "mainpc"), ws("beta", "Beta")];
    const switched: string[] = [];
    const r = await renderInDom(React.createElement(WorkspaceSwitcherFooter, {
      workspaces: rows,
      activeWs: rows[0],
      badgeOf: () => ({ kind: "shared" as const, count: 2, tooltip: "Shared workspace" }),
      iconMode: false,
      onSwitchWorkspace: (id) => switched.push(id),
      onNewWorkspace: () => {},
      onJoinWorkspace: () => {},
      onWorkspaceSettings: () => {},
      onWorkspaceShare: () => {},
    }));
    try {
      await openSwitcher();
      const list = document.querySelector('[data-testid="workspace-switcher-list"]');
      assert.ok(list, "shared workspace list missing");
      assert.ok(list.textContent?.includes("mainpc"), "workspace label missing");
      assert.equal(list.textContent?.includes("ws_0458a6092b45"), false, "raw workspace id rendered despite a label");
      assert.equal(document.querySelector(`[data-workspace-id="${rows[0].id}"]`)?.getAttribute("data-active"), "true", "active row state missing");
      assert.ok(document.querySelector('[aria-label="Shared workspace"]'), "shared workspace badge missing");
      for (const label of ["Workspace settings", "Share / Invite", "New workspace", "Join shared workspace"]) {
        assert.ok(document.body.textContent?.includes(label), `${label} missing`);
      }
      await click(document.querySelector('button[aria-label="Switch to workspace Beta"]') as Element);
      assert.deepEqual(switched, ["beta"]);
    } finally {
      r.unmount();
    }
  });
});

describe("WorkspaceSwitcherFooter ordering", () => {
  it("renders workspaces alphabetically by display label by default", async () => {
    const rows = [ws("sync-test"), ws("sync-testung"), ws("web-engine"), ws("ws_0458a6092b45", "mainpc")];
    const r = await renderFooter(rows, rows[0]);
    try {
      await openSwitcher();
      assert.deepEqual(rowIds(), ["ws_0458a6092b45", "sync-test", "sync-testung", "web-engine"]);
    } finally {
      r.unmount();
    }
  });

  it("drag-and-drop reorders rows, shows the sidebar accent indicator, and persists", async () => {
    const rows = [ws("alpha"), ws("beta"), ws("gamma")];
    const r = await renderFooter(rows, rows[0]);
    try {
      await openSwitcher();
      assert.deepEqual(rowIds(), ["alpha", "beta", "gamma"]);
      const alpha = document.querySelector('[data-workspace-id="alpha"]') as HTMLElement;
      const gamma = document.querySelector('[data-workspace-id="gamma"]') as HTMLElement;
      assert.ok(alpha && gamma, "workspace rows missing");
      await fireDrag("dragstart", gamma);
      await fireDrag("dragover", alpha);
      assert.ok(alpha.querySelector('[data-drop-indicator="bottom"]'), "accent insertion line missing");
      await fireDrag("drop", alpha);
      assert.deepEqual(rowIds(), ["alpha", "gamma", "beta"]);
      assert.deepEqual(JSON.parse(localStorage.getItem(WORKSPACE_ORDER_STORAGE_KEY) || "[]"), ["alpha", "gamma", "beta"]);
    } finally {
      r.unmount();
    }
  });

  it("Alt+ArrowDown and Alt+ArrowUp reorder the focused row accessibly", async () => {
    const rows = [ws("alpha"), ws("beta"), ws("gamma")];
    const r = await renderFooter(rows, rows[0]);
    try {
      await openSwitcher();
      const alpha = document.querySelector('[data-workspace-id="alpha"]') as HTMLElement;
      alpha.focus();
      assert.equal(document.activeElement, alpha, "workspace row did not receive focus");
      await act(async () => {
        alpha.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 20));
      });
      assert.deepEqual(rowIds(), ["beta", "alpha", "gamma"]);
      await act(async () => {
        alpha.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 20));
      });
      assert.deepEqual(rowIds(), ["alpha", "beta", "gamma"]);
      assert.deepEqual(JSON.parse(localStorage.getItem(WORKSPACE_ORDER_STORAGE_KEY) || "[]"), ["alpha", "beta", "gamma"]);
    } finally {
      r.unmount();
    }
  });

  it("measures the expanded footer and wires the desktop popover to that width", async () => {
    const rows = [ws("alpha"), ws("beta")];
    const r = await renderFooter(rows, rows[0]);
    try {
      const footer = document.querySelector('[data-testid="workspace-switcher-footer"]') as HTMLElement;
      assert.ok(footer, "footer missing");
      Object.defineProperty(footer, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ x: 0, y: 0, top: 0, left: 0, right: 272, bottom: 48, width: 272, height: 48, toJSON: () => ({}) }),
      });
      await openSwitcher();
      assert.equal(document.documentElement.style.getPropertyValue("--klanker-workspace-switcher-width"), "256px");
      assert.ok(footer.className.includes("px-2"), "expanded footer lost symmetrical 8px horizontal padding");
      const row = document.querySelector('[data-workspace-row="true"]') as HTMLElement;
      assert.ok(row, "popover row missing");
      let popup = row.parentElement;
      while (popup && !popup.className.includes("klanker-menu-enter")) popup = popup.parentElement;
      assert.ok(popup, "popover panel missing");
      assert.ok(popup.className.includes("w-[var(--klanker-workspace-switcher-width,15rem)]"), `width variable class missing: ${popup.className}`);
    } finally {
      r.unmount();
    }
  });

  it("clamps the measured desktop popover width to 180px", async () => {
    const rows = [ws("alpha"), ws("beta")];
    const r = await renderFooter(rows, rows[0]);
    try {
      const footer = document.querySelector('[data-testid="workspace-switcher-footer"]') as HTMLElement;
      assert.ok(footer, "footer missing");
      Object.defineProperty(footer, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ x: 0, y: 0, top: 0, left: 0, right: 176, bottom: 48, width: 176, height: 48, toJSON: () => ({}) }),
      });
      await openSwitcher();
      assert.equal(document.documentElement.style.getPropertyValue("--klanker-workspace-switcher-width"), "180px");
    } finally {
      r.unmount();
    }
  });
});

describe("WorkspaceSwitcherFooter row layout", () => {
  it("keeps the drag grip as a hover overlay instead of a permanent text gutter", async () => {
    const rows = [ws("alpha", "Alpha"), ws("beta", "Beta")];
    const r = await renderFooter(rows, rows[0]);
    try {
      await openSwitcher();
      const row = document.querySelector('[data-workspace-id="alpha"]') as HTMLElement;
      assert.ok(row, "workspace row missing");
      assert.ok(row.className.includes("pl-3.5"), `workspace row lost consistent horizontal padding: ${row.className}`);
      const grip = row.querySelector("svg.lucide-grip-vertical");
      assert.ok(grip, "grip icon missing");
      const gripWrap = grip.parentElement as HTMLElement;
      assert.ok(gripWrap.className.includes("absolute"), "grip is still part of row layout");
      assert.ok(gripWrap.className.includes("left-0.5"), "grip is not pinned to the row edge");
      assert.ok(gripWrap.className.includes("opacity-0"), "grip is visible without hover");
      assert.ok(gripWrap.className.includes("group-hover/ws:opacity-60"), "grip hover reveal missing");
      assert.equal(gripWrap.className.includes("w-3"), false, "grip wrapper still reserves layout width");
    } finally {
      r.unmount();
    }
  });
});

describe("WorkspaceSwitcherFooter sync pill placement", () => {
  it("keeps the menu progress pill in icon mode because the icon trigger has no pill", async () => {
    const rows = [ws("alpha", "Alpha"), ws("beta", "Beta")];
    const syncStatus: SyncStatus = {
      ok: true,
      phase: "syncing",
      hub_connected: true,
      synced_count: 4,
      total_count: 7,
    } as SyncStatus;
    const r = await renderInDom(React.createElement(WorkspaceSwitcherFooter, {
      workspaces: rows,
      activeWs: rows[0],
      syncStatus,
      badgeOf: () => ({ kind: "local" as const, count: 0, tooltip: "" }),
      iconMode: true,
      onSwitchWorkspace: () => {},
      onNewWorkspace: () => {},
      onWorkspaceSettings: () => {},
    }));
    try {
      await openSwitcher();
      const trigger = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
      assert.ok(trigger, "icon switcher trigger missing");
      assert.equal(trigger.querySelector('[data-testid="sync-progress-pill"]'), null, "icon trigger unexpectedly rendered a pill");
      assert.equal(document.querySelectorAll('[data-testid="sync-progress-pill"]').length, 1, "icon-mode menu lost its single progress pill");
    } finally {
      r.unmount();
    }
  });
});

describe("WorkspaceSwitcherFooter home workspace", () => {
  it("shows a crisp Home badge on the home workspace row", async () => {
    const rows = [{ ...ws("alpha", "Alpha"), is_home: true }, ws("beta", "Beta")];
    const r = await renderFooter(rows, rows[0]);
    try {
      await openSwitcher();
      const alpha = document.querySelector('[data-workspace-id="alpha"]') as HTMLElement;
      assert.ok(alpha.querySelector('[data-testid="workspace-home-badge"]'), "home badge missing");
      const beta = document.querySelector('[data-workspace-id="beta"]') as HTMLElement;
      assert.equal(beta.querySelector('[data-testid="workspace-home-badge"]'), null);
    } finally {
      r.unmount();
    }
  });
});

describe("WorkspaceSwitcherMenu mobile touch actions", () => {
  function renderMenu(touch: boolean, handlers: { onWorkspaceRename?: (id: string) => void; onWorkspaceDelete?: (id: string) => void; onWorkspaceDeletePermanently?: (id: string) => void }, activeOverrides: Partial<WorkspaceRow> = {}) {
    const rows = [ws("alpha", "Alpha"), ws("beta", "Beta")];
    const activeWs = { ...rows[0], ...activeOverrides };
    return renderInDom(React.createElement(WorkspaceSwitcherMenu, {
      workspaces: rows,
      activeWs,
      badgeOf: () => ({ kind: "local" as const, count: 0, tooltip: "" }),
      onSwitchWorkspace: () => {},
      onNewWorkspace: () => {},
      onWorkspaceSettings: () => {},
      onWorkspaceShare: () => {},
      touch,
      ...handlers,
    }));
  }

  it("renders Rename and separate Archive + Delete rows on touch and invokes callbacks", async () => {
    const renamed: string[] = [];
    const archived: string[] = [];
    const deleted: string[] = [];
    const r = await renderMenu(true, {
      onWorkspaceRename: (id) => renamed.push(id),
      onWorkspaceDelete: (id) => archived.push(id),
      onWorkspaceDeletePermanently: (id) => deleted.push(id),
    });
    try {
      const renameBtn = document.querySelector('[data-testid="mobile-ws-rename"]') as HTMLButtonElement;
      const archiveBtn = document.querySelector('[data-testid="mobile-ws-archive"]') as HTMLButtonElement;
      const deleteBtn = document.querySelector('[data-testid="mobile-ws-delete"]') as HTMLButtonElement;
      assert.ok(renameBtn, "mobile rename row missing");
      assert.ok(archiveBtn, "mobile archive button missing");
      assert.ok(deleteBtn, "mobile delete button missing");
      assert.ok(archiveBtn.textContent?.includes("Archive"), "archive label missing");
      assert.ok(deleteBtn.textContent?.includes("Delete"), "delete label missing");
      assert.equal(archiveBtn.disabled, false, "archive disabled for non-home workspace");
      assert.equal(deleteBtn.disabled, false, "delete disabled for non-home workspace");
      assert.ok(deleteBtn.className.includes("text-red-400") || deleteBtn.className.includes("text-danger"), "delete row lost danger styling");
      await click(renameBtn);
      assert.deepEqual(renamed, ["alpha"]);
      await click(archiveBtn);
      assert.deepEqual(archived, ["alpha"]);
      await click(deleteBtn);
      assert.deepEqual(deleted, ["alpha"]);
    } finally {
      r.unmount();
    }
  });

  it("disables Archive and Delete with a hint when the active workspace is Home", async () => {
    const archived: string[] = [];
    const deleted: string[] = [];
    const r = await renderMenu(true, {
      onWorkspaceRename: () => {},
      onWorkspaceDelete: (id) => archived.push(id),
      onWorkspaceDeletePermanently: (id) => deleted.push(id),
    }, { is_home: true });
    try {
      const archiveBtn = document.querySelector('[data-testid="mobile-ws-archive"]') as HTMLButtonElement;
      const deleteBtn = document.querySelector('[data-testid="mobile-ws-delete"]') as HTMLButtonElement;
      const hint = document.querySelector('[data-testid="mobile-ws-home-hint"]');
      assert.ok(archiveBtn, "mobile archive button missing for home workspace");
      assert.ok(deleteBtn, "mobile delete button missing for home workspace");
      assert.equal(archiveBtn.disabled, true, "archive not disabled for home workspace");
      assert.equal(deleteBtn.disabled, true, "delete not disabled for home workspace");
      assert.ok(hint?.textContent?.includes("Move Home to another workspace first"), "home hint missing");
      await click(archiveBtn);
      await click(deleteBtn);
      assert.deepEqual(archived, [], "archive fired despite disabled state");
      assert.deepEqual(deleted, [], "delete fired despite disabled state");
    } finally {
      r.unmount();
    }
  });

  it("does not render the mobile rows in the desktop popover", async () => {
    const r = await renderMenu(false, {
      onWorkspaceRename: () => {},
      onWorkspaceDelete: () => {},
    });
    try {
      assert.equal(document.querySelector('[data-testid="mobile-ws-rename"]'), null, "rename row leaked into desktop popover");
      assert.equal(document.querySelector('[data-testid="mobile-ws-archive"]'), null, "archive row leaked into desktop popover");
      assert.equal(document.querySelector('[data-testid="mobile-ws-delete"]'), null, "delete row leaked into desktop popover");
    } finally {
      r.unmount();
    }
  });
});
