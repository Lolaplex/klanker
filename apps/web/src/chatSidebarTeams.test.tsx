import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { ChatSidebarView } from "./components/ChatSidebarView.tsx";
import type { SessionRow } from "./components/KlankerList.ts";
import type { WorkspaceRow } from "./types/klanker.ts";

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

function session(id: string, label: string, lastActive: string, team?: string): SessionRow {
  return { session: id, chatId: id, label, last_active: lastActive, created_at: lastActive, team } as unknown as SessionRow;
}

function ws(id: string, label: string): WorkspaceRow {
  return { id, label } as unknown as WorkspaceRow;
}

const now = new Date().toISOString();

function sidebarProps(overrides: Record<string, unknown> = {}) {
  return {
    sessions: [],
    activeSession: "",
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

describe("chat sidebar teams", () => {
  it("opens the workspace plus menu and calls the chosen action with the workspace id", async () => {
    const newChats: string[] = [];
    const teamChats: string[] = [];
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha"), ws("beta", "Beta")],
      activeWsId: "alpha",
      sessionsByWorkspace: { alpha: [], beta: [] },
      onNewChatInWorkspace: (id: string) => newChats.push(id),
      onNewTeamInWorkspace: (id: string) => teamChats.push(id),
    });
    try {
      await click(document.querySelector('[data-testid="ws-section-new-chat-beta"]'));
      assert.ok(document.querySelector('[data-testid="context-menu"]'), "context menu missing");
      assert.ok(document.querySelector('[data-menu-item="new-chat"]'), "new chat choice missing");
      assert.ok(document.querySelector('[data-menu-item="new-team-chat"]'), "new team chat choice missing");

      await click(document.querySelector('[data-menu-item="new-chat"]'));
      assert.deepEqual(newChats, ["beta"]);
      assert.deepEqual(teamChats, []);

      await click(document.querySelector('[data-testid="ws-section-new-chat-beta"]'));
      await click(document.querySelector('[data-menu-item="new-team-chat"]'));
      assert.deepEqual(newChats, ["beta"]);
      assert.deepEqual(teamChats, ["beta"]);
    } finally {
      view.unmount();
    }
  });

  it("calls the top team action for the active workspace", async () => {
    const teamChats: string[] = [];
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha")],
      activeWsId: "alpha",
      onNewTeamInWorkspace: (id: string) => teamChats.push(id),
    });
    try {
      await click(document.querySelector('[data-testid="new-team-btn"]'));
      assert.deepEqual(teamChats, ["alpha"]);
    } finally {
      view.unmount();
    }
  });

  it("shows two figures for a row carrying an inline team manifest", async () => {
    const row = session("chat-team", "Team chat", now, '{"members":["nora","ben"],"lead":"nora"}');
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha")],
      activeWsId: "alpha",
      sessions: [row],
    });
    try {
      const rowEl = document.querySelector('[data-testid="chat-sidebar-row-chat-team"]');
      const faces = rowEl?.querySelector('[data-testid="team-faces"]');
      assert.ok(faces, "team faces missing");
      assert.equal(faces?.querySelectorAll("[data-avatar-box]").length, 2);
    } finally {
      view.unmount();
    }
  });

  it("resolves a saved team id over personasByWorkspace", async () => {
    const row = session("chat-saved-team", "Saved team chat", now, "team-saved");
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha")],
      activeWsId: "alpha",
      sessions: [row],
      personasByWorkspace: {
        alpha: [{ id: "team-saved", team: { members: ["nora", "ben", "mia"], lead: "nora" } }],
      },
    });
    try {
      const faces = document
        .querySelector('[data-testid="chat-sidebar-row-chat-saved-team"]')
        ?.querySelector('[data-testid="team-faces"]');
      assert.ok(faces, "saved team faces missing");
      assert.equal(faces?.querySelectorAll("[data-avatar-box]").length, 3);
    } finally {
      view.unmount();
    }
  });

  it("shows no team faces on an ordinary row", async () => {
    const row = session("chat-plain", "Plain chat", now);
    const view = await renderSidebar({
      workspaces: [ws("alpha", "Alpha")],
      activeWsId: "alpha",
      sessions: [row],
    });
    try {
      const rowEl = document.querySelector('[data-testid="chat-sidebar-row-chat-plain"]');
      assert.equal(rowEl?.querySelector('[data-testid="team-faces"]'), null);
    } finally {
      view.unmount();
    }
  });
});
