import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { eventsToMessages, mergeMessages } from "./chatSync.ts";
import { MessageBubble } from "./components/ChatConsole.tsx";
import { groupEventsByTurn } from "./components/ToolTimeline.tsx";
import { useAutoRestart } from "./lib/connectionState.ts";
import type { KlankerInstance, SessionEvent } from "./types/klanker.ts";

const row = (type: string, sec: number, metadata: Record<string, unknown>): SessionEvent =>
  ({ type, ts: `2026-01-01T00:00:0${sec}Z`, event_id: `e${sec}`, metadata }) as unknown as SessionEvent;
const wait = (ms: number) => act(async () => new Promise((res) => setTimeout(res, ms)));

async function mount(node: React.ReactElement) {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, render: (next: React.ReactElement) => act(async () => root.render(next)), unmount: () => act(() => root.unmount()) };
}

describe("interrupted turns", () => {
  const events = [
    row("message", 1, { role: "user", content: "go" }),
    row("tool_call", 2, { tool: "x" }),
    row("message", 3, { role: "assistant", content: "half\n\n[interrupted]", interrupted: "stopped" }),
    row("message", 4, { role: "user", content: "[resume] Klanker restarted." }),
    row("message", 5, { role: "assistant", content: "[interrupted]", interrupted: "restart" }),
  ];

  it("keeps the partial answer and its tool calls after a reload", async () => {
    const messages = mergeMessages([], eventsToMessages(events));
    assert.deepEqual(messages.map((m) => [m.content, m.interrupted]).filter((_, i) => i !== 2), [
      ["go", undefined], ["half", "stopped"], ["", "restart"],
    ]);
    assert.ok(!messages[2].content.includes("[resume]"));
    assert.equal(groupEventsByTurn(events).get(messages[1].timestamp)?.steps.length, 1);
    const view = await mount(<MessageBubble instance={{ id: "local", name: "k" } as KlankerInstance} message={messages[1]} name="k" thinking={false} />);
    assert.ok(view.host.textContent?.includes("half"));
    assert.ok(view.host.querySelector('[data-testid="turn-interrupted"]'));
    view.unmount();
  });
});

describe("chat owner is off", () => {
  it("offers to continue here, other failures do not", async () => {
    const asked: string[] = [];
    window.addEventListener("klanker:take-over", (e) => asked.push((e as CustomEvent<{ message: string }>).detail.message));
    const failed = { id: "f1", role: "klanker" as const, content: "off", timestamp: "", error: true };
    const bubble = (ownerOffline?: boolean) =>
      <MessageBubble instance={{ id: "local", name: "k" } as KlankerInstance} message={{ ...failed, ownerOffline }} name="k" thinking={false} />;
    const view = await mount(bubble(true));
    assert.ok(view.host.querySelector('[data-testid="take-over-here"]'));
    await view.render(bubble());
    assert.equal(view.host.querySelector('[data-testid="take-over-here"]'), null);
    view.unmount();
    const live = document.body.appendChild(document.createElement("div"));
    const root = createRoot(live);
    await act(async () => root.render(bubble(true)));
    await act(async () => live.querySelector<HTMLButtonElement>('[data-testid="take-over-here"]')?.click());
    assert.deepEqual(asked, ["f1"]);
    await act(async () => root.unmount());
    live.remove();
  });
});

describe("useAutoRestart", () => {
  it("restarts once, only when nothing runs, and again only after a recovery", async () => {
    let restarts = 0;
    const Probe = (p: { broken: boolean; busy: boolean }) => {
      useAutoRestart({ ...p, afterMs: 10, restart: () => { restarts += 1; } });
      return null;
    };
    const view = await mount(<Probe broken busy />);
    await wait(40);
    assert.equal(restarts, 0, "never while a turn runs");
    await view.render(<Probe broken busy={false} />);
    await wait(40);
    assert.equal(restarts, 1);
    await view.render(<Probe broken busy />);
    await view.render(<Probe broken busy={false} />);
    await wait(40);
    assert.equal(restarts, 1, "no restart loop");
    await view.render(<Probe broken={false} busy={false} />);
    await view.render(<Probe broken busy={false} />);
    await wait(40);
    assert.equal(restarts, 2);
    view.unmount();
  });
});

describe("usage limit", () => {
  it("says when it goes on, goes on at once, or not by itself", async () => {
    const real = globalThis.fetch;
    const calls: string[] = [];
    let at = Date.now() / 1000 + 600;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls.push(init?.method || "GET");
      if (init?.method === "DELETE") at = 0;
      return new Response(JSON.stringify({ ok: true, resume_at: at }), { headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const asked: string[] = [];
    window.addEventListener("klanker:openui-action", (e) => asked.push((e as CustomEvent<string>).detail));
    const [message] = eventsToMessages([row("message", 1, { role: "assistant", content: "half\n\n[interrupted]", interrupted: "limit" })]);
    assert.equal(message.interrupted, "limit");
    const bubble = (chat?: { session: string }) =>
      <MessageBubble instance={{ id: "local", name: "k" } as KlankerInstance} message={message} name="k" thinking={false} continueChat={chat} />;
    const view = await mount(bubble({ session: "s1" }));
    const find = (id: string) => view.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    await wait(20);
    assert.ok(find("continues-at"));
    await act(async () => { find("continue-turn")?.click(); });
    assert.equal(asked.length, 1);
    await act(async () => { find("continue-not")?.click(); });
    await wait(20);
    assert.equal(find("continues-at"), null);
    assert.ok(find("continue-turn"));
    assert.deepEqual(calls, ["GET", "DELETE"]);
    await view.render(bubble());
    assert.equal(find("continue-turn"), null, "an older message has no button");
    view.unmount();
    globalThis.fetch = real;
  });
});

describe("a question that waits", () => {
  it("can be answered with a tap under the last message, in the language of the app", async () => {
    const asked: string[] = [];
    const listen = (e: Event) => asked.push((e as CustomEvent<string>).detail);
    window.addEventListener("klanker:openui-action", listen);
    const text = "The team has exchanged 6 messages. Shall it go on?";
    const [message] = eventsToMessages([row("message", 1, { role: "assistant", content: text })]);
    const bubble = (question?: { text: string; options: string[] }) =>
      <MessageBubble instance={{ id: "local", name: "k" } as KlankerInstance} message={message} name="k" thinking={false} question={question} />;
    const view = await mount(bubble({ text, options: ["Go on", "Enough"] }));
    const buttons = [...view.host.querySelectorAll<HTMLButtonElement>('[data-testid="question-options"] button')];
    assert.equal(buttons.length, 2);
    await act(async () => { buttons[1].click(); });
    assert.deepEqual(asked, ["Enough"]);
    await view.render(bubble());
    assert.equal(view.host.querySelector('[data-testid="question-options"]'), null, "an answered question has no buttons");
    view.unmount();
    window.removeEventListener("klanker:openui-action", listen);
  });
});
