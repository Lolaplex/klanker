import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { applySyncReactivity, syncReactivityEffect, workspaceCollisionNotice, type SyncReactivityTree } from "./syncReactivity.ts";
import {
  clearSWRCache,
  fetchSWR,
  invalidateSWRDomain,
  peekSWR,
  swrKey,
  writeSWR,
} from "./services/swrCache.ts";
import { sessionEventsKey, sessionListKey } from "./services/sessionCache.ts";
import { useChatSync } from "./hooks/useChatSync.ts";
import type { ChatBucket, TurnBusy } from "./chatBuckets.ts";
import type { KlankerInstance, RelayEvent } from "./types/klanker.ts";

// klanker#184 (W15-02): sync-originated SSE events — store.changed /
// session.changed / workspace.changed — must invalidate the SWR cache and
// refresh sidebar lanes live. Before the fix, store.changed was a literal
// no-op in App.tsx and users pressed Ctrl+R after waiting out the 60s tick.

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const ev = (kind: string, workspace = "", payload: Record<string, unknown> = {}): RelayEvent => ({
  id: 1,
  kind,
  workspace,
  ts: 1,
  payload,
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return jsonRes(out ?? { ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

const flush = async (ms = 30) => act(async () => new Promise((res) => setTimeout(res, ms)));

/** useSidebarTree double: records exactly which refreshes the executor fired. */
function recordingTree() {
  const tree = {
    workspaces: 0,
    sessions: [] as (readonly (string | undefined)[])[],
    refreshWorkspaces() { tree.workspaces += 1; },
    refreshSessions(ws?: string, persona?: string) { tree.sessions.push([ws, persona] as const); },
  };
  return tree as typeof tree & SyncReactivityTree;
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("syncReactivityEffect mapping (pure)", () => {
  it("store.changed stales sessions+personas and refreshes session rows", () => {
    const eff = syncReactivityEffect(ev("store.changed", "alpha", { source: "sync", applied: 4 }));
    assert.ok(eff, "store.changed must map to an effect");
    assert.deepEqual(eff.domains, ["sessions", "personas"]);
    assert.equal(eff.refreshSessions, true);
    assert.equal(eff.refreshWorkspaces, false);
    assert.equal(eff.workspace, "alpha");
  });

  it("session.changed stales sessions and carries the persona scope", () => {
    const eff = syncReactivityEffect(ev("session.changed", "alpha", { persona: "coder" }));
    assert.ok(eff);
    assert.deepEqual(eff.domains, ["sessions"]);
    assert.equal(eff.refreshSessions, true);
    assert.equal(eff.persona, "coder");
    assert.equal(eff.workspace, "alpha");
  });

  it("workspace.changed stales all three lanes and refreshes the workspace list", () => {
    const eff = syncReactivityEffect(ev("workspace.changed", "alpha", { action: "announce", source: "sync" }));
    assert.ok(eff);
    assert.deepEqual(eff.domains, ["workspaces", "personas", "sessions", "archive"]);
    assert.equal(eff.refreshWorkspaces, true);
    assert.equal(eff.refreshSessions, false);
  });

  it("sync.state stales the shared sync-status lane and repaints workspace badges", () => {
    const eff = syncReactivityEffect(ev("sync.state", "alpha", { phase: "bootstrapping", synced_count: 4, total_count: 7 }));
    assert.ok(eff, "sync.state must map to a live sync-status effect");
    assert.deepEqual(eff.domains, ["sync"]);
    assert.equal(eff.refreshWorkspaces, true);
    assert.equal(eff.refreshSessions, false);
    assert.equal(eff.workspace, "alpha");
  });

  it("unrelated kinds map to null", () => {
    assert.equal(syncReactivityEffect(ev("approval.changed", "alpha")), null);
    assert.equal(syncReactivityEffect(ev("inbox.changed", "alpha")), null);
    assert.equal(syncReactivityEffect(ev("", "alpha")), null);
  });

  it("device and hub events stale the devices domain without dropping rows", () => {
    for (const kind of ["device.changed", "device.connected", "hub.changed", "hub.connected"]) {
      const eff = syncReactivityEffect(ev(kind, "alpha"));
      assert.ok(eff, `${kind} must map`);
      assert.deepEqual(eff.domains, ["devices"]);
      assert.equal(eff.refreshSessions, false);
      assert.equal(eff.refreshWorkspaces, false);
    }
  });

  it("provider/specialist/mission/job events stale their instant-view domains", () => {
    assert.deepEqual(syncReactivityEffect(ev("provider.changed", "alpha"))?.domains, ["providers"]);
    assert.deepEqual(syncReactivityEffect(ev("specialist.changed", "alpha"))?.domains, ["specialists"]);
    assert.deepEqual(syncReactivityEffect(ev("mission.updated", "alpha"))?.domains, ["missions", "mission-jobs"]);
    const job = syncReactivityEffect(ev("job.progress", "alpha"));
    assert.ok(job);
    assert.deepEqual(job.domains, ["missions", "mission-jobs"]);
    assert.equal(job.refreshSessions, true);
  });

  it("store.changed uses entity/attr hints to stale mission, specialist, profile, device, and provider lanes", () => {
    const eff = syncReactivityEffect(ev("store.changed", "alpha", {
      source: "sync",
      entities: ["mission:m1", "specialist:qa", "mem:u_1", "device:dev-1", "provider:openai"],
    }));
    assert.ok(eff);
    for (const domain of ["sessions", "personas", "missions", "specialists", "profile", "devices", "providers"]) {
      assert.ok(eff.domains.includes(domain), `${domain} missing from ${eff.domains.join(",")}`);
    }
  });
});

describe("SWR invalidation mechanics behind the effect", () => {
  it("store.changed domains stale the session list AND the open-chat events lane", async () => {
    // Seed the two cache lanes the sync events must reach: the sidebar
    // session list and the per-session events feed useChatSync reconciles.
    const listKey = sessionListKey(inst.id, "alpha", "default");
    const eventsKey = sessionEventsKey(inst.id, "alpha", "default", "s1");
    writeSWR(listKey, [{ id: "s1" }], { persist: "session" });
    writeSWR(eventsKey, [{ type: "message", ts: "2026-11-22T10:00:00Z", metadata: { role: "user", content: "hi" } }], { persist: "session" });

    // Fresh cache: fetchers are never hit.
    let listFetches = 0;
    let eventsFetches = 0;
    const listFetcher = async () => { listFetches++; return [{ id: "s1" }]; };
    const eventsFetcher = async () => { eventsFetches++; return []; };
    await fetchSWR(listKey, listFetcher, { ttlMs: 30_000 });
    await fetchSWR(eventsKey, eventsFetcher, { ttlMs: 15_000 });
    assert.equal(listFetches, 0);
    assert.equal(eventsFetches, 0);

    // Run the exact executor App.tsx wires into the SSE handler, with a
    // recording tree double standing in for useSidebarTree.
    const tree = recordingTree();
    const handled = applySyncReactivity(ev("store.changed", "alpha", { source: "sync" }), tree);
    assert.equal(handled, true);
    assert.deepEqual(tree.sessions, [["alpha", undefined]], "sidebar session rows never refreshed");

    // Stale now: both lanes revalidate on the next fetchSWR — cached data
    // is served while the background revalidation fires the fetcher.
    await fetchSWR(listKey, listFetcher, { ttlMs: 30_000 });
    await fetchSWR(eventsKey, eventsFetcher, { ttlMs: 15_000 });
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(listFetches, 1, "sidebar session list never revalidated");
    assert.equal(eventsFetches, 1, "open-chat events lane never revalidated");
    // The events lane is domain `sessions:events:<persona>:<session>` — the
    // domain match must reach it through the `sessions` prefix exactly.
    assert.ok(eventsKey.includes("sessions:events"), eventsKey);
  });

  it("workspace.changed domains also stale the workspaces root and archive lanes", async () => {
    const wsKey = swrKey(inst.id, "_root", "workspaces");
    const archiveKey = swrKey(inst.id, "alpha", "archive");
    writeSWR(wsKey, [{ id: "alpha" }], { persist: "session" });
    writeSWR(archiveKey, { workspaces: [], personas: [] }, { persist: "session" });
    let fetches = 0;
    let archiveFetches = 0;
    const fetcher = async () => { fetches++; return [{ id: "alpha" }]; };
    const archiveFetcher = async () => { archiveFetches++; return { workspaces: [], personas: [] }; };
    await fetchSWR(wsKey, fetcher, { ttlMs: 30_000 });
    await fetchSWR(archiveKey, archiveFetcher, { ttlMs: 30_000 });
    assert.equal(fetches, 0);
    assert.equal(archiveFetches, 0);
    const tree = recordingTree();
    applySyncReactivity(ev("workspace.changed", "alpha", { action: "archive", source: "sync" }), tree);
    assert.equal(tree.workspaces, 1, "sidebar workspace list never refreshed");
    await fetchSWR(wsKey, fetcher, { ttlMs: 30_000 });
    await fetchSWR(archiveKey, archiveFetcher, { ttlMs: 30_000 });
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(fetches, 1, "workspace list never revalidated after ws lifecycle change");
    assert.equal(archiveFetches, 1, "ArchivePanel lane never revalidated after ws lifecycle change");
  });

  it("sync.state marks the sync status cache stale without clearing its visible value", async () => {
    const key = swrKey(inst.id, "_root", "sync:status");
    writeSWR(key, { ok: true, phase: "synced", synced_count: 7, total_count: 7 }, { persist: "session" });
    let fetches = 0;
    const fetcher = async () => { fetches++; return { ok: true, phase: "bootstrapping", synced_count: 4, total_count: 7 }; };
    await fetchSWR(key, fetcher, { ttlMs: 30_000 });
    assert.equal(fetches, 0, "fresh sync status cache unexpectedly refetched");

    const tree = recordingTree();
    assert.equal(applySyncReactivity(ev("sync.state", "alpha", { phase: "bootstrapping" }), tree), true);
    assert.equal(tree.workspaces, 1, "workspace badge lanes never repainted");
    assert.ok(peekSWR(key), "sync state invalidation cleared the visible cached status");
    const visible = await fetchSWR(key, fetcher, { ttlMs: 30_000 });
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(fetches, 1, "sync status lane never revalidated after sync.state");
    assert.ok(visible, "visible cached status missing during background revalidation");
  });

  it("session.changed refreshes session rows scoped to the payload persona", () => {
    const tree = recordingTree();
    applySyncReactivity(ev("session.changed", "alpha", { persona: "coder" }), tree);
    assert.deepEqual(tree.sessions, [["alpha", "coder"]]);
    assert.equal(tree.workspaces, 0);
  });
});

describe("useChatSync open-chat reconciliation on sync events", () => {
  type HarnessProps = { chat: { id: string; session: string; messages: never[] } };
  function harness(setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>>) {
    const chatsRef = { current: {} as Record<string, ChatBucket> };
    const turnBusyRef = { current: {} as Record<string, TurnBusy> };
    const evCache = { current: new Map() };
    return function Probe({ chat }: HarnessProps) {
      useChatSync({
        activeInstance: inst,
        openChat: chat,
        selKey: "alpha default",
        selWs: "alpha",
        selPersona: "default",
        setChats,
        turnBusyRef,
        evCache: evCache as never,
        setSessionTitles: () => {},
        setStreamStatus: () => {},
      });
      return null;
    };
  }

  it("invalidateSWRDomain('sessions') revalidates the open chat's events without a reload", async () => {
    const events = [
      { type: "message", ts: "2026-11-22T10:00:00Z", metadata: { role: "user", content: "hi" } },
      { type: "message", ts: "2026-11-22T10:00:05Z", metadata: { role: "assistant", content: "moin" } },
    ];
    const stub = stubFetch((url) => {
      if (url.includes("/sessions/s1")) return { ok: true, events };
      return { ok: true, lines: [] };
    });
    let chatState: Record<string, ChatBucket> = {
      "alpha default": { openId: "c1", items: [{ id: "c1", session: "s1", messages: [] }] },
    };
    const setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>> = (next) => {
      chatState = typeof next === "function" ? next(chatState) : next;
    };
    try {
      const Probe = harness(setChats);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      await act(async () => {
        root.render(React.createElement(Probe, { chat: { id: "c1", session: "s1", messages: [] } }));
      });
      await flush();
      const eventsCalls = () => stub.calls.filter((c) => c.url.includes("/sessions/s1")).length;
      assert.equal(eventsCalls(), 1, "initial mount must pull the session events once");

      // A sync store.changed lands: App.tsx invalidates the sessions domain.
      // The open chat must revalidate from the server — before the fix the
      // subscriber only re-read the stale cache and nothing moved until the
      // tail-ts poll (which never sees store-only sync writes at all).
      act(() => {
        invalidateSWRDomain("sessions");
      });
      await flush();
      assert.ok(eventsCalls() >= 2, `sync invalidation never revalidated the open chat (calls=${eventsCalls()})`);

      // Burst discipline: a rapid burst of invalidations must not multiply
      // fetches — the in-flight revalidation promise is shared.
      const before = eventsCalls();
      act(() => {
        invalidateSWRDomain("sessions");
        invalidateSWRDomain("sessions");
        invalidateSWRDomain("sessions");
      });
      await flush();
      assert.ok(eventsCalls() - before <= 2, `burst spammed fetches: +${eventsCalls() - before}`);
      act(() => root.unmount());
      host.remove();
    } finally {
      stub.restore();
    }
  });

  it("does not revalidate before any invalidation (baseline quiet)", async () => {
    const events = [
      { type: "message", ts: "2026-11-22T10:00:00Z", metadata: { role: "user", content: "hi" } },
      { type: "message", ts: "2026-11-22T10:00:05Z", metadata: { role: "assistant", content: "moin" } },
    ];
    const stub = stubFetch((url) => {
      if (url.includes("/sessions/s1")) return { ok: true, events };
      return { ok: true, lines: [] };
    });
    let chatState: Record<string, ChatBucket> = {
      "alpha default": { openId: "c1", items: [{ id: "c1", session: "s1", messages: [] }] },
    };
    const setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>> = (next) => {
      chatState = typeof next === "function" ? next(chatState) : next;
    };
    try {
      const Probe = harness(setChats);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      await act(async () => {
        root.render(React.createElement(Probe, { chat: { id: "c1", session: "s1", messages: [] } }));
      });
      await flush();
      const calls = stub.calls.filter((c) => c.url.includes("/sessions/s1")).length;
      // settling into the idle state must not loop fetches — a writeSWR
      // notify re-entering run() resolves against the fresh cache.
      await flush(60);
      const later = stub.calls.filter((c) => c.url.includes("/sessions/s1")).length;
      assert.equal(later, calls, `fetch loop detected: ${calls} -> ${later}`);
      assert.equal(calls, 1);
      act(() => root.unmount());
      host.remove();
    } finally {
      stub.restore();
    }
  });
});

// klanker#186 (W15-04): a refused share adoption must never fail silently —
// the pure notice mapper feeds the non-blocking Klanker toast in App.
describe("workspaceCollisionNotice", () => {
  it("maps collision events to a human notice with ws/label/hub", () => {
    const msg = workspaceCollisionNotice(ev("workspace.changed", "default", {
      action: "collision", source: "sync", ws: "default",
      label: "online", hub: "hub1",
    }));
    assert.ok(msg);
    assert.match(msg as string, /collision/i);
    assert.match(msg as string, /online/);
    assert.match(msg as string, /default/);
    assert.match(msg as string, /hub1/);
    assert.match(msg as string, /Nothing merged/);
  });

  it("ignores non-collision and non-workspace events", () => {
    assert.equal(workspaceCollisionNotice(ev("workspace.changed", "w", {
      action: "announce", source: "sync",
    })), null);
    assert.equal(workspaceCollisionNotice(ev("store.changed", "w", {
      action: "collision",
    })), null);
  });

  it("falls back to the event workspace when payload.ws missing", () => {
    const msg = workspaceCollisionNotice(ev("workspace.changed", "w9", {
      action: "collision", hub: "h2",
    }));
    assert.ok(msg?.includes("w9"));
    assert.ok(msg?.includes("h2"));
  });
});

describe("useChatSync finished turns stay finished", () => {
  it("ignores bookkeeping rows after the answer, keeps a pending turn live", async () => {
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const run = async (events: unknown[]) => {
      clearSWRCache();
      const stub = stubFetch((url) => (url.includes("/sessions/s9") ? { ok: true, events } : { ok: true, lines: [] }));
      let remote = false;
      const seen: boolean[] = [];
      function Probe() {
        remote = useChatSync({
          activeInstance: inst,
          openChat: { id: "c9", session: "s9", messages: [] },
          selKey: "alpha default",
          selWs: "alpha",
          selPersona: "default",
          setChats: () => {},
          turnBusyRef: { current: {} },
          evCache: { current: new Map() } as never,
          setSessionTitles: () => {},
          setStreamStatus: () => {},
        }).remoteActive;
        seen.push(remote);
        return null;
      }
      const host = document.createElement("div");
      const root = createRoot(host);
      try {
        await act(async () => root.render(React.createElement(Probe)));
        await flush();
        return seen;
      } finally {
        act(() => root.unmount());
        stub.restore();
      }
    };
    const user = { type: "message", ts: at(-9000), metadata: { role: "user", content: "go" } };
    const answer = { type: "message", ts: at(-5000), metadata: { role: "assistant", content: "done" } };
    const finished = await run([user, answer, { type: "route.decided", ts: at(-4000), metadata: {} }]);
    assert.ok(!finished.includes(true), "a finished turn must never flip to live");
    const pending = await run([user, { type: "tool_call", ts: at(-4000), metadata: {} }]);
    assert.ok(pending.includes(true), "an open turn is still shown as live");
  });
});
