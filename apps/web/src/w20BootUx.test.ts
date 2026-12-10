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
  it("shows calm boot state and hides the create CTA while loading", async () => {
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
      assert.ok(r.text().includes("Starting Klanker…"), "loading headline missing");
      assert.ok(r.text().includes("Connecting local host…"), "connecting hint missing");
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
      assert.ok(!r.text().includes("Starting Klanker…"), "loading headline leaked");
    } finally {
      r.unmount();
    }
  });

  it("renders centered Klanker identity without redundant status cards and adapts starters to repo vs general workspaces", async () => {
    const rGeneral = await renderInDom(React.createElement(OnboardingEmpty, {
      workspace: "mainpc",
      persona: "Nova",
      personaRole: "Research partner",
      hasWorkspace: true,
      hasPersona: true,
      hasRepo: false,
      pendingApprovals: 0,
      openHandoffs: 0,
      onPrompt: () => {},
      onNewWorkspace: () => {},
    }));
    try {
      assert.ok(rGeneral.text().includes("Nova"), "Klanker name missing");
      assert.ok(rGeneral.text().includes("Research partner"), "Klanker role missing");
      assert.equal(rGeneral.text().toLowerCase().includes("local shell"), false, "redundant local shell status leaked");
      assert.equal(rGeneral.text().toLowerCase().includes("klanker workbench"), false, "boilerplate workbench header leaked");
      assert.ok(rGeneral.text().includes("Summarize notes"), "general starter missing");
      assert.equal(rGeneral.text().includes("Run checks"), false, "repo starter leaked into general workspace");
    } finally {
      rGeneral.unmount();
    }

    const rRepo = await renderInDom(React.createElement(OnboardingEmpty, {
      workspace: "klanker",
      persona: "Coder",
      hasWorkspace: true,
      hasPersona: true,
      hasRepo: true,
      pendingApprovals: 1,
      openHandoffs: 2,
      onPrompt: () => {},
      onNewWorkspace: () => {},
    }));
    try {
      assert.ok(rRepo.text().includes("Recent changes"), "repo starter missing");
      assert.ok(rRepo.text().includes("1 approval waiting"), "pending approval pill missing");
      assert.ok(rRepo.text().includes("2 open handoffs"), "open handoff pill missing");
    } finally {
      rRepo.unmount();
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

  it("prefetches hosts for non-local workspaces on load, never for local ones", async () => {
    const w27inst = { id: "w27prefetch", kind: "local", label: "local" } as unknown as KlankerInstance;
    const wsKey = swrKey(w27inst.id, "_root", "workspaces");
    removeSWR(wsKey);
    removeSWR(swrKey(w27inst.id, "alpha27", "hosts"));
    removeSWR(swrKey(w27inst.id, "solo27", "hosts"));
    const fetched: string[] = [];
    const origFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      fetched.push(url);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url === "/v1/workspaces") {
        return json({ workspaces: [
          { id: "alpha27", label: "Alpha", sync_policy: "synced", sync_hosts: ["dev-a"] },
          { id: "solo27", label: "Solo", sync_policy: "local" },
        ] });
      }
      if (url.includes("/hosts")) return json({ workspace: "alpha27", hosts: [{ device_id: "dev-a" }, { device_id: "dev-b" }], self_device_id: "dev-a" });
      return json({ personas: [] });
    };
    function Harness27(props: { capture: (tree: ReturnType<typeof useSidebarTree>) => void }) {
      const [, setSelWs] = useState("");
      const evCache = useRef(new Map<string, ChatMessage[]>());
      const tree = useSidebarTree({
        activeInstance: w27inst,
        status: { is_running: true, state: "running", port: 1 } as import("./types/klanker.ts").ProcessStatus,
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
    let tree: ReturnType<typeof useSidebarTree> | null = null;
    const r = await renderInDom(React.createElement(Harness27, { capture: (t) => { tree = t; } }));
    try {
      await act(async () => new Promise((res) => setTimeout(res, 80)));
      const hostsFetches = fetched.filter((u) => u.includes("/hosts"));
      assert.ok(hostsFetches.some((u) => u.includes("/v1/workspaces/alpha27/hosts")), "synced workspace hosts not prefetched on load");
      assert.ok(!hostsFetches.some((u) => u.includes("solo27")), "local workspace hosts must stay lazy");
      assert.ok(tree, "tree not captured");
      const hosts = (tree as unknown as ReturnType<typeof useSidebarTree>).wsHosts["alpha27"];
      assert.ok(hosts, "prefetched hosts never landed in wsHosts state");
      assert.equal(hosts?.hosts.length, 2, "cloud count must reflect fetched members, not sync_hosts");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = origFetch;
      removeSWR(wsKey);
      removeSWR(swrKey(w27inst.id, "alpha27", "hosts"));
    }
  });

  it("loads implicit workspace threads before a click and leaves a named workspace lazy", async () => {
    const eagerInst = { id: "eager-default", kind: "local", label: "local" } as unknown as KlankerInstance;
    const wsKey = swrKey(eagerInst.id, "_root", "workspaces");
    removeSWR(wsKey);
    const fetched: string[] = [];
    const origFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      fetched.push(url);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.endsWith("/v1/workspaces")) {
        return json({ workspaces: [
          { id: "alpha", label: "Alpha", sync_policy: "local" },
          { id: "default", label: "default", sync_policy: "local" },
        ] });
      }
      if (url.includes("/v1/personas")) {
        const ws = new URL(url, "http://localhost").searchParams.get("workspace");
        if (ws === "default") return json({ personas: [{ id: "default", name: "Nova" }] });
        return json({ personas: [] });
      }
      if (url.includes("/sessions")) return json({ sessions: [{ id: "s1", title: "hello" }] });
      return json({ hosts: [], personas: {} });
    };
    function HarnessEager(props: { capture: (tree: ReturnType<typeof useSidebarTree>) => void }) {
      const [, setSelWs] = useState("");
      const evCache = useRef(new Map<string, ChatMessage[]>());
      const tree = useSidebarTree({
        activeInstance: eagerInst,
        status: { is_running: true, state: "running", port: 1 } as import("./types/klanker.ts").ProcessStatus,
        chats: {},
        setSelWs,
        setWsNote: () => {},
        evCache,
        onResetApprovals: () => {},
        selWs: "alpha",
      });
      props.capture(tree);
      return null;
    }
    let tree: ReturnType<typeof useSidebarTree> | null = null;
    const r = await renderInDom(React.createElement(HarnessEager, { capture: (t) => { tree = t; } }));
    try {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const sessions = fetched.some((url) => url.includes("/workspaces/default/personas/default/sessions"));
        if (sessions) break;
        await act(async () => new Promise((res) => setTimeout(res, 40)));
      }
      assert.ok(fetched.some((url) => url.includes("/v1/personas?workspace=default")), "implicit personas were not loaded");
      assert.ok(fetched.some((url) => url.includes("/workspaces/default/personas/default/sessions")), "implicit sessions were not loaded");
      assert.ok(!fetched.some((url) => url.includes("workspace=alpha")), "named workspace personas were not left lazy");
      assert.ok(!fetched.some((url) => url.includes("/workspaces/alpha/")), "named workspace sessions were not left lazy");
      assert.ok(tree, "tree not captured");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = origFetch;
      removeSWR(wsKey);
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
