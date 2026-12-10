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



describe("Sidebar V1 stacked personas", () => {
  const chat = (n: number): SessionRow[] =>
    Array.from({ length: n }, (_, i) => ({
      chatId: `c${i}`,
      session: `ses_${i}`,
      label: `thread ${i}`,
      pending: false,
    }));
  const threePersonas = () => [
    { id: "nova", name: "Nova" },
    { id: "rex", name: "Rex" },
    { id: "ivy", name: "Ivy" },
  ];
  const personaEl = (id: string) => document.querySelector(`[data-sidebar-item="persona"][data-persona-id="${id}"]`) as HTMLElement;

  it("pins the expanded Klanker active, docks siblings, and gives the chat lane flex-initial overflow-y-auto without flex-1 stretch", async () => {
    const r = await renderList(baseProps({
      personasOf: threePersonas,
      sessionRowsOf: (_ws: string, persona: string) => (persona === "nova" ? chat(3) : chat(1)),
    }));
    try {
      assert.equal(personaEl("nova").dataset.stackedPersona, "active", "expanded Klanker is not pinned active");
      assert.equal(personaEl("rex").dataset.stackedPersona, "docked", "collapsed sibling is not docked");
      assert.equal(personaEl("ivy").dataset.stackedPersona, "docked", "collapsed sibling is not docked");
      assert.ok(personaEl("nova").className.includes("flex-initial"), "active Klanker must use flex-initial, not flex-1");
      assert.ok(!personaEl("nova").className.split(/\s+/).includes("flex-1"), "active Klanker must never stretch with flex-1");
      assert.ok(personaEl("rex").className.includes("shrink-0"), "docked Klanker must not flex-shrink");

      const lanes = Array.from(document.querySelectorAll('[data-persona-chat-scroll="true"]')) as HTMLElement[];
      assert.equal(lanes.length, 1, "exactly one pinned chat lane expected");
      const lane = lanes[0];
      assert.ok(lane.className.includes("overflow-y-auto"), "pinned chat lane must scroll internally");
      assert.ok(lane.className.includes("flex-initial"), "pinned chat lane must use flex-initial so short lists stay compact");
      assert.ok(!lane.className.split(/\s+/).includes("flex-1"), "pinned chat lane must never stretch border-l across empty space");
    } finally {
      r.unmount();
    }
  });

  it("keeps short chat lists compact without min-height floors, and floors long lists at >= 3 chats", async () => {
    const short = await renderList(baseProps({
      personasOf: threePersonas,
      sessionRowsOf: (_ws: string, persona: string) => (persona === "nova" ? chat(1) : chat(1)),
    }));
    try {
      const lane = document.querySelector('[data-persona-chat-scroll="true"]') as HTMLElement;
      assert.ok(lane, "pinned chat lane missing for short list");
      assert.ok(!lane.className.includes("min-h-[120px]"), "short list must not force a 120px empty box");
      assert.ok(lane.className.includes("min-h-0"), "short list chat lane must allow shrinking to content");
      assert.ok(!personaEl("nova").className.includes("min-h-[168px]"), "short list must not force a 168px persona floor");
    } finally {
      short.unmount();
    }

    const long = await renderList(baseProps({
      personasOf: threePersonas,
      sessionRowsOf: (_ws: string, persona: string) => (persona === "nova" ? chat(3) : chat(1)),
    }));
    try {
      const lane = document.querySelector('[data-persona-chat-scroll="true"]') as HTMLElement;
      assert.ok(lane.className.includes("min-h-[120px]"), "long list must keep a usable 120px chat lane");
      assert.ok(personaEl("nova").className.includes("min-h-[168px]"), "long list must floor the active Klanker at 168px");
    } finally {
      long.unmount();
    }
  });

  it("never flex-shrinks session rows or persona headers inside the chat lane", async () => {
    const r = await renderList(baseProps({
      personasOf: threePersonas,
      sessionRowsOf: () => chat(4),
    }));
    try {
      const rows = Array.from(document.querySelectorAll('[data-session-row="true"]')) as HTMLElement[];
      assert.ok(rows.length > 0, "session rows missing");
      assert.ok(rows.every((row) => row.className.includes("shrink-0")), "session rows must not be flex-shrunk");
      const header = document.querySelector(".group\\/persona") as HTMLElement;
      assert.ok(header, "persona header missing");
      assert.ok(header.className.includes("shrink-0"), "persona header must not squish inside the flex column");
    } finally {
      r.unmount();
    }
  });

  it("falls back to flat stacking in search and All Chats view", async () => {
    const r = await renderList(baseProps({
      personasOf: threePersonas,
      sessionRowsOf: () => chat(3),
    }));
    try {
      const input = document.querySelector('input[aria-label="Filter sidebar"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(input, "thread");
        await new Promise((res) => setTimeout(res, 20));
      });
      const personas = Array.from(document.querySelectorAll('[data-sidebar-item="persona"]')) as HTMLElement[];
      assert.ok(personas.length > 0, "search personas missing");
      assert.ok(personas.every((el) => el.dataset.stackedPersona === "flat"), "search must unpin all Klankers");
      assert.equal(document.querySelector('[data-persona-chat-scroll="true"]'), null, "search must not pin a chat scroll lane");
    } finally {
      r.unmount();
    }

    localStorage.setItem("klanker.sidebar.prefs.v1.alpha", JSON.stringify({ view: "flat", sort: "last_active", personaOrder: [], chatOrder: [] }));
    const flat = await renderList(baseProps({
      personasOf: threePersonas,
      sessionRowsOf: () => chat(3),
    }));
    try {
      assert.ok(document.querySelector('[data-testid="all-chats-view"]'), "All Chats view missing");
      assert.equal(document.querySelector('[data-persona-chat-scroll="true"]'), null, "All Chats must not pin a chat scroll lane");
      assert.equal(document.querySelector('[data-stacked-persona="active"]'), null, "All Chats must not pin an active Klanker");
    } finally {
      flat.unmount();
      localStorage.removeItem("klanker.sidebar.prefs.v1.alpha");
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
