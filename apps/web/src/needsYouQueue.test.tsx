import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NeedsYouQueue } from "./components/NeedsYouPanel.tsx";
import { useNeedsYouQueue } from "./hooks/useNeedsYouQueue.ts";
import type { NeedsYouItem } from "./services/needsYouApi.ts";
import { until } from "./testing/until.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

type Call = { url: string; method: string; body: Record<string, unknown> | null };

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function item(id: string, type: string, extra: Record<string, unknown> = {}): NeedsYouItem {
  return {
    id,
    type,
    title: `${type} title`,
    status: "open",
    workspace: "alpha",
    created_at: new Date().toISOString(),
    ...extra,
  } as NeedsYouItem;
}

function Harness() {
  const queue = useNeedsYouQueue(inst);
  return <NeedsYouQueue queue={queue} />;
}

async function renderQueue(items: NeedsYouItem[]) {
  const calls: Call[] = [];
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    calls.push({ url, method: init?.method || "GET", body });
    if (url.includes("/v1/needs-you") && !init?.method) {
      return jsonRes({ ok: true, items, count: items.length, working: [{ workspace: "alpha", session: "s-working" }] });
    }
    return jsonRes({ ok: true });
  };
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<Harness />);
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await until(() => document.querySelector(`[data-testid="needsyou-item-${items[0]?.id}"]`), "needs-you rows");
  return {
    calls,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
      (globalThis as { fetch: unknown }).fetch = origFetch;
    },
  };
}

async function click(el: Element | null) {
  assert.ok(el, "click target missing");
  await act(async () => {
    (el as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

function post(calls: Call[], suffix: string) {
  return calls.find((call) => call.method === "POST" && call.url.endsWith(suffix));
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.innerHTML = "";
});

async function setup(items: NeedsYouItem[]) {
  const view = await renderQueue(items);
  cleanups.push(view.unmount);
  return view;
}

describe("NeedsYouQueue action surface", () => {
  it("question options reply in the chat, the answer field replies, and dismiss uses dismiss", async () => {
    const { calls } = await setup([
      item("q1", "question", { session: "s1", text: "Pick one", options: ["yes", "no"] }),
    ]);

    const optionButtons = [...document.querySelectorAll('[data-testid="needsyou-reply-q1"]')];
    assert.equal(optionButtons.length, 2, "one reply button per option");
    await click(optionButtons[0]);
    await until(() => post(calls, "/v1/needs-you/q1/reply"), "question option reply");
    assert.deepEqual(post(calls, "/v1/needs-you/q1/reply")?.body, { note: "yes" });

    await click(document.querySelector('[data-testid="needsyou-answer-q1"]'));
    const input = await until(() => document.querySelector('[data-testid="needsyou-reply-input-q1"]') as HTMLInputElement | null, "answer input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "because");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click(document.querySelector('[data-testid="needsyou-reply-send-q1"]'));
    await until(() => calls.filter((call) => call.url.endsWith("/v1/needs-you/q1/reply")).length >= 2, "typed question reply");
    assert.deepEqual(calls.filter((call) => call.url.endsWith("/v1/needs-you/q1/reply"))[1]?.body, { note: "because" });

    await click(document.querySelector('[data-testid="needsyou-dismiss-q1"]'));
    await until(() => post(calls, "/v1/needs-you/q1/dismiss"), "question dismiss");
  });

  it("failed retries or dismisses through needs-you", async () => {
    const { calls } = await setup([item("f1", "failed", { session: "s1", text: "turn failed" })]);
    assert.ok(document.querySelector('[data-testid="needsyou-retry-f1"]'), "retry button missing");
    assert.ok(document.querySelector('[data-testid="needsyou-dismiss-f1"]'), "dismiss button missing");
    await click(document.querySelector('[data-testid="needsyou-retry-f1"]'));
    await until(() => post(calls, "/v1/needs-you/f1/retry"), "failed retry");
    await click(document.querySelector('[data-testid="needsyou-dismiss-f1"]'));
    await until(() => post(calls, "/v1/needs-you/f1/dismiss"), "failed dismiss");
  });

  it("limit continues through retry or dismisses through needs-you", async () => {
    const { calls } = await setup([item("l1", "limit", { session: "s1", text: "token limit" })]);
    await click(document.querySelector('[data-testid="needsyou-retry-l1"]'));
    await until(() => post(calls, "/v1/needs-you/l1/retry"), "limit retry");
    await click(document.querySelector('[data-testid="needsyou-dismiss-l1"]'));
    await until(() => post(calls, "/v1/needs-you/l1/dismiss"), "limit dismiss");
  });

  it("approval decisions use the approval endpoint with approval_id, never needs-you", async () => {
    const { calls } = await setup([item("a1", "approval", { approval_id: "ap-1", session: "s1" })]);
    assert.ok(document.querySelector('[data-testid="needsyou-approve-a1"]'), "allow button missing");
    assert.ok(document.querySelector('[data-testid="needsyou-reject-a1"]'), "deny button missing");
    assert.equal(document.querySelector('[data-testid="needsyou-snooze-a1"]'), null, "approval must not expose snooze");
    await click(document.querySelector('[data-testid="needsyou-approve-a1"]'));
    await until(() => post(calls, "/v1/approvals/ap-1"), "approval allow");
    assert.deepEqual(post(calls, "/v1/approvals/ap-1")?.body, { allow: true });
    await click(document.querySelector('[data-testid="needsyou-reject-a1"]'));
    await until(() => calls.filter((call) => call.url.endsWith("/v1/approvals/ap-1")).length >= 2, "approval deny");
    assert.deepEqual(calls.filter((call) => call.url.endsWith("/v1/approvals/ap-1"))[1]?.body, { allow: false });
    assert.equal(calls.some((call) => call.method === "POST" && call.url.includes("/v1/needs-you/a1/")), false, "approval decision went through needs-you");
  });

  it("budget approves more or stops through needs-you", async () => {
    const { calls } = await setup([item("b1", "budget", { session: "s1", text: "budget reached" })]);
    await click(document.querySelector('[data-testid="needsyou-approve-b1"]'));
    await until(() => post(calls, "/v1/needs-you/b1/approve"), "budget approve");
    await click(document.querySelector('[data-testid="needsyou-reject-b1"]'));
    await until(() => post(calls, "/v1/needs-you/b1/reject"), "budget reject");
  });

  it("older types keep the existing actions", async () => {
    await setup([item("s1", "secret")]);
    for (const action of ["approve", "reject", "snooze", "reply"]) {
      assert.ok(document.querySelector(`[data-testid="needsyou-${action}-s1"]`), `${action} missing`);
    }
  });

  it("clicking a session title opens that chat", async () => {
    const opened: Array<[string, string]> = [];
    const calls: Call[] = [];
    const origFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      calls.push({ url, method: init?.method || "GET", body: null });
      return jsonRes({ ok: true, items: [], working: [] });
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    const queue = {
      items: [],
      openItems: [],
      visible: [item("q2", "question", { session: "ses-9" })],
      working: [],
      error: null,
      busy: "",
      refresh: async () => {},
      act: async () => {},
    };
    await act(async () => root.render(
      <NeedsYouQueue queue={queue} onOpenChat={(workspace, session) => opened.push([workspace, session])} />,
    ));
    try {
      await click(document.querySelector('[data-testid="needsyou-open-chat-q2"]'));
      assert.deepEqual(opened, [["alpha", "ses-9"]]);
    } finally {
      act(() => root.unmount());
      host.remove();
      (globalThis as { fetch: unknown }).fetch = origFetch;
    }
  });
});
