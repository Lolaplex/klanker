import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { useSidebarTree } from "./hooks/useSidebarTree.ts";
import { clearSWRCache, peekSWR, swrKey } from "./services/swrCache.ts";
import { sessionListKey } from "./services/sessionCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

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
    root,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 30) => act(async () => new Promise((res) => setTimeout(res, ms)));

function instance(id: string, host: string): KlankerInstance {
  return {
    id,
    kind: "local",
    name: "klanker",
    workspace: "",
    endpoint: { base_url: host },
  } as unknown as KlankerInstance;
}

function hookArgs(inst: KlankerInstance, selWs: string, setSelWs: React.Dispatch<React.SetStateAction<string>>) {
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

function workspaceRows() {
  return [
    { id: "alpha", label: "Alpha", sync_policy: "shared", sync_hosts: ["hub"] },
    { id: "beta", label: "Beta", sync_policy: "shared", sync_hosts: ["hub"] },
  ];
}

beforeEach(() => {
  clearSWRCache();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("sidebar single-roundtrip bootstrap", () => {
  it("hydrates the complete sidebar from one /v1/sidebar request", async () => {
    const inst = instance("bootstrap200", "http://sidebar200.test");
    const payload = {
      ok: true,
      active_workspace: "alpha",
      workspaces: workspaceRows(),
      personas: [
        { id: "nova", name: "Nova" },
        { id: "rex", name: "Rex" },
        { id: "zero", name: "Zero" },
      ],
      sessions_by_persona: {
        nova: [{ id: "ses_nova", title: "nova chat", last_active: "2026-12-17T10:00:00Z" }],
        rex: [{ id: "ses_rex", goal: "rex goal", last_active: "2026-12-17T10:01:00Z", last_message: "rex update" }],
        zero: [{ id: "ses_zero", last_active: "2026-12-17T10:02:00Z" }],
      },
      hosts_by_workspace: {
        alpha: {
          workspace: "alpha",
          sync_policy: "shared",
          owner: "dev-owner",
          default_host: "dev-owner",
          hub_offline: false,
          hosts: [{ device_id: "dev-owner", label: "owner", role: "owner", self: true, online: true, via: "local", last_seen: 1, status: "online", leases: [] }],
        },
        beta: [{ device_id: "dev-beta", label: "beta host", role: "member", self: false, online: true, via: "hub", last_seen: 2, status: "online", leases: [] }],
      },
      inbox_counts: {
        alpha: 3,
        beta: 2,
      },
    };
    const fetchStub = installFetch((url) => {
      if (url.pathname === "/v1/sidebar") return json(payload);
      return json({ error: `unexpected follow-up ${url.pathname}${url.search}` }, 500);
    });

    let tree = null as unknown as ReturnType<typeof useSidebarTree>;
    function Probe() {
      const [sel, setSel] = useState("alpha");
      tree = useSidebarTree(hookArgs(inst, sel, setSel));
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await flush(60);
      assert.deepEqual(fetchStub.calls, ["/v1/sidebar?workspace=alpha"], "bootstrap was not exactly one HTTP request");
      assert.deepEqual(tree.workspaces.map((w) => w.id), ["alpha", "beta"]);
      assert.equal(tree.workspacesLoaded, true);
      assert.deepEqual(tree.treePersonas.alpha?.map((p) => p.id), ["nova", "rex", "zero"]);
      assert.equal(tree.serverSessions["alpha nova"]?.[0]?.title, "nova chat");
      assert.equal(tree.serverSessions["alpha rex"]?.[0]?.goal, "rex goal");
      assert.equal(tree.sessionsLoadingByPersona["alpha nova"], undefined);
      assert.equal(tree.sessionsLoadingByPersona["alpha rex"], undefined);
      assert.equal(tree.serverSessions["alpha zero"]?.[0]?.id, "ses_zero");
      assert.equal(tree.sessionsLoadingByPersona["alpha zero"], undefined);
      assert.equal(tree.wsHosts.alpha?.workspace, "alpha");
      assert.equal(tree.wsHosts.alpha?.hosts.length, 1);
      assert.equal(tree.wsHosts.beta?.workspace, "beta");
      assert.equal(tree.wsHosts.beta?.hosts[0]?.device_id, "dev-beta");
      assert.deepEqual(tree.personaCounts.alpha, {});
      assert.deepEqual(tree.personaCounts.beta, {});
      assert.equal(tree.workspaceInboxCounts.alpha, 3);
      assert.equal(tree.workspaceInboxCounts.beta, 2);
      assert.ok(window.localStorage.getItem(swrKey(inst.id, "_root", "workspaces")), "workspaces SWR lane not persisted");
      assert.ok(window.localStorage.getItem(swrKey(inst.id, "alpha", "personas")), "personas SWR lane not persisted");
      assert.ok(window.localStorage.getItem(sessionListKey(inst.id, "alpha", "nova")), "session SWR lane not persisted");
      assert.ok(window.sessionStorage.getItem(swrKey(inst.id, "alpha", "hosts")), "hosts SWR lane not persisted");
      assert.ok(window.sessionStorage.getItem(swrKey(inst.id, "alpha", "inbox")), "inbox SWR lane not persisted");
      assert.equal(peekSWR<number>(swrKey(inst.id, "alpha", "inbox")), 3, "numeric inbox total was not persisted losslessly");

      await act(async () => {
        tree.refreshWorkspaces();
        tree.refreshPersonas(undefined, { force: true });
        tree.refreshSessions();
        tree.refreshHosts();
        tree.refreshInbox();
      });
      await flush(70);
      assert.deepEqual(fetchStub.calls, ["/v1/sidebar?workspace=alpha", "/v1/sidebar?workspace=alpha"], "full sidebar refresh was not exactly one follow-up HTTP request");
    } finally {
      r.unmount();
      fetchStub.restore();
    }
  });

  it("falls back after a 404 and never retries /v1/sidebar for that relay", async () => {
    const inst = instance("bootstrap404", "http://sidebar404.test");
    let sidebarCalls = 0;
    const fetchStub = installFetch((url) => {
      if (url.pathname === "/v1/sidebar") {
        sidebarCalls += 1;
        return json({ error: "not found" }, 404);
      }
      if (url.pathname === "/v1/workspaces") return json({ workspaces: workspaceRows() });
      if (url.pathname === "/v1/personas") {
        const ws = url.searchParams.get("workspace") || "";
        return json({ personas: [{ id: "default", name: `${ws} persona` }] });
      }
      if (url.pathname === "/v1/workspaces/alpha/personas/default/sessions") return json({ sessions: [{ id: "ses_alpha", title: "alpha chat" }] });
      if (url.pathname === "/v1/workspaces/beta/personas/default/sessions") return json({ sessions: [{ id: "ses_beta", title: "beta chat" }] });
      if (url.pathname.endsWith("/hosts")) return json({ hosts: [] });
      if (url.pathname.endsWith("/inbox")) return json({ personas: {}, recent: [] });
      return json({ ok: true });
    });

    let tree = null as unknown as ReturnType<typeof useSidebarTree>;
    let setWorkspace: React.Dispatch<React.SetStateAction<string>> = () => {};
    function Probe() {
      const [sel, setSel] = useState("alpha");
      setWorkspace = setSel;
      tree = useSidebarTree(hookArgs(inst, sel, setSel));
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await flush(70);
      assert.equal(sidebarCalls, 1, "initial boot did not probe /v1/sidebar exactly once");
      assert.ok(fetchStub.calls.some((call) => call === "/v1/workspaces"), "legacy workspaces fallback missing");
      assert.ok(fetchStub.calls.some((call) => call.startsWith("/v1/personas?") && call.includes("workspace=alpha")), "legacy alpha personas fallback missing");
      assert.ok(fetchStub.calls.some((call) => call === "/v1/workspaces/alpha/personas/default/sessions"), "legacy alpha sessions fallback missing");
      assert.equal(tree.serverSessions["alpha default"]?.[0]?.title, "alpha chat");

      await act(async () => setWorkspace("beta"));
      await flush(70);
      assert.equal(sidebarCalls, 1, "workspace switch retried a known-404 sidebar endpoint");
      assert.ok(fetchStub.calls.some((call) => call.startsWith("/v1/personas?") && call.includes("workspace=beta")), "beta personas fallback missing");
      assert.ok(fetchStub.calls.some((call) => call === "/v1/workspaces/beta/personas/default/sessions"), "beta sessions fallback missing");
      assert.equal(tree.serverSessions["beta default"]?.[0]?.title, "beta chat");

      await act(async () => tree.refreshWorkspaces());
      await flush(50);
      assert.equal(sidebarCalls, 1, "manual refresh retried a known-404 sidebar endpoint");
    } finally {
      r.unmount();
      fetchStub.restore();
    }
  });
});
