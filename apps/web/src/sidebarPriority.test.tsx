import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { useSidebarTree } from "./hooks/useSidebarTree.ts";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache, invalidateSWR } from "./services/swrCache.ts";
import { sessionListKey } from "./services/sessionCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function deferredResponse() {
  let resolve: (response: Response) => void = () => {};
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function urlOf(input: unknown): URL {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  return new URL(raw, "http://localhost/");
}

function installFetch(handler: (url: URL) => Promise<Response> | Response) {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    calls.push(`${url.pathname}${url.search}`);
    return handler(url);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    root,
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 20) => act(async () => new Promise((res) => setTimeout(res, ms)));

function workspaceRows() {
  return [
    { id: "alpha", label: "Alpha", sync_policy: "shared", sync_hosts: ["hub"] },
    { id: "beta", label: "Beta", sync_policy: "shared", sync_hosts: ["hub"] },
  ];
}

function hookArgs(selWs: string, setSelWs: React.Dispatch<React.SetStateAction<string>>) {
  return {
    activeInstance: inst,
    status: { state: "running", is_running: true, port: 8787 },
    chats: {},
    setSelWs,
    setWsNote: () => {},
    evCache: { current: new Map() } as never,
    onResetApprovals: () => {},
    selWs,
  } as const;
}

beforeEach(() => {
  clearSWRCache();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("sidebar active-workspace priority", () => {
  it("requests active personas and sessions before inactive hosts, inbox, and personas", async () => {
    const alphaPersonas = deferredResponse();
    const alphaSessions = deferredResponse();
    const fetchStub = installFetch((url) => {
      if (url.pathname === "/v1/workspaces") return json({ workspaces: workspaceRows() });
      if (url.pathname === "/v1/personas") {
        const ws = url.searchParams.get("workspace");
        if (ws === "alpha") return alphaPersonas.promise;
        return json({ personas: [{ id: "default", name: `${ws} persona` }] });
      }
      if (url.pathname === "/v1/workspaces/alpha/personas/default/sessions") return alphaSessions.promise;
      if (url.pathname.endsWith("/hosts")) return json({ hosts: [] });
      if (url.pathname.endsWith("/inbox")) return json({ personas: {}, recent: [] });
      return json({ ok: true });
    });

    let tree = null as unknown as ReturnType<typeof useSidebarTree>;
    function Probe() {
      const [sel, setSel] = useState("alpha");
      tree = useSidebarTree(hookArgs(sel, setSel));
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await flush(5);
      assert.ok(fetchStub.calls.some((call) => call.startsWith("/v1/personas?") && call.includes("workspace=alpha")), "active personas fetch missing");
      assert.ok(tree, "sidebar tree hook did not mount");
      await act(async () => {
        tree!.expandWs("alpha");
        tree!.expandWs("beta");
      });
      await flush(5);
      assert.ok(!fetchStub.calls.some((call) => call.includes("workspace=beta")), "inactive personas leaked before active sessions");
      assert.ok(!fetchStub.calls.some((call) => call.includes("/hosts")), "hosts metadata leaked before active sessions");
      assert.ok(!fetchStub.calls.some((call) => call.includes("/inbox")), "inbox metadata leaked before active sessions");

      alphaPersonas.resolve(json({ personas: [{ id: "default", name: "Alpha" }] }));
      await flush(10);
      const sessionIndex = fetchStub.calls.findIndex((call) => call === "/v1/workspaces/alpha/personas/default/sessions");
      assert.ok(sessionIndex >= 0, "active session list was not requested after personas");
      assert.ok(!fetchStub.calls.some((call) => call.includes("/hosts") || call.includes("/inbox") || call.includes("workspace=beta")), "phase-2 metadata raced the active session fetch");

      alphaSessions.resolve(json({ sessions: [{ id: "ses_alpha", title: "alpha chat" }] }));
      await flush(40);
      const personaIndex = fetchStub.calls.findIndex((call) => call.startsWith("/v1/personas?") && call.includes("workspace=alpha"));
      const betaPersonaIndex = fetchStub.calls.findIndex((call) => call.includes("workspace=beta"));
      const betaHostsIndex = fetchStub.calls.findIndex((call) => call.includes("/v1/workspaces/beta/hosts"));
      const betaInboxIndex = fetchStub.calls.findIndex((call) => call.includes("/v1/workspaces/beta/inbox"));
      assert.ok(personaIndex >= 0 && personaIndex < sessionIndex, "active personas did not precede active sessions");
      assert.ok(betaPersonaIndex > sessionIndex, "inactive personas started before active sessions completed");
      assert.ok(betaHostsIndex > sessionIndex, "inactive hosts started before active sessions completed");
      assert.ok(betaInboxIndex > sessionIndex, "inactive inbox started before active sessions completed");
    } finally {
      r.unmount();
      fetchStub.restore();
    }
  });

  it("switching workspaces starts the new lane immediately and stale responses cannot chain old session loads", async () => {
    const alphaPersonas = deferredResponse();
    const betaPersonas = deferredResponse();
    const betaSessions = deferredResponse();
    const fetchStub = installFetch((url) => {
      if (url.pathname === "/v1/workspaces") return json({ workspaces: workspaceRows() });
      if (url.pathname === "/v1/personas") {
        const ws = url.searchParams.get("workspace");
        if (ws === "alpha") return alphaPersonas.promise;
        if (ws === "beta") return betaPersonas.promise;
      }
      if (url.pathname === "/v1/workspaces/beta/personas/default/sessions") return betaSessions.promise;
      if (url.pathname.endsWith("/hosts")) return json({ hosts: [] });
      if (url.pathname.endsWith("/inbox")) return json({ personas: {}, recent: [] });
      return json({ ok: true });
    });

    let tree = null as unknown as ReturnType<typeof useSidebarTree>;
    let setWorkspace: React.Dispatch<React.SetStateAction<string>> = () => {};
    function Probe() {
      const [sel, setSel] = useState("alpha");
      setWorkspace = setSel;
      tree = useSidebarTree(hookArgs(sel, setSel));
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await flush(5);
      assert.ok(fetchStub.calls.some((call) => call.includes("workspace=alpha")), "initial active personas fetch missing");
      await act(async () => setWorkspace("beta"));
      await flush(5);
      assert.ok(fetchStub.calls.some((call) => call.includes("workspace=beta")), "new active workspace personas did not start immediately");

      alphaPersonas.resolve(json({ personas: [{ id: "default", name: "Stale Alpha" }] }));
      await flush(15);
      assert.equal(fetchStub.calls.some((call) => call === "/v1/workspaces/alpha/personas/default/sessions"), false, "stale alpha response chained an alpha session load");

      betaPersonas.resolve(json({ personas: [{ id: "default", name: "Beta" }] }));
      await flush(10);
      assert.ok(fetchStub.calls.some((call) => call === "/v1/workspaces/beta/personas/default/sessions"), "new active workspace session load missing");
      assert.equal(tree?.treePersonas.beta?.[0]?.name, "Beta", "stale response overwrote the newly active workspace lane");
      betaSessions.resolve(json({ sessions: [{ id: "ses_beta", title: "beta chat" }] }));
      await flush(20);
    } finally {
      r.unmount();
      fetchStub.restore();
    }
  });

  it("tracks only first-load sessions and keeps cached rows visible during background revalidation", async () => {
    const personas = deferredResponse();
    const firstSessions = deferredResponse();
    const refreshSessions = deferredResponse();
    let sessionCalls = 0;
    const fetchStub = installFetch((url) => {
      if (url.pathname === "/v1/workspaces") return json({ workspaces: [workspaceRows()[0]] });
      if (url.pathname === "/v1/personas") return personas.promise;
      if (url.pathname === "/v1/workspaces/alpha/personas/default/sessions") {
        sessionCalls += 1;
        return sessionCalls === 1 ? firstSessions.promise : refreshSessions.promise;
      }
      if (url.pathname.endsWith("/hosts")) return json({ hosts: [] });
      if (url.pathname.endsWith("/inbox")) return json({ personas: {}, recent: [] });
      return json({ ok: true });
    });

    let tree = null as unknown as ReturnType<typeof useSidebarTree>;
    function Probe() {
      const [sel, setSel] = useState("alpha");
      tree = useSidebarTree(hookArgs(sel, setSel));
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await flush(5);
      personas.resolve(json({ personas: [{ id: "default", name: "Alpha" }] }));
      await flush(10);
      assert.equal(tree?.sessionsLoadingByPersona["alpha default"], true, "initial session fetch did not expose loading state");

      firstSessions.resolve(json({ sessions: [{ id: "ses_alpha", title: "cached chat" }] }));
      await flush(30);
      assert.equal(tree?.sessionsLoadingByPersona["alpha default"], undefined, "loading state did not clear after first load");
      assert.equal(tree?.serverSessions["alpha default"]?.[0]?.title, "cached chat", "first session rows missing");

      invalidateSWR(sessionListKey(inst.id, "alpha", "default"));
      await act(async () => tree!.refreshSessions("alpha", "default"));
      await flush(5);
      assert.ok(sessionCalls >= 2, "stale session cache did not revalidate in the background");
      assert.equal(tree?.sessionsLoadingByPersona["alpha default"], undefined, "background revalidation re-armed first-load loading state");
      assert.equal(tree?.serverSessions["alpha default"]?.[0]?.title, "cached chat", "background revalidation removed visible cached rows");

      refreshSessions.resolve(json({ sessions: [{ id: "ses_alpha", title: "revalidated chat" }] }));
      await flush(20);
      assert.equal(tree?.serverSessions["alpha default"]?.[0]?.title, "revalidated chat", "revalidated rows did not reconcile");
      assert.equal(tree?.sessionsLoadingByPersona["alpha default"], undefined, "loading state reappeared during SWR reconciliation");
    } finally {
      r.unmount();
      fetchStub.restore();
    }
  });

  it("renders Loading chats for first fetches and replaces it with real rows without an empty flicker", async () => {
    const base = {
      workspaces: [{ id: "alpha", label: "Alpha" }],
      wsHostsOf: () => undefined,
      personasOf: () => [{ id: "nova", name: "Nova" }],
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
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(
        <ContextMenuProvider>
          <KlankerList
            {...base}
            sessionRowsOf={() => undefined}
            sessionsLoadingByPersona={{ "alpha nova": true }}
          />
        </ContextMenuProvider> as never,
      ));
      assert.ok(document.body.textContent?.includes("Loading chats…"), "initial loading copy missing");
      assert.ok(document.querySelector('[data-testid="sessions-loading"]'), "session loading skeleton missing");

      const rows: SessionRow[] = [{ chatId: "c1", session: "ses1", label: "real chat", pending: false }];
      await act(async () => root.render(
        <ContextMenuProvider>
          <KlankerList
            {...base}
            sessionRowsOf={() => rows}
            sessionsLoadingByPersona={{}}
          />
        </ContextMenuProvider> as never,
      ));
      assert.ok(!document.querySelector('[data-testid="sessions-loading"]'), "loading skeleton remained after rows landed");
      assert.ok(document.body.textContent?.includes("real chat"), "real session row missing after loading completed");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
