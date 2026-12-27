import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { isEditableTarget } from "./components/ShortcutsModal.tsx";
import { WorkbenchRail } from "./components/workbench/WorkbenchRail.tsx";
import { TURN_EVENT_NAME } from "./turnStream.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const baseChatProps = {
  instance: inst,
  title: "alpha · default",
  speakerName: "nova",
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
};

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    root,
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 40) => act(async () => new Promise((res) => setTimeout(res, ms)));

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? { ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

describe("U20 inline tool timeline discipline", () => {
  it("places the timeline after the user prompt before its assistant reply, collapses history, and expands live", async () => {
    const messages = [
      { id: "u1", role: "user", content: "first question", timestamp: "2026-01-01T00:00:00Z" },
      { id: "a1", role: "klanker", content: "first answer", timestamp: "2026-01-01T00:00:01Z" },
    ];
    const r = await renderInDom(React.createElement(ChatConsole, { ...baseChatProps, messages, isLoading: false } as never));
    try {
      await act(async () => {
        window.dispatchEvent(new CustomEvent(TURN_EVENT_NAME, {
          detail: { type: "tool_start", id: "t1", tool: "grep", args_preview: "needle" },
        }));
      });
      await until(() => r.html().includes("tool-timeline"), "the timeline");
      let html = r.html();
      const userAt = html.indexOf("first question");
      const timelineAt = html.indexOf("tool-timeline");
      const assistantAt = html.indexOf("first answer");
      assert.ok(userAt >= 0, "user prompt missing");
      assert.ok(timelineAt > userAt, `timeline must follow the user prompt (user ${userAt}, timeline ${timelineAt})`);
      assert.ok(timelineAt < assistantAt, `timeline must precede its assistant reply (timeline ${timelineAt}, assistant ${assistantAt})`);
      assert.ok(!html.includes("args: needle"), "historical timeline must be collapsed");

      await act(async () => rootRender(r.root, { ...baseChatProps, messages, isLoading: true }));
      await flush(30);
      await act(async () => {
        window.dispatchEvent(new CustomEvent(TURN_EVENT_NAME, {
          detail: { type: "tool_start", id: "t2", tool: "grep", args_preview: "needle" },
        }));
      });
      await until(() => r.html().includes("args: needle"), "the live timeline to expand");

      await act(async () => rootRender(r.root, { ...baseChatProps, messages, isLoading: false }));
      await until(() => !r.html().includes("args: needle"), "the completed timeline to collapse again");
    } finally {
      r.unmount();
    }
  });
});

function rootRender(root: ReturnType<typeof createRoot>, props: Record<string, unknown>) {
  root.render(React.createElement(ChatConsole, props as never));
}

describe("U20 keyboard shortcuts sheet", () => {
  it("detects editable targets so ? never steals input typing", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const plain = document.createElement("div");
    assert.equal(isEditableTarget(input), true);
    assert.equal(isEditableTarget(textarea), true);
    assert.equal(isEditableTarget(select), true);
    assert.equal(isEditableTarget(editable), true);
    assert.equal(isEditableTarget(plain), false);
    assert.equal(isEditableTarget(null), false);
  });
});

describe("U20 workbench git fallback and session label", () => {
  it("uses workspace git without a session and shortens raw session ids in the rail header", async () => {
    const fx = stubFetch(() => ({
      ok: true,
      is_git: true,
      branch: "main",
      repo: "",
      worktree: "",
      dirty_files: [{ status: "M", path: "app.py" }],
      wip_unpushed: false,
      diff: "diff --git a/app.py b/app.py\n",
      diff_truncated: false,
    }));
    const r = await renderInDom(React.createElement(WorkbenchRail, { instance: inst, workspace: "alpha", session: "", onClose: () => {}, notify: () => {} }));
    try {
      await flush(70);
      assert.ok(fx.calls.some((c) => c.url.includes("/v1/klanker/git?workspace=alpha")), "workspace git endpoint not called");
      assert.ok(!fx.calls.some((c) => c.url.includes("/v1/klanker/sessions/")), "session git endpoint called without a session");
      assert.ok(r.html().includes("main"), "workspace branch missing");
      assert.ok(r.html().includes("app.py"), "workspace dirty file missing");
    } finally {
      r.unmount();
    }

    const longSession = "ses_01M8FJ3C1T27WTWK3VC238H2KC";
    const r2 = await renderInDom(React.createElement(WorkbenchRail, { instance: inst, workspace: "alpha", session: longSession, onClose: () => {}, notify: () => {} }));
    try {
      await flush(30);
      assert.ok(r2.html().includes("ses_01M8…"), "short session id missing");
      assert.ok(r2.html().includes(`title="${longSession}"`), "full session id tooltip missing");
      assert.ok(!r2.html().includes(`alpha · ${longSession}`), "raw session ULID still displayed");
    } finally {
      r2.unmount();
      fx.restore();
    }
  });
});
