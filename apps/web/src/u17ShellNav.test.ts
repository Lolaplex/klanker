import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { Header } from "./components/Header.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { clipTitle } from "./chatBuckets.ts";
import { forkSession } from "./services/workbenchApi.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// U17 oracle (klanker#171): single 44px shell header, searchable/resizable/
// collapsible sidebar, Cmd/Ctrl+K palette, toast notifications, centered
// readable chat transcript and workspace-aware onboarding empty state.

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("unified shell header", () => {
  it("renders the workspace context, Klanker identity and host controls slot passed as props", async () => {
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        selWs: "alpha",
        workspaceLabel: "Alpha",
        selPersona: "default",
        personaLabel: "Nova",
        chatTitle: "fix the shell navigation",
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        controls: React.createElement("button", { type: "button" }, "provider"),
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes("Alpha"), "workspace context missing");
      assert.ok(html.includes("Nova"), "Klanker identity missing");
      assert.ok(html.includes("provider"), "host/provider controls slot missing");
    } finally {
      r.unmount();
    }
  });
});

describe("command palette and shortcuts", () => {
  it("filters commands and invokes the active item with Enter", async () => {
    let ran = "";
    const items = [
      { id: "new", label: "New chat", section: "chat", run: () => { ran = "new"; } },
      { id: "theme", label: "Toggle dark / white theme", section: "shell", run: () => { ran = "theme"; } },
    ];
    const r = await renderInDom(React.createElement(CommandPalette, { open: true, onClose: () => {}, items }));
    try {
      const input = document.querySelector('input[aria-label="Search and commands"]') as HTMLInputElement;
      assert.ok(input, "palette input missing");
      await act(async () => {
        setInputValue(input, "theme");
      });
      await new Promise((res) => setTimeout(res, 20));
      assert.ok(!r.html().includes("New chat"), "filter did not hide unrelated command");
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      assert.equal(ran, "theme");
    } finally {
      r.unmount();
    }
  });
});

describe("chat readability, onboarding and shell hygiene", () => {
  it("accepts an emptyState node and renders it instead of the fallback", async () => {
    const r = await renderInDom(
      React.createElement(ChatConsole, {
        instance: inst,
        speakerName: "Nova",
        messages: [],
        input: "",
        onInput: () => {},
        onSendMessage: () => {},
        onStop: () => {},
        sendHold: false,
        pending: null,
        deciding: false,
        decideError: null,
        onDecide: () => {},
        emptyState: React.createElement("div", null, "workspace onboarding"),
      } as never)
    );
    try {
      const html = r.html();
      assert.ok(html.includes("workspace onboarding"), "emptyState node not rendered");
      assert.ok(!html.includes("Klanker is standby"), "fallback empty state rendered over onboarding");
    } finally {
      r.unmount();
    }
  });

  it("does not harshly clip sidebar titles at 22 chars", () => {
    const long = "x".repeat(30);
    assert.equal(clipTitle(long), long);
    assert.equal(clipTitle("x".repeat(81)).length, 81);
  });
});

describe("U14 fork wire", () => {
  it("posts the exact fork contract with workspace query and source_session body", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true, session: "ses_fork_1", source_session: "ses_a", workspace: "alpha" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const out = await forkSession(inst, "alpha", "ses_a");
      assert.equal(out.session, "ses_fork_1");
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.endsWith("/v1/klanker/sessions/fork?workspace=alpha"), calls[0].url);
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { workspace: "alpha", source_session: "ses_a" });
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });
});
