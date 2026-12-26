import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MobileWorkspacesChatsSheet,
  type MobileWorkspacesChatsSheetProps,
} from "./MobileWorkspacesChatsSheet.tsx";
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

// Portal-based BottomSheet renders nothing under react-dom/server — inject an
// inline sheet shell that mirrors BottomSheet's open/closed contract.
function InlineSheet({
  open,
  children,
  title,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  children: React.ReactNode;
}) {
  if (!open) return null;
  return (
    <div data-testid="inline-sheet" data-sheet-title={title}>
      {children}
    </div>
  );
}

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

function sheetProps(overrides: Partial<MobileWorkspacesChatsSheetProps> = {}): MobileWorkspacesChatsSheetProps {
  return {
    open: true,
    onOpenChange: noop,
    shellMode: "chat",
    onChangeShellMode: noop,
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
    onJoinWorkspace: noop,
    SheetComponent: InlineSheet,
    ...overrides,
  };
}

function renderSheet(overrides: Partial<MobileWorkspacesChatsSheetProps> = {}): string {
  // Expand both workspace sections synchronously — expansion otherwise
  // happens in an effect, which never runs during server rendering.
  globalThis.localStorage.setItem(EXPANDED_WS_STORAGE_KEY, JSON.stringify(["ws-alpha", "ws-beta"]));
  return renderToStaticMarkup(React.createElement(MobileWorkspacesChatsSheet, sheetProps(overrides)));
}

test("open sheet renders the segmented Chat/Orchestrator mode toggle", () => {
  const html = renderSheet();
  assert.match(html, /mobile-workspaces-chats-sheet/);
  assert.match(html, /mobile-sheet-mode-chat/);
  assert.match(html, /mobile-sheet-mode-orchestrator/);
  assert.match(html, />Chat</);
  assert.match(html, />Orchestrator</);
  assert.match(html, /aria-pressed="true"/);
});

test("open sheet renders the + New chat action", () => {
  const html = renderSheet();
  assert.match(html, /mobile-sheet-new-chat/);
  assert.match(html, /New chat/);
});

test("open sheet renders multiple workspace sections with their chats", () => {
  const html = renderSheet();
  assert.match(html, /ws-section-ws-alpha/);
  assert.match(html, /ws-section-ws-beta/);
  assert.match(html, /Alpha/);
  assert.match(html, /Beta/);
  assert.match(html, /Alpha first chat/);
  assert.match(html, /Alpha second chat/);
  assert.match(html, /Beta first chat/);
});

test("open sheet renders footer actions for new/join workspace and settings", () => {
  const html = renderSheet();
  assert.match(html, /mobile-sheet-footer/);
  assert.match(html, /mobile-sheet-new-workspace/);
  assert.match(html, /mobile-sheet-join-workspace/);
  assert.match(html, /mobile-sheet-workspace-settings/);
  assert.match(html, /New workspace/);
  assert.match(html, /Join workspace/);
  assert.match(html, /Workspace settings/);
});

test("footer actions hide when their handlers are absent", () => {
  const html = renderSheet({ onNewWorkspace: undefined, onJoinWorkspace: undefined, onWorkspaceSettings: undefined });
  assert.doesNotMatch(html, /mobile-sheet-new-workspace/);
  assert.doesNotMatch(html, /mobile-sheet-join-workspace/);
  assert.doesNotMatch(html, /mobile-sheet-footer/);
});

test("closed sheet renders nothing", () => {
  const html = renderSheet({ open: false });
  assert.equal(html, "");
});
