import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { until } from "./testing/until.ts";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Overview, type OverviewProps } from "./components/Overview.tsx";
import type { OverviewCard, OverviewWorkspace } from "./services/overviewApi.ts";
import type { WorkspaceRow } from "./types/klanker.ts";

async function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    async update(next: React.ReactElement) {
      await act(async () => root.render(next));
    },
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

const workspaces: WorkspaceRow[] = [
  { id: "ws-one", label: "Website" },
  { id: "ws-two", label: "Steuer" },
];

function card(key: string, kind: OverviewCard["kind"], title: string, extra: Record<string, unknown> = {}): OverviewCard {
  return { key, kind, title, at: "2026-12-30T10:00:00Z", session: `ses-${key}`, ...extra } as OverviewCard;
}

function data(cards: OverviewCard[]): OverviewWorkspace[] {
  return [
    { id: "ws-one", name: "Website", cards },
    { id: "ws-two", name: "Steuer", cards: [] },
  ];
}

function props(overrides: Partial<OverviewProps> = {}, cards: OverviewCard[] = []): OverviewProps {
  return {
    workspaces,
    data: data(cards),
    openWorkspace: null,
    onOpenWorkspace: () => {},
    onOpenChat: () => {},
    onNeedsYouAction: async () => {},
    onLaterStart: async () => {},
    onLaterRemove: async () => {},
    onSetGoal: async () => {},
    onNewChat: () => {},
    ...overrides,
  };
}

test("clicking the count turns a stack to the next card", async () => {
  const rows = [
    card("work", "work", "Header kleiner", { steps: [], done: 1, total: 3, helpers: 0 }),
    card("result", "work", "Absturz behoben", { steps: [], done: 2, total: 3, helpers: 0 }),
  ];
  const view = await render(<Overview {...props({}, rows)} />);
  try {
    assert.ok(view.host.textContent?.includes("Header kleiner"));
    assert.ok(!view.host.textContent?.includes("Absturz behoben"));
    await click(view.host.querySelector('[data-testid="overview-count-ws-one"]')!);
    assert.ok(view.host.textContent?.includes("Absturz behoben"));
  } finally {
    await view.unmount();
  }
});

test("a work card with several helpers shows them as lights", async () => {
  const one = card("one", "work", "Angebote", { steps: [], done: 0, total: 0, helpers: 1 });
  const many = card("many", "work", "Angebote", { steps: [], done: 0, total: 0, helpers: 3 });
  const single = await render(<Overview {...props({}, [one])} />);
  try {
    assert.equal(single.host.querySelector(".ov-lights"), null);
  } finally { await single.unmount(); }
  const view = await render(<Overview {...props({}, [many])} />);
  try {
    await until(() => view.host.querySelector('.ov-lights [data-total="3"]'), "one light per helper");
  } finally { await view.unmount(); }
});

test("arrow keys turn a focused stack", async () => {
  const rows = [
    card("one", "answer", "Erste Antwort", { text: "Erste Antwort" }),
    card("two", "answer", "Zweite Antwort", { text: "Zweite Antwort" }),
  ];
  const view = await render(<Overview {...props({}, rows)} />);
  try {
    const stack = view.host.querySelector('[data-testid="overview-stack-ws-one"]') as HTMLElement;
    stack.focus();
    await act(async () => {
      stack.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    assert.ok(view.host.textContent?.includes("Zweite Antwort"));
  } finally {
    await view.unmount();
  }
});


test("a horizontal swipe turns the stack without opening the card", async () => {
  const opened: string[] = [];
  const rows = [
    card("one", "answer", "Erste Antwort", { text: "Erste Antwort" }),
    card("two", "answer", "Zweite Antwort", { text: "Zweite Antwort" }),
  ];
  const view = await render(<Overview {...props({ onOpenChat: (_ws, session) => opened.push(session) }, rows)} />);
  try {
    const pile = view.host.querySelector('[data-testid="overview-stack-ws-one"] .ov-pile') as HTMLElement;
    const target = view.host.querySelector('[data-testid="overview-card-one"]') as HTMLElement;
    await act(async () => {
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 180 }));
      target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 80 }));
      target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.ok(view.host.textContent?.includes("Zweite Antwort"));
    assert.deepEqual(opened, []);
    void pile;
  } finally {
    await view.unmount();
  }
});


test("arrow keys inside a waiting-card reply do not turn the stack", async () => {
  const item = {
    id: "need-keys",
    type: "question",
    title: "Welche Rechnung gilt?",
    status: "open",
    options: [],
    workspace: "ws-one",
    session: "ses-waiting-keys",
  };
  const rows = [
    card("waiting-keys", "waiting", item.title, { item }),
    card("after-keys", "answer", "Zweite Antwort", { text: "Zweite Antwort" }),
  ];
  const view = await render(<Overview {...props({}, rows)} />);
  try {
    await click(view.host.querySelector('[data-testid="overview-needsyou-answer-need-keys"]')!);
    const input = view.host.querySelector('[data-testid="overview-reply-input-need-keys"]') as HTMLElement;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    assert.ok(view.host.textContent?.includes("Welche Rechnung gilt?"));
    assert.ok(!view.host.textContent?.includes("Zweite Antwort"));
  } finally {
    await view.unmount();
  }
});

test("clicking a workspace name opens that workspace", async () => {
  const opened: (string | null)[] = [];
  const view = await render(<Overview {...props({ onOpenWorkspace: (id) => opened.push(id) })} />);
  try {
    await click(view.host.querySelector('[data-testid="overview-name-ws-one"]')!);
    assert.deepEqual(opened, ["ws-one"]);
  } finally {
    await view.unmount();
  }
});

test("an open workspace shows the deck, new chat and stack-up actions", async () => {
  const events: string[] = [];
  const rows = [card("goal", "goal", "Relaunch", { text: "Relaunch", done: 2, total: 5 })];
  const view = await render(<Overview {...props({
    openWorkspace: "ws-one",
    onOpenWorkspace: (id) => events.push(`open:${id}`),
    onNewChat: (ws) => events.push(`new:${ws}`),
  }, rows)} />);
  try {
    assert.ok(view.host.querySelector('[data-testid="overview-open-ws-one"]'));
    assert.ok(view.host.textContent?.includes("Relaunch"));
    await click(view.host.querySelector('[data-testid="overview-new-chat-ws-one"]')!);
    await click(view.host.querySelector('[data-testid="overview-stack-up-ws-one"]')!);
    assert.deepEqual(events, ["new:ws-one", "open:null"]);
  } finally {
    await view.unmount();
  }
});

test("answering a waiting card uses the needs-you reply action and note", async () => {
  const calls: unknown[][] = [];
  const item = {
    id: "need-1",
    type: "question",
    title: "Welche Rechnung gilt?",
    status: "open",
    options: ["12. März", "19. März"],
    workspace: "ws-one",
    session: "ses-waiting",
  };
  const rows = [card("waiting", "waiting", item.title, { item })];
  const view = await render(<Overview {...props({
    onNeedsYouAction: async (...args: unknown[]) => { calls.push(args); },
  }, rows)} />);
  try {
    const buttons = [...view.host.querySelectorAll("button")].filter((button) => button.textContent === "12. März");
    assert.equal(buttons.length, 1);
    await click(buttons[0]);
    assert.equal(calls.length, 1);
    assert.equal((calls[0][0] as { id: string }).id, "need-1");
    assert.equal(calls[0][1], "reply");
    assert.deepEqual(calls[0][2], { note: "12. März" });
  } finally {
    await view.unmount();
  }
});

test("a workspace without cards shows the quiet empty card", async () => {
  const view = await render(<Overview {...props()} />);
  try {
    const empty = view.host.querySelector('[data-testid="overview-empty-ws-two"]');
    assert.ok(empty);
    assert.ok(empty.textContent?.includes("Nothing open"));
    assert.equal(view.host.querySelector('[data-testid="overview-count-ws-two"]'), null);
  } finally {
    await view.unmount();
  }
});
