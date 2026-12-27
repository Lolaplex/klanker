import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import {
  OrchestratorCommandOrgan,
  type TopicMissionRow,
} from "./components/OrchestratorCommandOrgan.tsx";
import {
  OrchestratorTopicsList,
  type TopicMission,
} from "./components/OrchestratorTopicsList.tsx";

const lsStore = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
      removeItem: (k: string) => void lsStore.delete(k),
      clear: () => lsStore.clear(),
    },
    configurable: true,
  });
}

const noop = () => {};

function renderEl(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function rightClick(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const baseTopics: TopicMissionRow[] = [
  { mission_id: "m-run", title: "Running topic", status: "running", active: true, running: true, workspace_label: "studio" },
  { mission_id: "m-wait", title: "Waiting topic", status: "waiting", active: true, workspace_label: "lab" },
  { mission_id: "m-idle", title: "Idle topic", status: "open", active: true, workspace_label: "lab" },
];

test("OrchestratorCommandOrgan renders per-row workspace labels", () => {
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: baseTopics,
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, />studio</);
  assert.match(html, />lab</);
});

test("OrchestratorCommandOrgan dot states: running / waiting / idle", () => {
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: baseTopics,
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /data-state="running"/);
  assert.match(html, /data-state="waiting"/);
  assert.match(html, /data-state="idle"/);
  // running dot pulses, idle must not
  assert.match(html, /data-state="running"[^>]*bg-emerald-400 animate-pulse/);
  assert.doesNotMatch(html, /data-state="idle"[^>]*animate-pulse/);
  assert.match(html, /data-state="idle"[^>]*bg-ink-muted/);
  assert.match(html, /data-state="waiting"[^>]*bg-amber-500/);
});

test("OrchestratorCommandOrgan running_jobs > 0 counts as running even without running flag", () => {
  const rows: TopicMissionRow[] = [
    { mission_id: "m-jobs", title: "Jobs topic", status: "open", active: true, running_jobs: 2 },
  ];
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: rows,
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /data-state="running"/);
});

const listTopics: TopicMission[] = [
  { mission_id: "t-run", title: "Running topic", status: "running", active: true, running: true, workspace_label: "studio" },
  { mission_id: "t-wait", title: "Waiting topic", status: "waiting", active: true, workspace_label: "lab" },
  { mission_id: "t-idle", title: "Idle topic", status: "open", active: true, workspace_label: "lab" },
];

test("OrchestratorTopicsList renders workspace label with testid", () => {
  const html = renderEl(
    React.createElement(OrchestratorTopicsList, {
      missions: listTopics,
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /data-testid="topic-workspace-t-run"/);
  assert.match(html, />studio</);
  assert.match(html, /topic-workspace-t-wait/);
  assert.match(html, /text-\[9px\] text-ink-dim/);
});

test("OrchestratorTopicsList dot states: running / waiting / idle", () => {
  const html = renderEl(
    React.createElement(OrchestratorTopicsList, {
      missions: listTopics,
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /data-state="running"/);
  assert.match(html, /data-state="waiting"/);
  assert.match(html, /data-state="idle"/);
  assert.match(html, /data-state="running"[^>]*bg-emerald-400 animate-pulse/);
  assert.match(html, /data-state="waiting"[^>]*bg-amber-500/);
  assert.match(html, /data-state="idle"[^>]*bg-ink-muted/);
  assert.doesNotMatch(html, /data-state="idle"[^>]*animate-pulse/);
});

test("OrchestratorTopicsList idle topic with no jobs never looks running", () => {
  const html = renderEl(
    React.createElement(OrchestratorTopicsList, {
      missions: [{ mission_id: "t-x", title: "Idle", status: "open", active: true, running_jobs: 0 }],
      onOpenTopicMission: noop,
    }),
  );
  assert.doesNotMatch(html, /data-state="running"/);
  assert.match(html, /data-state="idle"/);
});


test("OrchestratorTopicsList topic right-click menu opens and dispatches every action", async () => {
  const opened: (string | undefined)[][] = [];
  const actions: [string, { mission_id: string; title: string; workspace?: string }][] = [];
  const mission: TopicMission = {
    mission_id: "m-menu",
    title: "Menu topic",
    status: "running",
    active: true,
    primary_session: "s-menu",
    workspace: "ws-alpha",
  };
  const r = await renderInDom(
    React.createElement(
      ContextMenuProvider,
      null,
      React.createElement(OrchestratorTopicsList, {
        missions: [mission],
        onOpenTopicMission: (missionId: string, primarySession?: string) => opened.push([missionId, primarySession]),
        onTopicAction: (action, topic) => actions.push([action, topic]),
      }),
    ),
  );
  try {
    const row = document.querySelector('[data-testid="topic-mission-m-menu"]') as HTMLElement;
    assert.ok(row, "topic row missing");
    const openMenu = async () => {
      await rightClick(row);
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "context menu missing");
      return menu;
    };

    let menu = await openMenu();
    assert.deepEqual(
      Array.from(menu.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent),
      ["Open chat", "Rename", "Mark as done", "Archive topic"],
    );
    await click(menu.querySelector('[data-menu-item="topic-open"]') as HTMLElement);
    assert.deepEqual(opened, [["m-menu", "s-menu"]]);
    assert.deepEqual(actions, []);

    for (const [id, action] of [["topic-rename", "rename"], ["topic-done", "done"], ["topic-archive", "archive"]] as const) {
      menu = await openMenu();
      await click(menu.querySelector(`[data-menu-item="${id}"]`) as HTMLElement);
      assert.deepEqual(actions.at(-1), [action, { mission_id: "m-menu", title: "Menu topic", workspace: "ws-alpha" }]);
    }
    assert.deepEqual(actions.map((entry) => entry[0]), ["rename", "done", "archive"]);
  } finally {
    r.unmount();
  }
});

test("OrchestratorTopicsList opens no topic menu without onTopicAction", async () => {
  const r = await renderInDom(
    React.createElement(
      ContextMenuProvider,
      null,
      React.createElement(OrchestratorTopicsList, {
        missions: [{ mission_id: "m-plain", title: "Plain topic", status: "running", active: true }],
        onOpenTopicMission: noop,
      }),
    ),
  );
  try {
    const row = document.querySelector('[data-testid="topic-mission-m-plain"]') as HTMLElement;
    assert.ok(row, "topic row missing");
    await rightClick(row);
    assert.equal(document.querySelector('[data-testid="context-menu"]'), null);
  } finally {
    r.unmount();
  }
});
