import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  OrchestratorCommandOrgan,
  type TopicMissionRow,
} from "./OrchestratorCommandOrgan.tsx";
import { ContextMenuProvider } from "./ui/ContextMenu.tsx";
import type { ChatMessage } from "../types/klanker";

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

function activeTopicRow(title: string): HTMLElement {
  const section = document.querySelector('[data-testid="orchestrator-active-topics"]') as HTMLElement;
  assert.ok(section, "active topics section missing");
  const row = Array.from(section.querySelectorAll("button")).find((button) => button.textContent?.includes(title)) as HTMLElement;
  assert.ok(row, `topic row ${title} missing`);
  return row;
}

function routedMessage(
  id: string,
  action: "create" | "attach",
  title: string,
  extra?: { workspace?: string; workspace_label?: string },
): ChatMessage {
  return {
    id,
    role: "klanker",
    content: "",
    timestamp: "2026-12-26T00:00:00Z",
    routeCard: {
      action,
      mission_id: `m-${id}`,
      mission_title: title,
      session_id: `s-${id}`,
      ...extra,
    },
  };
}

test("renders recent routed dispatches with Created topic, Attached topic and Open chat", () => {
  const messages: ChatMessage[] = [
    routedMessage("1", "create", "Build the organ"),
    routedMessage("2", "attach", "Fix sync bug"),
  ];
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages,
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /orchestrator-recent-dispatches/);
  assert.match(html, /Recent dispatches/);
  assert.match(html, /Created topic/);
  assert.match(html, /Attached topic/);
  assert.match(html, /Open chat/);
  assert.match(html, /Build the organ/);
  assert.match(html, /Fix sync bug/);
});

test("renders workspace label and passes workspace as 4th arg to onOpenRoutedSession", async () => {
  const messages: ChatMessage[] = [
    routedMessage("1", "create", "Build the organ", { workspace: "ws-alpha", workspace_label: "studio" }),
  ];
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages,
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /data-testid="route-card-workspace"/);
  assert.match(html, /studio/);

  const calls: (string | undefined)[][] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(OrchestratorCommandOrgan, {
        messages,
        topicMissions: [],
        onOpenTopicMission: noop,
        onOpenRoutedSession: (...args: (string | undefined)[]) => {
          calls.push(args);
        },
      }),
    );
  });
  const btn = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === "Open chat",
  )!;
  assert.ok(btn, "Open chat button present");
  await act(async () => {
    btn.click();
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["s-1", "m-1", "Build the organ", "ws-alpha"]);
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

test("renders Latest response truncated preview when no routeCard exists", () => {
  const longText = "a".repeat(300);
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: "hello", timestamp: "2026-12-26T00:00:00Z" },
    { id: "k1", role: "klanker", content: longText, timestamp: "2026-12-26T00:00:01Z" },
  ];
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages,
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /orchestrator-latest-reply/);
  assert.match(html, /Latest response/);
  assert.match(html, /…/);
  assert.doesNotMatch(html, new RegExp("a".repeat(250)));
});

test("renders active topics with running badge, workspace label and View all topics", () => {
  const topics: TopicMissionRow[] = Array.from({ length: 8 }, (_, i) => ({
    mission_id: `m${i}`,
    title: `Topic ${i}`,
    status: i === 0 ? "running" : "open",
    active: i < 7,
    running_jobs: i === 0 ? 3 : 0,
    running: i === 0,
    workspace_label: "studio",
  }));
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: topics,
      onOpenTopicMission: noop,
      onOpenAllTopics: noop,
    }),
  );
  assert.match(html, /orchestrator-active-topics/);
  assert.match(html, /Active topics/);
  assert.match(html, /3 running/);
  assert.match(html, /studio/);
  assert.match(html, /View all topics/);
  assert.match(html, /Topic 0/);
  // sliced to 6 rows — Topic 6/7 must not appear
  assert.doesNotMatch(html, /Topic 7</);
});

test("renders empty hint when topicMissions is empty", () => {
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /New instructions automatically create or attach to a topic\./);
  assert.doesNotMatch(html, /View all topics/);
});


test("topic right-click menu opens and dispatches every action", async () => {
  const opened: string[] = [];
  const actions: [string, { mission_id: string; title: string; workspace?: string }][] = [];
  const topic: TopicMissionRow = {
    mission_id: "m-organ-menu",
    title: "Organ menu topic",
    status: "running",
    active: true,
    workspace: "ws-alpha",
  };
  const r = await renderInDom(
    React.createElement(
      ContextMenuProvider,
      null,
      React.createElement(OrchestratorCommandOrgan, {
        messages: [],
        topicMissions: [topic],
        onOpenTopicMission: (missionId: string) => opened.push(missionId),
        onTopicAction: (action, topic) => actions.push([action, topic]),
      }),
    ),
  );
  try {
    const row = activeTopicRow("Organ menu topic");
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
    assert.deepEqual(opened, ["m-organ-menu"]);
    assert.deepEqual(actions, []);

    for (const [id, action] of [["topic-rename", "rename"], ["topic-done", "done"], ["topic-archive", "archive"]] as const) {
      menu = await openMenu();
      await click(menu.querySelector(`[data-menu-item="${id}"]`) as HTMLElement);
      assert.deepEqual(actions.at(-1), [action, { mission_id: "m-organ-menu", title: "Organ menu topic", workspace: "ws-alpha" }]);
    }
    assert.deepEqual(actions.map((entry) => entry[0]), ["rename", "done", "archive"]);
  } finally {
    r.unmount();
  }
});

test("topic right-click opens no menu without onTopicAction", async () => {
  const r = await renderInDom(
    React.createElement(
      ContextMenuProvider,
      null,
      React.createElement(OrchestratorCommandOrgan, {
        messages: [],
        topicMissions: [{ mission_id: "m-plain", title: "Plain topic", status: "running", active: true }],
        onOpenTopicMission: noop,
      }),
    ),
  );
  try {
    await rightClick(activeTopicRow("Plain topic"));
    assert.equal(document.querySelector('[data-testid="context-menu"]'), null);
  } finally {
    r.unmount();
  }
});

test("uses compact secondary list density while keeping the topics grid two columns from sm", () => {
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: baseCompactTopics,
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /class="mx-auto w-full max-w-xl space-y-3 text-\[11px\]"/);
  assert.match(html, /sm:grid-cols-2/);
  assert.match(html, /px-2 py-1 text-left/);
  assert.match(html, /text-\[10px\] text-ink-muted uppercase tracking-wide/);
});

const baseCompactTopics: TopicMissionRow[] = [
  { mission_id: "m-compact", title: "Compact topic", status: "running", active: true },
];

test("active topics fold away, show what needs a look, and stay as chosen", async () => {
  localStorage.setItem("klanker.topicsOpen", "0");
  const organ = () => (
    <ContextMenuProvider>
      <OrchestratorCommandOrgan
        messages={[]}
        topicMissions={[
          { mission_id: "m1", title: "Quiet", status: "open", active: true },
          { mission_id: "m2", title: "Stuck", status: "blocked", active: true },
        ]}
        onOpenTopicMission={noop}
      />
    </ContextMenuProvider>
  );
  const toggle = () => document.querySelector('[data-testid="orchestrator-topics-toggle"]') as HTMLElement;
  let view = await renderInDom(organ());
  try {
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    assert.ok(!document.body.textContent?.includes("Stuck"));
    assert.ok(toggle().querySelector('[data-state="waiting"]'));
    await click(toggle());
    assert.ok(document.body.textContent?.includes("Stuck"));
    view.unmount();
    view = await renderInDom(organ());
    assert.equal(toggle().getAttribute("aria-expanded"), "true");
  } finally {
    view.unmount();
    localStorage.removeItem("klanker.topicsOpen");
  }
});
