import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatsPage,
  type ChatsPageProps,
} from "./ChatsPage.tsx";
import { EXPANDED_WS_STORAGE_KEY } from "./ChatSidebarView.tsx";
import type { SessionRow } from "./KlankerList.tsx";
import type { WorkspaceRow } from "../types/klanker";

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

function chatRow(session: string, label: string, lastActive: string): SessionRow {
  return {
    chatId: session,
    session,
    label,
    pending: false,
    last_active: lastActive,
    created_at: lastActive,
  };
}

const wsAlpha: WorkspaceRow = { id: "ws-alpha", label: "Alpha" };
const wsBeta: WorkspaceRow = { id: "ws-beta", label: "Beta" };

const alphaChats = [
  chatRow("s-alpha-1", "Alpha first chat", new Date().toISOString()),
  chatRow("s-alpha-2", "Alpha second chat", new Date().toISOString()),
];
const betaChats = [chatRow("s-beta-1", "Beta first chat", new Date().toISOString())];

function pageProps(overrides: Partial<ChatsPageProps> = {}): ChatsPageProps {
  return {
    workspaces: [wsAlpha, wsBeta],
    activeWsId: "ws-alpha",
    sessions: alphaChats,
    sessionsByWorkspace: { "ws-alpha": alphaChats, "ws-beta": betaChats },
    activeSession: "s-alpha-1",
    onSelectSession: noop,
    onSelectWorkspaceSession: noop,
    onNewChat: noop,
    onNewChatInWorkspace: noop,
    onSwitchWorkspace: noop,
    onExpandWorkspace: noop,
    onWorkspaceSettings: noop,
    onNewWorkspace: noop,
    ...overrides,
  };
}

function renderPage(overrides: Partial<ChatsPageProps> = {}): string {
  // Expand both workspace sections synchronously — expansion otherwise
  // happens in an effect, which never runs during server rendering.
  globalThis.localStorage.setItem(EXPANDED_WS_STORAGE_KEY, JSON.stringify(["ws-alpha", "ws-beta"]));
  return renderToStaticMarkup(React.createElement(ChatsPage, pageProps(overrides)));
}

test("the page lists the chats once, with one way to start a new one and to search", () => {
  const html = renderPage({ onOpenSearch: () => {} });
  assert.match(html, /chats-page/);
  assert.equal(html.match(/New chat</g)?.length, 1);
  assert.match(html, /chats-page-search/);
  assert.doesNotMatch(html, /mode-orchestrator/, "the mode switch lives in the header");
});

test("the page shows multiple workspace sections with their chats", () => {
  const html = renderPage();
  assert.match(html, /ws-section-ws-alpha/);
  assert.match(html, /ws-section-ws-beta/);
  assert.match(html, /Alpha/);
  assert.match(html, /Beta/);
  assert.match(html, /Alpha first chat/);
  assert.match(html, /Alpha second chat/);
  assert.match(html, /Beta first chat/);
});

test("the page puts the add-workspace action at the end of the workspace list", () => {
  const html = renderPage();
  assert.equal(html.match(/chats-page-add-workspace/g)?.length, 1);
  assert.match(html, /Add workspace/);
  assert.doesNotMatch(html, /chats-page-footer/);
  assert.doesNotMatch(html, /chats-page-new-workspace/);
  assert.doesNotMatch(html, /chats-page-join-workspace/);
  assert.doesNotMatch(html, /chats-page-workspace-settings/);
  assert.match(html, /ws-section-settings-ws-alpha/);
  assert.match(html, /ws-section-settings-ws-beta/);

  const doc = new DOMParser().parseFromString(html, "text/html");
  const sidebar = doc.querySelector('[data-testid="chat-sidebar-view"]');
  assert.ok(sidebar);
  const list = sidebar.querySelector('[role="list"]');
  assert.ok(list);
  const add = list.querySelector('[data-testid="chats-page-add-workspace"]');
  assert.ok(add);
  assert.equal(list.lastElementChild, add);
  const children = Array.from(list.children);
  assert.ok(children.indexOf(add) > children.findIndex((el) => el.getAttribute("data-testid") === "ws-section-ws-beta"));
});

test("the add-workspace action hides when its handler is absent and solo workspaces keep settings", () => {
  const html = renderPage({ onNewWorkspace: undefined });
  assert.doesNotMatch(html, /chats-page-add-workspace/);
  assert.doesNotMatch(html, /chats-page-footer/);
  assert.doesNotMatch(html, /chats-page-workspace-settings/);
  assert.match(html, /ws-section-settings-ws-alpha/);
  assert.match(html, /ws-section-settings-ws-beta/);

  const soloHtml = renderPage({
    workspaces: [wsAlpha],
    sessionsByWorkspace: { "ws-alpha": alphaChats },
    onNewWorkspace: undefined,
  });
  assert.match(soloHtml, /ws-solo-row-ws-alpha/);
  assert.match(soloHtml, /ws-section-settings-ws-alpha/);
  assert.doesNotMatch(soloHtml, /chats-page-workspace-settings/);

  const doc = new DOMParser().parseFromString(soloHtml, "text/html");
  const list = doc.querySelector('[data-testid="chat-sidebar-view"] [role="list"]');
  assert.ok(list);
  assert.equal(list.firstElementChild?.getAttribute("data-testid"), "ws-solo-row-ws-alpha");
  assert.equal(doc.querySelectorAll('[data-testid="ws-section-settings-ws-alpha"]').length, 1);
});
