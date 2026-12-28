import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AgentThreadsPanel } from "./components/AgentThreadsPanel.tsx";
import { WsInboxTab } from "./components/WsInboxTab.tsx";
import type { KlankerInstance } from "./types/klanker.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { until } from "./testing/until.ts";

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const THREADS = {
  ok: true,
  workspace: "alpha",
  paused: false,
  threads: [
    {
      conversation_id: "conv-1",
      root_task_id: "root-1",
      status: "dead_letter",
      error: "max_attempts_exceeded",
      attempts: 2,
      paused: false,
      workspace_paused: false,
      dead_letter_count: 1,
      hop_count: 1,
      max_hops: 4,
      from_persona: "nova",
      to_persona: "rex",
      subject: "inspect the failing job",
      updated_at: 100,
      messages: [
        {
          message_id: "msg-1",
          conversation_id: "conv-1",
          root_task_id: "root-1",
          kind: "request",
          hop_count: 1,
          max_hops: 4,
          from: { persona: "nova", ws_id: "alpha" },
          to: { persona: "rex", ws_id: "alpha" },
          payload: { subject: "inspect the failing job", text: "inspect the failing job and report the first failing gate" },
          claim_state: "dead_letter",
          error: "max_attempts_exceeded",
          attempts: 2,
        },
      ],
    },
  ],
};

function stubFetch(handler: (url: string, init?: RequestInit) => Response | null) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const response = handler(url, init);
    if (response) return response;
    return jsonRes({ ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

function a2aHandler(url: string): Response | null {
  if (url.includes("/v1/workspaces/alpha/a2a/threads")) return jsonRes(THREADS);
  return null;
}

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find((candidate) =>
    (candidate.textContent || "").includes(text)
  ) as HTMLButtonElement | undefined;
  assert.ok(button, `button missing: ${text}`);
  return button;
}

describe("AgentThreadsPanel", () => {
  it("says so when messages wait because agents do not answer here", async () => {
    const waiting = { ...THREADS.threads[0], status: "pending", messages: [{ ...THREADS.threads[0].messages[0], claim_state: "pending" }] };
    for (const [answers, shown] of [[false, true], [true, false]] as const) {
      clearSWRCache();
      const stub = stubFetch((url) => url.includes("/a2a/threads") ? jsonRes({ ...THREADS, answers, threads: [waiting] }) : null);
      const r = await renderInDom(React.createElement(AgentThreadsPanel, { instance: inst, workspace: "alpha", personas: [] }));
      try {
        await until(() => r.html().includes("inspect the failing job"), "threads shown");
        assert.equal(!!document.querySelector("[data-testid=a2a-waiting]"), shown);
      } finally {
        r.unmount();
        stub.restore();
      }
    }
  });

  it("renders kill switch, thread route, hop badge, status, preview and retry affordance", async () => {
    const stub = stubFetch(a2aHandler);
    const r = await renderInDom(
      React.createElement(AgentThreadsPanel, {
        instance: inst,
        workspace: "alpha",
        personas: [{ id: "nova", name: "Nova" }, { id: "rex", name: "Rex" }],
      })
    );
    await until(
      () =>
        document.body.innerHTML.includes("inspect the failing job") &&
        document.body.innerHTML.includes("retry") &&
        document.body.innerHTML.includes("1 dead"),
      "rendered thread with retry affordance"
    );
    try {
      const html = r.html();
      assert.ok(html.includes("agent threads"), "panel heading missing");
      assert.ok(html.includes("Pause A2A dispatch"), "workspace kill switch missing");
      assert.ok(html.includes("inspect the failing job"), "thread subject missing");
      assert.ok(html.includes("hop 1/4"), "hop badge missing");
      assert.ok(html.includes("dead_letter"), "status pill missing");
      assert.ok(html.includes("Nova"), "sender display name missing");
      assert.ok(html.includes("Rex"), "recipient display name missing");
      assert.ok(html.includes("retry"), "retry button missing");
      assert.ok(html.includes("1 dead"), "dead-letter count missing");
    } finally {
      r.unmount();
      stub.restore();
    }
  });

  it("POSTs retry with the failed/dead-letter message id", async () => {
    const stub = stubFetch(a2aHandler);
    const r = await renderInDom(
      React.createElement(AgentThreadsPanel, {
        instance: inst,
        workspace: "alpha",
        personas: [{ id: "nova" }, { id: "rex" }],
      })
    );
    await until(() => document.querySelector('button[aria-label="Retry A2A message msg-1"]'), "retry button");
    try {
      const retry = document.querySelector('button[aria-label="Retry A2A message msg-1"]') as HTMLButtonElement;
      assert.ok(retry, "retry button missing");
      await act(async () => {
        retry.click();
      });
      const post = await until(
        () => stub.calls.find((c) => c.url.includes("/a2a/retry") && c.init?.method === "POST"),
        "retry POST"
      );
      assert.ok(post, "retry POST missing");
      assert.deepEqual(JSON.parse(String(post.init?.body || "{}")), { message_id: "msg-1" });
    } finally {
      r.unmount();
      stub.restore();
    }
  });

  it("POSTs workspace and per-conversation kill-switch transitions", async () => {
    const stub = stubFetch(a2aHandler);
    const r = await renderInDom(
      React.createElement(AgentThreadsPanel, {
        instance: inst,
        workspace: "alpha",
        personas: [{ id: "nova" }, { id: "rex" }],
      })
    );
    await until(() => document.querySelector('button[aria-label="Pause A2A dispatch"]'), "workspace pause button");
    try {
      const wsPause = document.querySelector('button[aria-label="Pause A2A dispatch"]') as HTMLButtonElement;
      assert.ok(wsPause, "workspace pause button missing");
      await act(async () => {
        wsPause.click();
      });
      const wsPost = await until(
        () => stub.calls.find((c) => c.url.includes("/a2a/pause") && c.init?.method === "POST"),
        "workspace pause POST"
      );
      assert.ok(wsPost, "workspace pause POST missing");
      assert.deepEqual(JSON.parse(String(wsPost.init?.body || "{}")), { paused: true });

      const threadPause = document.querySelector('button[aria-label="Pause A2A thread conv-1"]') as HTMLButtonElement;
      assert.ok(threadPause, "thread pause button missing");
      await act(async () => {
        threadPause.click();
      });
      const threadPost = await until(
        () =>
          stub.calls.find(
            (c) =>
              c.url.includes("/a2a/pause") &&
              c.init?.method === "POST" &&
              JSON.parse(String(c.init?.body || "{}")).conversation_id === "conv-1"
          ),
        "thread pause POST"
      );
      assert.deepEqual(JSON.parse(String(threadPost.init?.body || "{}")), { paused: true, conversation_id: "conv-1" });
    } finally {
      r.unmount();
      stub.restore();
    }
  });

  it("sends a signed-message composer request with selected personas and body", async () => {
    const stub = stubFetch(a2aHandler);
    const r = await renderInDom(
      React.createElement(AgentThreadsPanel, {
        instance: inst,
        workspace: "alpha",
        personas: [{ id: "nova", name: "Nova" }, { id: "rex", name: "Rex" }],
      })
    );
    await until(
      () => Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").includes("send")),
      "send button"
    );
    try {
      await act(async () => {
        buttonWithText("send").click();
      });
      const textarea = (await until(
        () => document.querySelector('textarea[aria-label="A2A message body"]'),
        "composer textarea"
      )) as HTMLTextAreaElement;
      assert.ok(textarea, "composer textarea missing");
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(textarea, "please inspect the red gate");
        textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        buttonWithText("send signed message").click();
      });
      const post = await until(
        () => stub.calls.find((c) => c.url.includes("/a2a/messages") && c.init?.method === "POST"),
        "message POST"
      );
      assert.ok(post, "message POST missing");
      assert.deepEqual(JSON.parse(String(post.init?.body || "{}")), {
        to_persona: "rex",
        from_persona: "nova",
        body: "please inspect the red gate",
      });
    } finally {
      r.unmount();
      stub.restore();
    }
  });

  it("is integrated at the top of WsInboxTab", async () => {
    const stub = stubFetch((url) => {
      if (url.includes("/v1/workspaces/alpha/a2a/threads")) return jsonRes({ ...THREADS, paused: true });
      if (url.includes("/v1/workspaces/alpha/inbox")) return jsonRes({ ok: true, personas: {}, recent: [] });
      if (url.includes("/v1/hub/leases")) return jsonRes({ ok: true, leases: [] });
      return null;
    });
    const r = await renderInDom(
      React.createElement(WsInboxTab, {
        instance: inst,
        workspace: "alpha",
        personas: [{ id: "nova", name: "Nova" }, { id: "rex", name: "Rex" }],
      })
    );
    await until(
      () =>
        document.body.innerHTML.includes("A2A dispatch is paused workspace-wide") &&
        document.body.innerHTML.includes("team inbox"),
      "integrated panel and inbox"
    );
    try {
      const html = r.html();
      assert.ok(html.includes("agent threads"), "integrated panel missing");
      assert.ok(html.includes("A2A dispatch is paused workspace-wide"), "paused banner missing");
      assert.ok(html.indexOf("agent threads") < html.indexOf("team inbox"), "panel must precede legacy inbox");
    } finally {
      r.unmount();
      stub.restore();
    }
  });
});
