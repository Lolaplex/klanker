import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { KlankerInstance, RelayEvent } from "./types/klanker.ts";
import { applySyncReactivity, type SyncReactivityTree } from "./syncReactivity.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { prefetchSWR, swrKey, useSWR } from "./hooks/useSWR.ts";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { UserProfileSettings } from "./components/UserProfileSettings.tsx";
import { SpecialistsTab } from "./components/SpecialistsTab.tsx";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "alpha",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type FetchHandler = (url: string, init?: RequestInit) => unknown | Promise<unknown>;

function stubFetch(handler: FetchHandler) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = await handler(url, init);
    if (out instanceof Response) return out;
    return jsonRes(out ?? { ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const settle = async (ms = 40) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function waitFor(check: () => boolean, timeoutMs = 1200): Promise<boolean> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await settle(20);
  }
  return true;
}

function appPayload(url: string, state: { fleetVersion: number; fleetGate: Promise<void> | null }): unknown | Promise<unknown> {
  const respond = async () => {
    if (url.includes("/v1/hub/links")) {
      return {
        links: [{ hub_id: "hub1", hub_url: "https://hub.example", device_id: "dev-me", label: "vps", connected_at: 1, connected: true }],
        legacy_owner_links: [],
        owner_link_nudge: { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" },
      };
    }
    if (url.includes("/v1/hub/devices")) {
      return { devices: [{ id: "dev-phone", label: "phone", host_id: "host-phone", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true }] };
    }
    if (url.includes("/v1/hub/leases")) return { leases: [] };
    if (url.endsWith("/v1/devices")) {
      if (state.fleetGate) await state.fleetGate;
      return {
        uid: "u_cached",
        devices: [{
          device_id: "dev-laptop",
          label: state.fleetVersion === 1 ? "laptop cached" : "laptop updated",
          status: "active",
          online: true,
          sync_mode: "full",
          excluded_workspaces: [],
        }],
      };
    }
    if (url.includes("/v1/host")) return { ok: true, host_id: "host-me", host_label: "devbox" };
    if (url.includes("/v1/workspaces/alpha/members/self/profile")) {
      return { ok: true, member: { id: "dev-self", role: "owner" }, profile: { display_name: "Felix Cached", language: "en", tone: "concise" } };
    }
    if (url.includes("/v1/klanker/user/memory/file")) return { ok: true, content: "cached private memory" };
    if (url.includes("/v1/klanker/user/memory")) return { ok: true, files: [{ path: "profile.md", bytes: 42 }] };
    if (url.includes("/v1/klanker/user")) return { ok: true, user: { id: "u_cached", display_name: "Felix", sync_policy: "local", sync_hosts: [] } };
    if (url.includes("/v1/workspaces/alpha/jobs")) return { ok: true, jobs: [] };
    if (url.includes("/v1/workspaces")) return { ok: true, workspaces: [{ id: "alpha", label: "Alpha" }] };
    if (url.includes("/v1/specialists")) {
      return {
        ok: true,
        workspace: [{ id: "qa", name: "QA Cached", role: "specialist", accepts_messages: true }],
        personal: [],
      };
    }
    return { ok: true };
  };
  return respond();
}

const callCount = (calls: { url: string }[], fragment: string) => calls.filter((call) => call.url.includes(fragment)).length;

const callPathCount = (calls: { url: string }[], path: string) => calls.filter((call) => {
  try {
    return new URL(call.url).pathname === path;
  } catch {
    return false;
  }
}).length;

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("perf-l1 universal SWR bootstrap", () => {
  it("prefetchSWR deduplicates in-flight work and gives useSWR a 0-ms first render", async () => {
    const key = swrKey("local", "_root", "devices:test-prefetch");
    let calls = 0;
    const releaser: { current?: () => void } = {};
    const gate = new Promise<void>((resolve) => {
      releaser.current = resolve;
    });
    const fetcher = async () => {
      calls += 1;
      await gate;
      return "warm rows";
    };

    prefetchSWR(key, fetcher, { ttlMs: 60_000 });
    prefetchSWR(key, fetcher, { ttlMs: 60_000 });
    prefetchSWR(key, fetcher, { ttlMs: 60_000 });
    assert.equal(calls, 1, "concurrent prefetches did not share one promise");
    releaser.current?.();
    await settle(20);

    let mountedFetches = 0;
    let firstRender: { data: string | undefined; hasData: boolean; isLoading: boolean } | null = null;
    function Probe() {
      const swr = useSWR(key, async () => {
        mountedFetches += 1;
        return "network rows";
      }, { ttlMs: 60_000 });
      if (!firstRender) firstRender = { data: swr.data, hasData: swr.hasData, isLoading: swr.isLoading };
      return <div>{swr.data || "loading"}</div>;
    }

    const rendered = await renderInDom(<Probe />);
    try {
      assert.deepEqual(firstRender, { data: "warm rows", hasData: true, isLoading: false });
      assert.equal(mountedFetches, 0, "fresh prefetched cache was fetched again on mount");
      assert.ok(document.body.textContent?.includes("warm rows"));
    } finally {
      rendered.unmount();
    }
  });

  it("revisiting Devices, Account, and Specialists paints cached rows without a loading flash or repeated list fetch", async () => {
    const state = { fleetVersion: 1, fleetGate: null as Promise<void> | null };
    const fx = stubFetch((url) => appPayload(url, state));
    try {
      const firstDevices = await renderInDom(<DevicesSyncTab instance={inst} />);
      await settle(80);
      assert.ok(document.querySelector('[data-device-row="dev-laptop"]'), "initial devices warm-up failed");
      firstDevices.unmount();

      const deviceCounts = ["/v1/devices", "/v1/hub/links", "/v1/hub/devices", "/v1/hub/leases", "/v1/host"]
        .map((fragment) => [fragment, callCount(fx.calls, fragment)] as const);
      const secondDevices = await renderInDom(<DevicesSyncTab instance={inst} />);
      try {
        assert.ok(document.querySelector('[data-device-row="dev-laptop"]'), "cached owner device row missing on revisit");
        assert.ok(document.querySelector('[data-transport-device-row="dev-phone"]'), "cached transport row missing on revisit");
        assert.ok(!(document.body.textContent || "").includes("loading devices"), "devices loading flash rendered on revisit");
        for (const [fragment, before] of deviceCounts) {
          assert.equal(callCount(fx.calls, fragment), before, `${fragment} refetched despite fresh cached rows`);
        }
      } finally {
        secondDevices.unmount();
      }

      clearSWRCache();
      window.sessionStorage.clear();
      window.localStorage.clear();
      const firstProfile = await renderInDom(<UserProfileSettings instance={inst} workspace="alpha" />);
      await settle(80);
      assert.ok((document.body.textContent || "").includes("u_cached"), "initial profile warm-up failed");
      firstProfile.unmount();

      const profileCounts = [
        ["/v1/klanker/user", callPathCount(fx.calls, "/v1/klanker/user")],
        ["/v1/workspaces/alpha/members/self/profile", callPathCount(fx.calls, "/v1/workspaces/alpha/members/self/profile")],
        ["/v1/klanker/user/memory", callPathCount(fx.calls, "/v1/klanker/user/memory")],
      ] as const;
      const secondProfile = await renderInDom(<UserProfileSettings instance={inst} workspace="alpha" />);
      try {
        assert.ok((document.body.textContent || "").includes("u_cached"), "cached user identity missing on revisit");
        const memberCard = document.querySelector('[data-testid="workspace-member-card"]') as HTMLElement;
        assert.ok(memberCard, "cached member card missing on revisit");
        assert.equal((memberCard.querySelector("input") as HTMLInputElement).value, "Felix Cached");
        assert.ok((document.querySelector('[data-testid="private-memory-section"]')?.textContent || "").includes("profile.md"), "cached memory index missing on revisit");
        assert.ok(!(document.body.textContent || "").includes("loading user profile"), "profile loading flash rendered on revisit");
        for (const [path, before] of profileCounts) {
          assert.equal(callPathCount(fx.calls, path), before, `${path} refetched despite fresh cached rows`);
        }
      } finally {
        secondProfile.unmount();
      }

      clearSWRCache();
      window.sessionStorage.clear();
      window.localStorage.clear();
      const firstSpecialists = await renderInDom(<SpecialistsTab instance={inst} workspace="alpha" />);
      await settle(80);
      assert.ok(document.querySelector('[data-specialist-row="qa"]'), "initial specialists warm-up failed");
      firstSpecialists.unmount();

      const specialistCalls = callCount(fx.calls, "/v1/specialists");
      const secondSpecialists = await renderInDom(<SpecialistsTab instance={inst} workspace="alpha" />);
      try {
        assert.ok(document.querySelector('[data-specialist-row="qa"]'), "cached specialist row missing on revisit");
        assert.ok(!(document.body.textContent || "").includes("loading specialists"), "specialists loading flash rendered on revisit");
        assert.equal(callCount(fx.calls, "/v1/specialists"), specialistCalls, "specialist roster refetched despite fresh cached rows");
      } finally {
        secondSpecialists.unmount();
      }
    } finally {
      fx.restore();
    }
  });

  it("SSE invalidation revalidates in the background without clearing visible cached rows", async () => {
    const state = { fleetVersion: 1, fleetGate: null as Promise<void> | null };
    const fx = stubFetch((url) => appPayload(url, state));
    const tree: SyncReactivityTree = {
      refreshWorkspaces: () => {},
      refreshSessions: () => {},
    };
    try {
      const rendered = await renderInDom(<DevicesSyncTab instance={inst} />);
      try {
        await settle(80);
        assert.ok((document.body.textContent || "").includes("laptop cached"), "warm cached fleet row missing");
        const fleetCalls = callCount(fx.calls, "/v1/devices");

        state.fleetVersion = 2;
        const fleetReleaser: { current?: () => void } = {};
        state.fleetGate = new Promise<void>((resolve) => {
          fleetReleaser.current = resolve;
        });
        const event: RelayEvent = { id: 1, kind: "device.changed", workspace: "alpha", ts: 1, payload: { action: "sync" } };
        act(() => {
          assert.equal(applySyncReactivity(event, tree), true);
        });
        assert.ok(await waitFor(() => callCount(fx.calls, "/v1/devices") > fleetCalls), "SSE invalidation never started background revalidation");
        assert.ok((document.body.textContent || "").includes("laptop cached"), "visible cached rows were cleared during revalidation");
        assert.ok(!(document.body.textContent || "").includes("loading devices"), "background revalidation flashed the loading state");

        fleetReleaser.current?.();
        state.fleetGate = null;
        assert.ok(await waitFor(() => (document.body.textContent || "").includes("laptop updated")), "background revalidation never wrote fresh rows");
      } finally {
        rendered.unmount();
      }
    } finally {
      fx.restore();
    }
  });
});
