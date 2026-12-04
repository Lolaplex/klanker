import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { readFileSync } from "node:fs";
import type { ChatMessage } from "./types/klanker.ts";
import { KlankerList } from "./components/KlankerList.tsx";
import { OnboardingEmpty } from "./components/OnboardingEmpty.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { useSidebarTree } from "./hooks/useSidebarTree.ts";
import { writeSWR, removeSWR, swrKey } from "./services/swrCache.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

// Wave 20A oracle: consistent boot cache + loading UX. Cached sidebar rows
// hydrate before the serve reports "running"; a booting serve shows calm
// loading states instead of fake empty/missing states.

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; text: () => string; unmount: () => void }> {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => document.body.innerHTML,
    text: () => document.body.textContent || "",
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function listProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [],
    wsHostsOf: () => undefined,
    personasOf: () => undefined,
    sessionRowsOf: () => [],
    selWs: "",
    selPersona: "",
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

describe("W20A KlankerList boot loading state", () => {
  it("renders starting state while booting instead of the empty note", async () => {
    const r = await renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, listProps({ loading: true }))));
    try {
      assert.ok(r.text().includes("starting Klanker…"), "loading copy missing");
      assert.ok(!r.text().includes("no workspaces yet"), "fake empty state leaked into boot loading");
      assert.ok(r.html().includes("animate-pulse"), "skeleton rows missing");
    } finally {
      r.unmount();
    }
  });

  it("renders the genuine empty state once loaded with zero workspaces", async () => {
    const r = await renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, listProps({ loading: false }))));
    try {
      assert.ok(r.text().includes("no workspaces yet"), "empty note missing after load");
      assert.ok(!r.text().includes("starting Klanker…"), "loading copy leaked into loaded empty state");
    } finally {
      r.unmount();
    }
  });
});

describe("W20A OnboardingEmpty boot loading state", () => {
  it("shows starting rows and hides the create CTA while loading", async () => {
    const r = await renderInDom(React.createElement(OnboardingEmpty, {
      workspace: "",
      persona: "",
      hasWorkspace: false,
      hasPersona: false,
      loading: true,
      onPrompt: () => {},
      onNewWorkspace: () => {},
    }));
    try {
      assert.ok(r.text().includes("Starting local Klanker…"), "loading headline missing");
      assert.ok(r.text().includes("loading…"), "workspace loading row missing");
      assert.ok(r.text().includes("starting…"), "shell starting row missing");
      assert.ok(!r.text().includes("Create workspace"), "CTA visible during boot");
    } finally {
      r.unmount();
    }
  });

  it("shows the create CTA on the genuine empty state", async () => {
    const r = await renderInDom(React.createElement(OnboardingEmpty, {
      workspace: "",
      persona: "",
      hasWorkspace: false,
      hasPersona: false,
      loading: false,
      onPrompt: () => {},
      onNewWorkspace: () => {},
    }));
    try {
      assert.ok(r.text().includes("Create workspace"), "CTA missing on genuine empty state");
      assert.ok(!r.text().includes("Starting local Klanker…"), "loading headline leaked");
    } finally {
      r.unmount();
    }
  });
});

describe("W20A useSidebarTree cache hydration", () => {
  const inst = { id: "local", kind: "local", label: "local" } as unknown as KlankerInstance;
  const rows: WorkspaceRow[] = [{ id: "alpha", label: "Alpha" } as WorkspaceRow];

  function Harness(props: { status: import("./types/klanker.ts").ProcessStatus | null; capture: (tree: ReturnType<typeof useSidebarTree>) => void }) {
    const [, setSelWs] = useState("");
    const evCache = useRef(new Map<string, ChatMessage[]>());
    const tree = useSidebarTree({
      activeInstance: inst,
      status: props.status,
      chats: {},
      setSelWs,
      setWsNote: () => {},
      evCache,
      onResetApprovals: () => {},
      selWs: "",
    });
    props.capture(tree);
    return null;
  }

  it("hydrates cached workspaces before the serve reports running", async () => {
    removeSWR(swrKey(inst.id, "_root", "workspaces"));
    writeSWR(swrKey(inst.id, "_root", "workspaces"), rows, { persist: "local" });
    let tree: ReturnType<typeof useSidebarTree> | null = null;
    const r = await renderInDom(React.createElement(Harness, { status: null, capture: (t) => { tree = t; } }));
    try {
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      assert.ok(tree, "tree not captured");
      assert.deepEqual((tree as unknown as ReturnType<typeof useSidebarTree>).workspaces.map((w) => w.id), ["alpha"], "cached rows did not hydrate before running");
      assert.equal((tree as unknown as ReturnType<typeof useSidebarTree>).workspacesLoading, false, "cached rows must not count as loading");
    } finally {
      r.unmount();
      removeSWR(swrKey(inst.id, "_root", "workspaces"));
    }
  });

  it("reports workspacesLoading while booting with no cache", async () => {
    removeSWR(swrKey(inst.id, "_root", "workspaces"));
    let tree: ReturnType<typeof useSidebarTree> | null = null;
    const r = await renderInDom(React.createElement(Harness, {
      status: { is_running: false, state: "starting", port: 0 },
      capture: (t) => { tree = t; },
    }));
    try {
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      assert.ok(tree, "tree not captured");
      assert.equal((tree as unknown as ReturnType<typeof useSidebarTree>).workspaces.length, 0);
      assert.equal((tree as unknown as ReturnType<typeof useSidebarTree>).workspacesLoading, true, "booting serve without cache must read as loading");
    } finally {
      r.unmount();
    }
  });

  it("persists workspaces/personas/sessions lanes into localStorage", () => {
    const srcText = readFileSync("src/hooks/useSidebarTree.ts", "utf-8");
    const wsLane = srcText.match(/swrKey\(inst\.id, "_root", "workspaces"\)[\s\S]{0,400}persist: "local"/);
    assert.ok(wsLane, "workspaces lane does not persist to localStorage");
    const personaLane = srcText.match(/listPersonas\(inst, ws\)[\s\S]{0,140}persist: "local"/);
    assert.ok(personaLane, "personas lane does not persist to localStorage");
    const sessionLane = srcText.match(/listSessions\(inst, ws, persona\)[\s\S]{0,120}persist: "local"/);
    assert.ok(sessionLane, "sessions lane does not persist to localStorage");
  });
});

describe("W20A useInstances boot state preservation", () => {
  it("seeds an optimistic starting row and never lets the poll flip starting to lost/stopped", () => {
    const hook = readFileSync("src/hooks/useInstances.ts", "utf-8");
    assert.ok(hook.includes('state: "starting", port: 0'), "optimistic starting row missing");
    assert.ok(hook.includes('if (prev.local?.state === "starting") return prev;'), "repoint-null path overwrites starting");
    assert.ok(hook.includes('prev[inst.id]?.state === "starting"'), "gateway probe path overwrites starting");
  });
});
