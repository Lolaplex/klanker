import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChatConsole, chatBubbleRenderStats } from "./components/ChatConsole.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import type { ChatMessage, KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

function makeMessages(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m-${String(i).padStart(3, "0")}`,
    role: i % 2 ? "klanker" : "user",
    content: `msg-${String(i).padStart(3, "0")}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  }) as ChatMessage);
}

function consoleProps(messages: ChatMessage[], visibleWindow = 80) {
  return {
    instance: inst,
    title: "alpha · default",
    speakerName: "klanker",
    sessionLabel: "new",
    workspace: "alpha",
    persona: "default",
    messages,
    input: "",
    onInput: () => {},
    onSendMessage: () => {},
    onStop: () => {},
    isLoading: false,
    sendHold: false,
    pending: null,
    deciding: false,
    decideError: null,
    onDecide: () => {},
    visibleWindow,
  };
}

async function mount(messages: ChatMessage[], visibleWindow = 80): Promise<{ root: Root; host: HTMLElement; unmount: () => void }> {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <ContextMenuProvider>
        <ChatConsole {...consoleProps(messages, visibleWindow)} />
      </ContextMenuProvider>
    );
  });
  return {
    root,
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function renderProps(root: Root, messages: ChatMessage[], visibleWindow = 80) {
  await act(async () => {
    root.render(
      <ContextMenuProvider>
        <ChatConsole {...consoleProps(messages, visibleWindow)} />
      </ContextMenuProvider>
    );
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const ids = () => [...document.querySelectorAll("[data-testid='chat-message']")].map((el) => el.getAttribute("data-message-id"));

beforeEach(() => {
  document.body.innerHTML = "";
  window.localStorage.clear();
  window.sessionStorage.clear();
  chatBubbleRenderStats.renders = 0;
});

describe("W36 bounded chat scroll window", () => {
  it("opens an empty chat at its top and a conversation at its end", async () => {
    const height = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get: () => 900 });
    const r = await mount([]);
    try {
      const lane = r.host.querySelector<HTMLElement>(".overscroll-y-contain.select-text");
      assert.ok(lane);
      assert.equal(lane.scrollTop, 0);
      await renderProps(r.root, makeMessages(2));
      assert.equal(lane.scrollTop, 900);
      await renderProps(r.root, []);
      assert.equal(lane.scrollTop, 0);
    } finally {
      if (height) Object.defineProperty(Element.prototype, "scrollHeight", height);
      r.unmount();
    }
  });

  it("mounts a 250-message thread with at most the newest 80 message DOM nodes", async () => {
    const r = await mount(makeMessages(250));
    try {
      const rendered = ids();
      assert.equal(rendered.length, 80, "initial DOM is not bounded to the newest 80 messages");
      assert.equal(rendered[0], "m-170");
      assert.equal(rendered.at(-1), "m-249");
      assert.ok(document.querySelector("[data-testid='show-earlier-messages']")?.textContent?.includes("170 hidden"));
    } finally {
      r.unmount();
    }
  });

  it("streaming fifty rapid deltas does not re-render older memoized bubbles", async () => {
    const base = makeMessages(100);
    const r = await mount(base);
    try {
      chatBubbleRenderStats.renders = 0;
      let messages = base;
      for (let n = 1; n <= 50; n += 1) {
        messages = [
          ...messages.slice(0, -1),
          { ...messages.at(-1)!, content: `streaming-${n}` },
        ];
        await renderProps(r.root, messages);
      }
      assert.equal(
        chatBubbleRenderStats.renders,
        50,
        `older bubbles re-entered render during streaming: ${chatBubbleRenderStats.renders} renders for 50 deltas`
      );
    } finally {
      r.unmount();
    }
  });

  it("show-earlier expands upward in exact order and anchors scrollHeight delta", async () => {
    const r = await mount(makeMessages(250));
    try {
      const trigger = document.querySelector("[data-testid='show-earlier-messages']") as HTMLButtonElement;
      assert.ok(trigger, "show-earlier trigger missing");
      const scrollEl = trigger.parentElement?.parentElement as HTMLElement;
      assert.ok(scrollEl, "scroll container missing");
      Object.defineProperty(scrollEl, "scrollHeight", {
        configurable: true,
        get: () => scrollEl.querySelectorAll("[data-testid='chat-message']").length * 10,
      });
      scrollEl.scrollTop = 200;
      await click(trigger);
      const rendered = ids();
      assert.equal(rendered.length, 160, "one click must add exactly one earlier window");
      assert.equal(rendered[0], "m-090");
      assert.equal(rendered.at(-1), "m-249");
      assert.deepEqual([...rendered].sort(), rendered, "message order changed during expansion");
      assert.equal(scrollEl.scrollTop, 1000, "scrollTop did not move by the exact prepended scrollHeight delta");
      assert.ok(document.querySelector("[data-testid='show-earlier-messages']")?.textContent?.includes("90 hidden"));
    } finally {
      r.unmount();
    }
  });

  it("scrolling near the top auto-expands without reversing the visible slice", async () => {
    const r = await mount(makeMessages(120));
    try {
      const trigger = document.querySelector("[data-testid='show-earlier-messages']") as HTMLButtonElement;
      const scrollEl = trigger.parentElement?.parentElement as HTMLElement;
      scrollEl.scrollTop = 10;
      await act(async () => {
        scrollEl.dispatchEvent(new Event("scroll", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const rendered = ids();
      assert.equal(rendered.length, 120, "near-top scroll did not expand the remaining 40 messages");
      assert.equal(rendered[0], "m-000");
      assert.equal(rendered.at(-1), "m-119");
    } finally {
      r.unmount();
    }
  });

  it("keeps following when rows arrive below, lets go only when the reader scrolls up", async () => {
    const view = await mount(makeMessages(6));
    const list = view.host.querySelector(".overflow-y-auto") as HTMLElement;
    let height = 1000;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 400 });
    const scrollTo = (top: number) => act(async () => {
      list.scrollTop = top;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const jump = () => /Jump to latest/i.test(view.host.textContent || "");
    try {
      await scrollTo(600);
      height = 1300; // job rows arrived below, the scroll event of the old position comes late
      await scrollTo(600);
      assert.equal(jump(), false, "growing content was taken for scrolling up");
      await scrollTo(300);
      assert.equal(jump(), true, "scrolling up must offer the way back");
    } finally {
      view.unmount();
    }
  });
});
