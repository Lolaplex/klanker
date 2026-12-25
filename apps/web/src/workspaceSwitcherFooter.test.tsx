import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceSwitcherFooter } from "./components/WorkspaceSwitcherFooter.tsx";
import { WORKSPACE_ORDER_STORAGE_KEY } from "./lib/workspaceOrder.ts";
import type { WorkspaceRow } from "./types/klanker.ts";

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
      assert.equal(document.documentElement.style.getPropertyValue("--klanker-workspace-switcher-width"), "272px");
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
