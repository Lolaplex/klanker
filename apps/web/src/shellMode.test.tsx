import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PrimaryRail, type PrimaryView } from "./components/PrimaryRail.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { readShellMode, setShellMode, SHELL_MODE_STORAGE_KEY } from "./shellMode.ts";
import type { SessionRow } from "./components/KlankerList.tsx";
import type { WorkspaceRow } from "./types/klanker.ts";

const WS: WorkspaceRow[] = [{ id: "alpha", label: "Alpha" } as WorkspaceRow];

const SESSIONS: SessionRow[] = [
  {
    chatId: "chat-1",
    session: "chat-1",
    label: "First chat",
    pending: false,
    created_at: new Date().toISOString(),
    last_active: new Date().toISOString(),
  },
];

async function renderInDom(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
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
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function railProps(overrides: Record<string, unknown> = {}) {
  return {
    active: "herder" as PrimaryView,
    onSelect: () => {},
    collapsed: false,
    onToggleCollapse: () => {},
    mainClientName: "Klanker",
    onCustomizeMainClient: () => {},
    sessions: SESSIONS,
    activeSession: "chat-1",
    onSelectSession: () => {},
    onNewChat: () => {},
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
    React.createElement(
      ContextMenuProvider,
      null,
      React.createElement(PrimaryRail, props as never),
    ),
  );
}

describe("shell mode preference", () => {
  it("defaults to chat, persists orchestrator, and ignores unknown values", () => {
    localStorage.removeItem(SHELL_MODE_STORAGE_KEY);
    assert.equal(readShellMode(), "chat");

    setShellMode("orchestrator");
    assert.equal(localStorage.getItem(SHELL_MODE_STORAGE_KEY), "orchestrator");
    assert.equal(readShellMode(), "orchestrator");

    localStorage.setItem(SHELL_MODE_STORAGE_KEY, "mission-control");
    assert.equal(readShellMode(), "chat");
    localStorage.removeItem(SHELL_MODE_STORAGE_KEY);
  });
});

describe("two-mode PrimaryRail", () => {
  it("chat mode renders the mode switch and lazy chat sidebar, and clicking Orchestrator reports the mode change", async () => {
    const modes: string[] = [];
    const view = await renderRail(railProps({
      shellMode: "chat",
      onChangeShellMode: (mode: string) => modes.push(mode),
    }));
    try {
      assert.ok(document.querySelector('[data-testid="shell-mode-switch"]'), "shell mode switch missing");
      assert.equal(document.querySelector('[data-testid="shell-mode-chat"]')?.getAttribute("aria-selected"), "true");
      await until(() => document.querySelector('[data-testid="new-chat-btn"]'), "the chat sidebar");
      assert.ok(document.querySelector('[data-testid="chat-sidebar-row-chat-1"]'), "chat session row missing");
      assert.equal(document.querySelector('[data-testid="primary-rail-missions"]'), null, "orchestrator navigation rendered in chat mode");

      await click(document.querySelector('[data-testid="shell-mode-orchestrator"]') as HTMLElement);
      assert.deepEqual(modes, ["orchestrator"]);
    } finally {
      view.unmount();
    }
  });

  it("chat mode renders pinned plugin entries right above Plugins in both expanded and collapsed rail", async () => {
    const pinned = [{
      key: "builtin.meet:meet",
      pluginId: "builtin.meet",
      tabId: "meet",
      viewId: "plugin:builtin.meet:meet" as const,
      label: "Meet",
      icon: "video",
      action: "tab:meet",
    }];
    const expanded = await renderRail(railProps({
      shellMode: "chat",
      onChangeShellMode: () => {},
      pluginEntries: pinned,
    }));
    try {
      const slot = document.querySelector('[data-testid="chat-mode-plugins-slot"]') as HTMLElement;
      assert.ok(slot, "chat-mode-plugins-slot missing");
      const items = [...slot.querySelectorAll("button")].map((b) => b.getAttribute("data-testid"));
      assert.deepEqual(items, ["primary-rail-plugin-builtin.meet:meet", "primary-rail-plugins"]);
    } finally {
      expanded.unmount();
    }

    const collapsed = await renderRail(railProps({
      shellMode: "chat",
      collapsed: true,
      onChangeShellMode: () => {},
      pluginEntries: pinned,
    }));
    try {
      assert.ok(document.querySelector('[data-testid="primary-rail-plugin-builtin.meet:meet"]'), "pinned plugin missing in collapsed chat mode");
      assert.ok(document.querySelector('[data-testid="primary-rail-plugins"]'), "plugins entry missing in collapsed chat mode");
    } finally {
      collapsed.unmount();
    }
  });

  it("orchestrator mode renders Topics/Specialists with nested clickable topics and no duplicate All chats toggle", async () => {
    const opened: [string, string | undefined][] = [];
    const view = await renderRail(railProps({
      shellMode: "orchestrator",
      onChangeShellMode: () => {},
      topicMissions: [
        { mission_id: "mission-1", title: "Prepare launch", status: "active", primary_session: "topic-session", running_jobs: 2 },
        { mission_id: "mission-done", title: "Finished", status: "done", primary_session: "done-session" },
      ],
      onOpenTopicMission: (missionId: string, primarySession?: string) => opened.push([missionId, primarySession]),
    }));
    try {
      assert.ok(document.querySelector('[data-testid="shell-mode-switch"]'), "shell mode switch missing");
      assert.equal(document.querySelector('[data-testid="shell-mode-orchestrator"]')?.getAttribute("aria-selected"), "true");
      assert.ok(document.querySelector('[data-testid="primary-rail-missions"]'), "Topics navigation missing");
      assert.ok(document.querySelector('[data-testid="primary-rail-specialists"]'), "Specialists navigation missing");
      await until(() => document.querySelector('[data-testid="orchestrator-topics-list"]'), "the topics list");
      assert.equal(document.querySelector('[data-testid="topics-tab-chats"]'), null, "redundant All chats mini-toggle should be gone");
      assert.equal(document.querySelector('[data-testid="new-chat-btn"]'), null, "chat sidebar rendered in orchestrator mode");

      const topic = document.querySelector('[data-testid="topic-mission-mission-1"]') as HTMLButtonElement;
      assert.ok(topic, "active topic mission missing");
      assert.ok(topic.textContent?.includes("Prepare launch"));
      assert.equal(document.querySelector('[data-testid="topic-running-jobs-mission-1"]')?.textContent?.trim(), "2");
      assert.equal(document.querySelector('[data-testid="topic-mission-mission-done"]'), null, "inactive topic rendered");
      await click(topic);
      assert.deepEqual(opened, [["mission-1", "topic-session"]]);
    } finally {
      view.unmount();
    }
  });

  it("has search on top in both modes and plugins below the one workspace button", async () => {
    for (const shellMode of ["chat", "orchestrator"]) {
      for (const collapsed of [false, true]) {
        const calls: string[] = [];
        const view = await renderRail(railProps({
          shellMode,
          collapsed,
          onChangeShellMode: () => {},
          onOpenSearch: () => calls.push("search"),
          onNewWorkspace: () => calls.push("workspace"),
        }));
        try {
          const ids = [...document.querySelectorAll('[data-testid="primary-rail"] button')].map((b) => b.getAttribute("data-testid") || "");
          await click(document.querySelector('[data-testid="rail-search"]') as HTMLElement);
          const entries = ids.filter((id) => !id.startsWith("shell-mode"));
          assert.equal(entries[0], "rail-search");
          if (shellMode === "chat") {
            assert.deepEqual(entries.slice(-2), ["rail-new-workspace", "primary-rail-plugins"]);
            await click(document.querySelector('[data-testid="rail-new-workspace"]') as HTMLElement);
          } else {
            assert.ok(!ids.includes("rail-new-workspace"));
          }
          assert.deepEqual(calls, shellMode === "chat" ? ["search", "workspace"] : ["search"]);
        } finally {
          view.unmount();
        }
      }
    }
  });
});
