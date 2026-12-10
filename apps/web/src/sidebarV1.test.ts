import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSessionReadState, isSessionUnread, markSessionRead, sessionReadKey, LS_SESSION_READ } from "./readState.ts";

// Sidebar V1 oracle: one active workspace, bottom switcher, Grokbot-style
// persona contacts, focused thread expansion, and a collapsed avatar rail.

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

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [{ id: "alpha", label: "Alpha" }],
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "nova", name: "Nova", role: "coder" }],
    sessionRowsOf: (): SessionRow[] => [],
    selWs: "alpha",
    selPersona: "nova",
    openChatId: null,
    width: 260,
    collapsed: false,
    onResize: () => {},
    onToggleCollapse: () => {},
    onExpandWs: () => {},
    onExpandPersona: () => {},
    onSelectChat: () => {},
    onNewChat: () => {},
    onDeleteChat: () => {},
    onNewWorkspace: () => {},
    onDeleteWorkspace: () => {},
    onWorkspaceSettings: () => {},
    onNewPersona: () => {},
    onDeletePersona: () => {},
    ...overrides,
  } as never;
}

function renderList(props: Record<string, unknown>) {
  return renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, props as never)));
}

describe("Sidebar V1 workspace chrome", () => {
  it("keeps a solo default workspace quiet while preserving settings and creation access", async () => {
    const r = await renderList(baseProps({
      workspaces: [{ id: "default", label: "default" }],
      selWs: "default",
    }));
    try {
      const footer = document.querySelector('[data-testid="workspace-switcher-footer"]') as HTMLElement;
      assert.ok(footer, "quiet workspace footer missing");
      assert.ok(footer.textContent?.includes("Workspace settings"), "solo default settings entry missing");
      assert.ok(footer.querySelector('button[aria-label="Workspace menu"]'), "solo default workspace menu missing");
      assert.equal(footer.querySelector('button[aria-label="Switch workspace"]'), null, "solo default renders noisy switcher chrome");
      assert.ok(!footer.textContent?.includes("default"), "solo default footer leaks workspace tree label");
    } finally {
      r.unmount();
    }
  });

  it("opens the bottom-left workspace popover and swaps the only rendered workspace cleanly", async () => {
    const expandCalls: string[] = [];
    const workspaces = [{ id: "alpha", label: "Alpha" }, { id: "beta", label: "Beta" }];
    const Harness = () => {
      const [sel, setSel] = useState("alpha");
      return React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, baseProps({
        workspaces,
        selWs: sel,
        personasOf: (ws: string) => [{ id: ws === "alpha" ? "nova" : "rex", name: ws === "alpha" ? "Nova" : "Rex" }],
        onSelectWorkspace: setSel,
        onExpandWs: (ws: string) => expandCalls.push(ws),
      }) as never));
    };
    const r = await renderInDom(React.createElement(Harness));
    try {
      assert.ok(document.body.textContent?.includes("Nova"), "alpha persona missing");
      assert.ok(!document.body.textContent?.includes("Rex"), "second workspace rendered simultaneously");
      const switcher = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
      assert.ok(switcher, "bottom workspace switcher missing");
      assert.ok(switcher.textContent?.includes("Alpha"), "workspace label is outside the popover trigger");
      assert.equal(document.querySelectorAll('button[aria-label="Switch workspace"]').length, 1, "workspace switcher has more than one trigger");
      await click(switcher);
      assert.equal(document.querySelector('[aria-label="local — never leaves this host"]'), null, "local workspace lock badge rendered");
      const beta = document.querySelector('button[aria-label="Switch to workspace Beta"]') as HTMLButtonElement;
      assert.ok(beta, "workspace popover row missing");
      assert.ok(beta.className.includes("outline-none"), "popover item keeps mouse click outline suppression");
      assert.ok(beta.className.includes("focus-visible:ring-inset"), "popover item lost keyboard focus ring");
      await click(beta);
      assert.ok(document.body.textContent?.includes("Rex"), "beta persona missing after switch");
      assert.ok(!document.body.textContent?.includes("Nova"), "alpha persona remains after switch");
      assert.ok(expandCalls.includes("beta"), "workspace expansion not requested");
    } finally {
      r.unmount();
    }
  });
});

describe("Sidebar V1 persona contacts", () => {
  it("renders compact single-line Klanker row without timestamp/preview overlap and keeps timestamps on chat rows without host pills", async () => {
    const lastActive = new Date(Date.now() - 4.2 * 60_000).toISOString();
    const row: SessionRow = {
      chatId: "c1",
      session: "ses_one",
      label: "fallback title",
      pending: false,
      host: "workstation",
      last_active: lastActive,
      last_message: "ship the sidebar",
      last_role: "user",
    };
    const r = await renderList(baseProps({
      selPersona: "nova",
      personasOf: () => [{ id: "nova", name: "Nova", role: "coder", unread: 3 }],
      sessionRowsOf: () => [row],
      openChatId: "open-other-chat",
      sessionUnread: () => true,
    }));
    try {
      const contact = document.querySelector('button[title="Nova"]') as HTMLButtonElement;
      assert.ok(contact, "persona contact row missing");
      assert.ok(contact.querySelector('[data-avatar-box="true"]'), "persona avatar missing");
      assert.equal(contact.textContent?.includes("ship the sidebar"), false, "last_message preview must not clutter Klanker row");
      assert.equal(contact.textContent?.includes("4m"), false, "relative timestamp belongs on chat rows, not Klanker row");
      assert.ok(contact.querySelector('[data-unread-dot="true"]'), "unread chat dot missing");
      assert.ok(contact.textContent?.includes("3"), "handoff count badge missing");

      const actionsBtn = document.querySelector('button[aria-label="Actions for Nova"]') as HTMLButtonElement;
      assert.ok(actionsBtn, "Klanker actions button missing");
      assert.equal(actionsBtn.className.includes("absolute"), false, "Klanker actions button must stay in flex flow to avoid overlap");

      const chatRow = document.querySelector('[data-session-row="true"][data-chat="c1"]') as HTMLElement;
      assert.ok(chatRow, "expanded chat row missing");
      assert.ok(chatRow.textContent?.includes("4m"), "relative timestamp missing on chat row");
      assert.equal(chatRow.textContent?.includes("@workstation"), false, "inline @host pill must not crowd chat titles");
      const chatBtn = chatRow.querySelector('button[title*="ses_one"]') as HTMLButtonElement;
      assert.ok(chatBtn?.title.includes("@workstation"), "host info should remain available in chat row tooltip");
    } finally {
      r.unmount();
    }
  });

  it("renders distinct server persona faces on the first sidebar frame", async () => {
    const r = await renderList(baseProps({
      workspaces: [{ id: "faces", label: "Faces" }],
      selWs: "faces",
      selPersona: "face-a",
      personasOf: () => [
        { id: "face-a", name: "Face A", appearance: { seed: 11, hue: 20, eye: 1 } },
        { id: "face-b", name: "Face B", appearance: { seed: 29, hue: 140, eye: 1.1 } },
      ],
    }));
    try {
      const avatars = Array.from(document.querySelectorAll('[data-avatar-slot="sidebar"]'));
      assert.deepEqual(avatars.map((el) => el.getAttribute("data-seed")), ["11", "29"]);
      assert.deepEqual(avatars.map((el) => el.getAttribute("data-hue")), ["20", "140"]);
      assert.ok(avatars.every((el) => el.getAttribute("data-mood") === "idle"));
    } finally {
      r.unmount();
    }
  });

  it("expands only the active persona by default and auto-expands search matches", async () => {
    const rows = (ws: string, persona: string): SessionRow[] => [
      persona === "nova"
        ? { chatId: "c-n", session: "ses_n", label: "alpha thread", pending: false }
        : { chatId: "c-r", session: "ses_r", label: "beta release thread", pending: false },
    ];
    const r = await renderList(baseProps({
      personasOf: () => [{ id: "nova", name: "Nova" }, { id: "rex", name: "Rex" }],
      sessionRowsOf: rows,
    }));
    try {
      let sessionRows = Array.from(document.querySelectorAll("[data-session-row]")).map((el) => el.textContent || "");
      assert.ok(sessionRows.some((text) => text.includes("alpha thread")), "active persona thread missing");
      assert.ok(!sessionRows.some((text) => text.includes("beta release thread")), "inactive persona expanded by default");
      const activeContact = document.querySelector('button[title="Nova"]') as HTMLButtonElement;
      await click(activeContact);
      const novaDrawer = () => document.querySelector('[data-persona-id="nova"] [data-sessions-drawer]');
      assert.equal(novaDrawer()?.getAttribute("data-sessions-drawer"), "closed", "active persona drawer did not collapse");
      const contactAgain = document.querySelector('button[title="Nova"]') as HTMLButtonElement;
      await click(contactAgain);
      assert.equal(novaDrawer()?.getAttribute("data-sessions-drawer"), "open", "active persona drawer did not reopen");
      const input = document.querySelector('input[aria-label="Filter sidebar"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(input, "release");
        await new Promise((res) => setTimeout(res, 20));
      });
      sessionRows = Array.from(document.querySelectorAll("[data-session-row]")).map((el) => el.textContent || "");
      assert.ok(sessionRows.some((text) => text.includes("beta release thread")), "search did not expand matching session");
    } finally {
      r.unmount();
    }
  });

  it("keeps Klankers in one list and opens chats in a capped drawer under the expanded card", async () => {
    const r = await renderList(baseProps({
      personasOf: () => [{ id: "nova", name: "Nova" }, { id: "rex", name: "Rex" }],
      sessionRowsOf: (): SessionRow[] => [{ chatId: "c1", session: "ses1", label: "deep thread", pending: false, channel: "telegram" }],
    }));
    try {
      const list = document.querySelector('[data-klankers-scroll]') as HTMLElement;
      assert.ok(list, "personas scroll region missing");
      assert.ok(list.className.includes("flex-1"), "personas list does not fill the sidebar");
      assert.ok(list.className.includes("overflow-y-auto"), "personas list cannot scroll when it overflows");
      // Nova's chats open in a drawer nested under her card, inside the same list.
      const nova = list.querySelector('[data-persona-id="nova"]') as HTMLElement;
      const rex = list.querySelector('[data-persona-id="rex"]') as HTMLElement;
      assert.ok(nova && rex, "persona cards missing from the list");
      const drawer = nova.querySelector('[data-sessions-drawer="open"]') as HTMLElement;
      assert.ok(drawer, "expanded Klanker drawer missing");
      const scrollable = drawer.firstElementChild as HTMLElement;
      assert.ok(scrollable.className.includes("overflow-hidden"), "drawer track cannot collapse");
      const rowsBox = scrollable.firstElementChild as HTMLElement;
      assert.ok(rowsBox.className.includes("max-h-"), "chat drawer lost its height cap");
      assert.ok(rowsBox.className.includes("overflow-y-auto"), "chat drawer cannot scroll when too long");
      const row = drawer.querySelector('[data-session-row]');
      assert.ok(row, "session row missing from the expanded drawer");
      const pill = row!.querySelector('[data-channel-pill="telegram"]');
      assert.ok(pill, "channel-origin pill missing on telegram session row");
      // Collapsed Klanker keeps its drawer closed in the same list flow.
      const rexDrawer = rex.querySelector('[data-sessions-drawer]');
      assert.ok(rexDrawer && rexDrawer.getAttribute("data-sessions-drawer") === "closed", "collapsed Klanker drawer not closed");
    } finally {
      r.unmount();
    }
  });

  it("stacks persona avatars in the collapsed 52px rail", async () => {
    const r = await renderList(baseProps({ collapsed: true }));
    try {
      const railButton = document.querySelector('button[aria-label="Klanker Nova"]') as HTMLButtonElement;
      assert.ok(railButton, "collapsed persona avatar button missing");
      assert.ok(railButton.querySelector('[data-avatar-box="true"]'), "collapsed rail does not render the persona avatar");
      assert.ok(document.querySelector('button[aria-label="Switch workspace"]'), "collapsed workspace switcher missing");
    } finally {
      r.unmount();
    }
  });
});



describe("Sidebar V1 client read state", () => {
  it("seeds ancient pre-existing sessions as read instead of mass-unreading first boot", () => {
    clearSessionReadState();
    const ancient = new Date(Date.now() - 60_000).toISOString();
    assert.equal(isSessionUnread("alpha", "ses_old", ancient, ""), false);
    const rows = JSON.parse(localStorage.getItem(LS_SESSION_READ) || "{}");
    assert.equal(typeof rows[sessionReadKey("alpha", "ses_old")], "number", "ancient session was not lazily seeded");
  });

  it("marks live activity unread until opened or read", () => {
    clearSessionReadState();
    const live = new Date(Date.now() + 5_000).toISOString();
    assert.equal(isSessionUnread("alpha", "ses_live", live, ""), true);
    assert.equal(isSessionUnread("alpha", "ses_live", live, sessionReadKey("alpha", "ses_live")), false);
    markSessionRead("alpha", "ses_live", Date.now() + 6_000);
    assert.equal(isSessionUnread("alpha", "ses_live", live, ""), false);
  });
});
