import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { ChatSidebarView } from "./components/ChatSidebarView.tsx";
import type { SessionRow } from "./components/KlankerList.ts";
import type { WorkspaceRow } from "./types/klanker.ts";
import type { WsBadge } from "./wsTree.ts";

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    root,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element | null) {
  assert.ok(el, "click target missing");
  await act(async () => {
    (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function session(id: string, label: string, lastActive: string): SessionRow {
  return { session: id, chatId: id, label, last_active: lastActive, created_at: lastActive } as unknown as SessionRow;
}

function ws(id: string, label: string): WorkspaceRow {
  return { id, label } as unknown as WorkspaceRow;
}

const now = new Date().toISOString();

function sidebarProps(overrides: Record<string, unknown> = {}) {
  return {
    sessions: [session("chat-1", "First chat", now)],
    activeSession: "chat-1",
    onSelectSession: () => {},
    onNewChat: () => {},
    ...overrides,
  };
}

function renderSidebar(props: Record<string, unknown>) {
  return renderInDom(
    <ContextMenuProvider>
      {React.createElement(ChatSidebarView, sidebarProps(props) as never)}
    </ContextMenuProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("fluid workspace sidebar", () => {
  it("solo workspace renders no ws-section elements and keeps the flat chat list", async () => {
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha")],
      activeWsId: "alpha",
    });
    try {
      assert.equal(document.querySelector('[data-testid^="ws-section-"]'), null, "ws-section rendered for solo workspace");
      assert.ok(document.querySelector('[data-testid="chat-sidebar-row-chat-1"]'), "flat chat row missing");
      assert.ok(document.querySelector('[data-testid="new-chat-btn"]'), "new chat button missing");
    } finally {
      view.unmount();
    }
  });

  it("loads the chats of a workspace that is still open from last time", async () => {
    window.localStorage.setItem("klanker.sidebar.expanded_ws", JSON.stringify(["alpha", "beta"]));
    const expands: string[] = [];
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha"), ws("beta", "Beta")],
      activeWsId: "alpha",
      sessions: [session("chat-a1", "Alpha chat", now)],
      sessionsByWorkspace: { alpha: [session("chat-a1", "Alpha chat", now)] },
      onExpandWorkspace: (id: string) => expands.push(id),
    });
    try {
      assert.deepEqual(expands, ["beta"]);
      const body = document.querySelector('[data-testid="ws-section-body-beta"]') as HTMLElement;
      assert.equal(body.textContent, "", "it is not known yet whether there are chats");
    } finally {
      view.unmount();
    }
  });

  it("multiple workspaces render ordered collapsible sections with badges and callbacks", async () => {
    const switches: string[] = [];
    const expands: string[] = [];
    const selects: [string, string][] = [];
    const newChats: string[] = [];
    const menus: string[] = [];
    const sharedBadge: WsBadge = { kind: "shared", count: 3, tooltip: "Shared with 3" };
    const noneBadge: WsBadge = { kind: "none", count: 0, tooltip: "" };
    const view = await renderSidebar({
      workspaces: [ws("beta", "Beta"), ws("alpha", "Alpha")],
      activeWsId: "alpha",
      activeSession: "chat-a1",
      sessions: [session("chat-a1", "Alpha chat", now)],
      sessionsByWorkspace: {
        alpha: [session("chat-a1", "Alpha chat", now)],
        beta: [session("chat-b1", "Beta chat", now)],
      },
      badgeOf: (row: WorkspaceRow) => (row.id === "beta" ? sharedBadge : noneBadge),
      onSwitchWorkspace: (id: string) => switches.push(id),
      onExpandWorkspace: (id: string) => expands.push(id),
      onSelectWorkspaceSession: (id: string, row: SessionRow) => selects.push([id, row.session]),
      onNewChatInWorkspace: (id: string) => newChats.push(id),
      onWorkspaceMenu: (_e: React.MouseEvent, row: WorkspaceRow) => menus.push(row.id),
    });
    try {
      // Ordered sections: alphabetical by label.
      const sections = [...document.querySelectorAll('[data-testid^="ws-section-"]')]
        .map((el) => el.getAttribute("data-testid"))
        .filter((id) => id && !id.includes("toggle") && !id.includes("body") && !id.includes("new-chat") && !id.includes("settings"));
      assert.deepEqual(sections, ["ws-section-alpha", "ws-section-beta"]);

      // Shared badge visible on beta.
      const betaSection = document.querySelector('[data-testid="ws-section-beta"]') as HTMLElement;
      assert.ok(betaSection.querySelector('[data-sync-badge="shared"]'), "shared badge missing");
      assert.equal(betaSection.querySelector('[data-sync-badge="shared"]')?.textContent?.includes("3"), true, "shared count missing");

      // Active workspace expanded by default, inactive collapsed.
      assert.ok(document.querySelector('[data-testid="ws-section-body-alpha"]'), "active ws body missing");
      assert.equal(document.querySelector('[data-testid="ws-section-body-beta"]'), null, "inactive ws body should start collapsed");
      assert.equal(
        document.querySelector('[data-testid="ws-section-toggle-alpha"]')?.getAttribute("aria-expanded"),
        "true",
      );

      // Clicking the inactive workspace expands it and fires switch/expand.
      await click(document.querySelector('[data-testid="ws-section-toggle-beta"]'));
      assert.deepEqual(switches, ["beta"]);
      assert.deepEqual(expands, ["beta"]);
      assert.ok(document.querySelector('[data-testid="ws-section-body-beta"]'), "beta body did not expand");

      // Clicking a chat inside another workspace fires onSelectWorkspaceSession.
      await click(document.querySelector('[data-testid="chat-sidebar-row-chat-b1"]'));
      assert.deepEqual(selects, [["beta", "chat-b1"]]);

      // Hover "+" button fires onNewChatInWorkspace.
      await click(document.querySelector('[data-testid="ws-section-new-chat-beta"]'));
      assert.deepEqual(newChats, ["beta"]);

      // Contextmenu on the header fires onWorkspaceMenu.
      const header = betaSection.querySelector("div.group") as HTMLElement;
      assert.ok(header, "ws header container missing");
      await act(async () => {
        header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      assert.deepEqual(menus, ["beta"]);

      // Flat time-group headers are absent in multi-workspace mode.
      assert.equal(document.querySelector('[data-testid="chat-sidebar-empty"]'), null);
    } finally {
      view.unmount();
    }
  });
});

describe("chat attention states", () => {
  it("marks rows and folded workspace headers by the most urgent state", async () => {
    const rowsAlpha = [
      session("chat-a1", "Needs answer", now),
      session("chat-a2", "Busy chat", now),
    ];
    const rowsBeta = [session("chat-b1", "Finished chat", now)];
    const stateOf = (wsId: string, row: SessionRow) => {
      if (wsId === "alpha" && row.session === "chat-a1") return "needs_you" as const;
      if (wsId === "alpha" && row.session === "chat-a2") return "working" as const;
      if (wsId === "beta" && row.session === "chat-b1") return "done" as const;
      return "idle" as const;
    };
    const view = await renderSidebar({
      workspaces: [ws("beta", "Beta"), ws("alpha", "Alpha")],
      activeWsId: "alpha",
      activeSession: "",
      sessions: rowsAlpha,
      sessionsByWorkspace: { alpha: rowsAlpha, beta: rowsBeta },
      stateOf,
    });
    try {
      const rowNeeds = document.querySelector('[data-testid="chat-sidebar-row-chat-a1"]');
      const rowWorking = document.querySelector('[data-testid="chat-sidebar-row-chat-a2"]');
      assert.ok(rowNeeds?.querySelector('[aria-label="Needs you"]'), "needs_you row mark missing");
      assert.ok(rowWorking?.querySelector('[aria-label="Working"]'), "working row mark missing");

      await click(document.querySelector('[data-testid="ws-section-toggle-beta"]'));
      const rowDone = document.querySelector('[data-testid="chat-sidebar-row-chat-b1"]');
      assert.ok(rowDone?.querySelector('[aria-label="Done, not read yet"]'), "done row mark missing");

      const alphaHeader = document.querySelector('[data-testid="ws-section-alpha"]')?.firstElementChild;
      const betaHeader = document.querySelector('[data-testid="ws-section-beta"]')?.firstElementChild;
      assert.ok(alphaHeader?.querySelector('[aria-label="Needs you"]'), "workspace needs_you mark missing");
      assert.ok(betaHeader?.querySelector('[aria-label="Done, not read yet"]'), "folded workspace done mark missing");
    } finally {
      view.unmount();
    }
  });
});
