import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { WorkspaceSwitcherFooter } from "./components/WorkspaceSwitcherFooter.tsx";
import { SyncProgressPill, syncProgressActive } from "./components/WorkspaceSwitcherMenu.tsx";
import { wsSyncBadge } from "./wsTree.ts";
import { clearSWRCache, peekSWR, swrKey, writeSWR } from "./services/swrCache.ts";
import { applySavedWorkspaceRow, useSidebarTree } from "./hooks/useSidebarTree.ts";
import type { KlankerInstance, SyncStatus, WorkspaceRow } from "./types/klanker.ts";
import { until } from "./testing/until.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => Response | null) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init) || jsonRes({ ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

async function input(el: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("sync v2 calm workspace badges", () => {
  it("keeps the global progress pill quiet once syncing reports complete", () => {
    const base = { ok: true, hub_connected: true, synced_count: 7, total_count: 7 } as const;
    assert.equal(syncProgressActive({ ...base, phase: "syncing" }), false, "syncing with complete counts still rendered progress");
    assert.equal(syncProgressActive({ ...base, phase: "syncing", synced_count: 4 }), true, "partial syncing did not render progress");
    assert.equal(syncProgressActive({ ...base, phase: "bootstrapping", synced_count: 0 }), true, "bootstrapping did not render calm progress");
    assert.equal(syncProgressActive({ ...base, phase: "synced" }), false, "synced phase did not disappear automatically");
    assert.equal(syncProgressActive({ ...base, phase: "waiting", synced_count: 3 }), false, "waiting on offline peer must stay calm without spinner");
    assert.equal(syncProgressActive({ ...base, phase: "stalled", synced_count: 3 }), false, "stalled sync without active transfer stays quiet");
    assert.equal(wsSyncBadge({ id: "mainpc", sync_policy: "synced", sync_state: "offline" }, null, { ...base, phase: "local", workspaces: {} }).kind, "none", "a lone device showed a red symbol");
    assert.equal(wsSyncBadge({ id: "mainpc", sync_policy: "synced" }, null, { ...base, phase: "waiting", workspaces: { mainpc: { state: "waiting", pending_ops: 2 } } }).kind, "none");
    assert.equal(wsSyncBadge({ id: "mainpc", sync_policy: "synced" }, null, { ...base, phase: "stalled", workspaces: { mainpc: { state: "stalled", pending_ops: 2, error: "stalled" } } }).kind, "none");
    assert.equal(wsSyncBadge({ id: "mainpc", sync_policy: "synced" }, { workspace: "mainpc", sync_policy: "synced", owner: "", default_host: "", hub_offline: false, hosts: [{ device_id: "peer-1", label: "Peer", self: false, online: true, role: "member", via: "hub", last_seen: 0, status: "online", leases: [] }] }, { ...base, phase: "stalled", workspaces: { mainpc: { state: "stalled", pending_ops: 2, error: "stalled" } } }).kind, "stalled");
  });

  it("stays quiet when bootstrapping already has every countable workspace synced", () => {
    assert.equal(
      syncProgressActive({ ok: true, hub_connected: true, phase: "bootstrapping", synced_count: 5, total_count: 5 }),
      false,
      "bootstrapping with 5/5 synced still rendered progress"
    );
  });

  it("renders a bootstrapping pill only when real bootstrapping is in progress", () => {
    assert.equal(
      syncProgressActive({ ok: true, hub_connected: true, phase: "bootstrapping", synced_count: 0, total_count: 0 }),
      true,
      "fresh bootstrapping with zero counted workspaces did not render progress"
    );
    assert.equal(
      syncProgressActive({ ok: true, hub_connected: true, phase: "bootstrapping", synced_count: 2, total_count: 5 }),
      true,
      "partial bootstrapping did not render progress"
    );
  });

  it("renders no pill for fully synced bootstrapping but a non-spinning issue pill for error", async () => {
    const synced: SyncStatus = { ok: true, hub_connected: true, phase: "bootstrapping", synced_count: 5, total_count: 5 } as SyncStatus;
    const r = await renderInDom(<SyncProgressPill syncStatus={synced} />);
    try {
      assert.equal(document.querySelector('[data-testid="sync-progress-pill"]'), null, "pill rendered while all workspaces already synced");
    } finally {
      r.unmount();
    }

    const broken = { ok: false, hub_connected: false, phase: "error", synced_count: 0, total_count: 0, user_plane: { state: "error", error: "hub auth failed" } } as unknown as SyncStatus;
    const r2 = await renderInDom(<SyncProgressPill syncStatus={broken} />);
    try {
      const pill = document.querySelector('[data-testid="sync-progress-pill"]') as HTMLElement;
      assert.ok(pill, "error pill missing");
      assert.ok((pill.textContent || "").includes("Sync issue"), "error pill did not surface the sync issue");
      assert.equal(pill.querySelector(".animate-spin"), null, "error pill must not spin");
      assert.ok((pill.getAttribute("title") || "").includes("hub auth failed"), "error detail missing from title");
    } finally {
      r2.unmount();
    }
  });

  it("never wraps the pill onto two lines", async () => {
    const syncing = { ok: true, hub_connected: true, phase: "syncing", synced_count: 4, total_count: 7 } as SyncStatus;
    const r = await renderInDom(<SyncProgressPill syncStatus={syncing} />);
    try {
      const pill = document.querySelector('[data-testid="sync-progress-pill"]') as HTMLElement;
      assert.ok(pill, "sync pill missing");
      assert.ok((pill.className || "").includes("whitespace-nowrap"), "outer pill missing whitespace-nowrap");
      const labelSpan = pill.querySelector("span.font-mono") as HTMLElement;
      assert.ok(labelSpan, "inner label span missing");
      assert.ok((labelSpan.className || "").includes("whitespace-nowrap"), "inner label missing whitespace-nowrap");
      assert.ok((labelSpan.className || "").includes("truncate"), "inner label missing truncate");
    } finally {
      r.unmount();
    }
  });

  const rows = [
    { id: "own", label: "Own replicated", sync_policy: "synced", sync_hosts: ["dev-a", "dev-b"] },
    { id: "shared", label: "Shared externally", sync_policy: "synced", shared_externally: true, shared_member_count: 3 },
    { id: "boot", label: "Bootstrapping", sync_policy: "synced" },
  ] as WorkspaceRow[];

  it("renders no cloud count on own sync, people only for external shares, and calm bootstrap progress", async () => {
    const syncStatus: SyncStatus = {
      ok: true,
      phase: "syncing",
      hub_connected: true,
      synced_count: 4,
      total_count: 7,
      workspaces: {
        own: { state: "synced" },
        shared: { state: "synced" },
        boot: { state: "bootstrapping" },
      },
    };
    const r = await renderInDom(
      <WorkspaceSwitcherFooter
        workspaces={rows}
        activeWs={rows[0]}
        syncStatus={syncStatus}
        badgeOf={(ws) => wsSyncBadge(ws, null, syncStatus)}
        iconMode={false}
        onSwitchWorkspace={() => {}}
        onNewWorkspace={() => {}}
        onWorkspaceSettings={() => {}}
      />
    );
    try {
      assert.equal(document.querySelector('[data-sync-badge]'), null, "active own replicated workspace rendered a badge in the trigger");
      assert.ok(document.querySelector('[data-testid="sync-progress-pill"]'), "live sync progress pill missing from switcher trigger");
      assert.equal(document.querySelectorAll('[data-testid="sync-progress-pill"]').length, 1, "closed footer rendered duplicate progress pills");
      assert.ok((document.body.textContent || "").includes("Sync 4/7"), "sync progress count missing");

      const trigger = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
      await click(trigger);
      const ownRow = await until(() => document.querySelector<HTMLElement>('[data-workspace-id="own"]'), "the workspace menu");
      assert.equal(document.querySelectorAll('[data-testid="sync-progress-pill"]').length, 1, "open expanded footer duplicated the progress pill in the menu");
      const sharedRow = document.querySelector('[data-workspace-id="shared"]') as HTMLElement;
      const bootRow = document.querySelector('[data-workspace-id="boot"]') as HTMLElement;
      assert.equal(ownRow.querySelector('[data-sync-badge]'), null, "own replicated row rendered cloud/count clutter");
      assert.equal(sharedRow.querySelector('[data-sync-badge]')?.getAttribute("data-sync-badge"), "shared", "external share did not render the people badge");
      assert.ok((sharedRow.textContent || "").includes("3"), "shared member count missing");
      assert.equal(bootRow.querySelector('[data-sync-badge]')?.getAttribute("data-sync-badge"), "syncing", "bootstrapping row did not render calm syncing state");
      assert.ok(bootRow.querySelector(".animate-spin"), "bootstrapping row missing subtle spinner");
      assert.equal(bootRow.querySelector(".text-red-400"), null, "bootstrapping row was rendered as red offline");
      assert.ok(!(document.body.textContent || "").includes("☁"), "cloud glyph clutter rendered");
    } finally {
      r.unmount();
    }
  });

  it("shows exactly one sync spinner in the footer trigger while progress is active", async () => {
    const syncStatus: SyncStatus = {
      ok: true,
      phase: "syncing",
      hub_connected: true,
      synced_count: 4,
      total_count: 7,
      workspaces: {
        own: { state: "synced" },
        shared: { state: "synced" },
        boot: { state: "bootstrapping" },
      },
    };
    const r = await renderInDom(
      <WorkspaceSwitcherFooter
        workspaces={rows}
        activeWs={rows[2]}
        syncStatus={syncStatus}
        badgeOf={(ws) => wsSyncBadge(ws, null, syncStatus)}
        iconMode={false}
        onSwitchWorkspace={() => {}}
        onNewWorkspace={() => {}}
        onWorkspaceSettings={() => {}}
      />
    );
    try {
      const trigger = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
      assert.ok(trigger, "workspace switcher trigger missing");
      assert.ok(trigger.querySelector('[data-testid="sync-progress-pill"]'), "live sync progress pill missing from trigger");
      assert.equal(trigger.querySelector('[data-sync-badge]'), null, "standalone workspace spinner duplicated the progress pill");
      assert.equal(trigger.querySelectorAll(".animate-spin").length, 1, "trigger did not render exactly one sync spinner");
    } finally {
      r.unmount();
    }
  });
});

describe("optimistic workspace home assignment", () => {
  it("keeps exactly one home row in memory and in the workspace SWR cache", async () => {
    const initialRows = [
      { id: "alpha", label: "Alpha", is_home: true },
      { id: "beta", label: "Beta", is_home: false },
      { id: "gamma", label: "Gamma", is_home: true },
    ] as WorkspaceRow[];
    writeSWR(swrKey(inst.id, "_root", "workspaces"), initialRows, { persist: "local" });

    const Harness = () => {
      const [selWs, setSelWs] = React.useState("");
      const evCache = React.useRef(new Map());
      const tree = useSidebarTree({
        activeInstance: inst,
        status: null,
        chats: {},
        setSelWs,
        setWsNote: () => {},
        evCache,
        onResetApprovals: () => {},
        selWs,
      });
      const makeBetaHome = () => {
        const beta = tree.workspaces.find((row) => row.id === "beta");
        if (!beta) return;
        tree.setWorkspaces(applySavedWorkspaceRow(tree.workspaces, { ...beta, is_home: true }));
      };
      return (
        <>
          <div data-testid="home-projection">{tree.workspaces.map((row) => `${row.id}:${row.is_home ? "1" : "0"}`).join(",")}</div>
          <button type="button" onClick={makeBetaHome}>make beta home</button>
        </>
      );
    };

    const r = await renderInDom(<Harness />);
    try {
      await until(() => document.querySelector('[data-testid="home-projection"]')?.textContent === "alpha:1,beta:0,gamma:1", "primed workspace rows");
      assert.equal(document.querySelector('[data-testid="home-projection"]')?.textContent, "alpha:1,beta:0,gamma:1", "primed workspace rows missing");
      await click(document.querySelector('button') as Element);
      assert.equal(document.querySelector('[data-testid="home-projection"]')?.textContent, "alpha:0,beta:1,gamma:0", "in-memory rows did not make home exclusive");
      const cached = peekSWR<WorkspaceRow[]>(swrKey(inst.id, "_root", "workspaces")) || [];
      assert.deepEqual(cached.map((row) => [row.id, row.is_home === true]), [["alpha", false], ["beta", true], ["gamma", false]], "workspace SWR cache retained a stale home row");
    } finally {
      r.unmount();
    }
  });
});

describe("sync v2 canonical devices surface", () => {
  it("renders canonical machines, live progress, full workspace exclusions, and fleet-wide inline rename", async () => {
    let renamed = "";
    const fleetWorkspaces = ["alpha", "beta", "gamma", "delta", "epsilon"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }));
    const fx = stubFetch((url, init) => {
      if (url.endsWith("/v1/devices") && !init?.method) {
        return jsonRes({
          ok: true,
          uid: "u_owner",
          workspaces: fleetWorkspaces,
          devices: [
            {
              device_id: "dev-vps",
              host_id: "host-vps",
              label: renamed || "VPS",
              display_name: renamed || "VPS",
              role: "hub",
              is_hub: true,
              online: true,
              os: "linux",
              status: "active",
              sync_mode: "full",
              excluded_workspaces: [],
            },
            {
              device_id: "dev-vps-old-credential",
              host_id: "host-vps",
              label: "stale duplicate transport row",
              role: "host",
              online: false,
              status: "active",
              sync_mode: "full",
              excluded_workspaces: [],
            },
            {
              device_id: "dev-mac",
              host_id: "host-mac",
              label: "MacBook",
              display_name: "MacBook",
              role: "host",
              is_self: true,
              online: true,
              os: "macos",
              status: "active",
              sync_mode: "full",
              excluded_workspaces: [],
            },
          ],
        });
      }
      if (url.endsWith("/v1/devices/host-vps") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}")) as { label?: string; display_name?: string };
        renamed = String(body.label || "");
        return jsonRes({ ok: true, device_id: "dev-vps", host_id: "host-vps", label: renamed, display_name: renamed });
      }
      if (url.endsWith("/v1/sync/status")) {
        return jsonRes({
          ok: true,
          phase: "syncing",
          hub_connected: true,
          synced_count: 4,
          total_count: 7,
          user_plane: { state: "syncing", pending_ops: 2 },
          workspaces: { alpha: { state: "syncing" } },
        });
      }
      if (url.endsWith("/v1/workspaces")) {
        return jsonRes({ ok: true, workspaces: [
          { id: "zeta", label: "Zeta" },
          { id: "omega", label: "Omega" },
        ] });
      }
      if (url.endsWith("/v1/hub/links")) return jsonRes({ links: [], legacy_owner_links: [], owner_link_nudge: { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" } });
      if (url.endsWith("/v1/hub/devices")) return jsonRes({ devices: [] });
      if (url.endsWith("/v1/hub/leases")) return jsonRes({ leases: [] });
      if (url.endsWith("/v1/host")) return jsonRes({ ok: true, host_id: "host-mac", host_label: "MacBook" });
      if (url.endsWith("/v1/klanker/user")) return jsonRes({ ok: true, user: { id: "u_owner", sync_policy: "local", sync_hosts: [] } });
      return null;
    });

    const r = await renderInDom(<DevicesSyncTab instance={inst} />);
    try {
      await until(
        () => (document.body.textContent || "").includes("Syncing 4 of 7 workspaces…") && (document.body.textContent || "").includes("2 user-plane ops pending"),
        "canonical devices surface with live sync progress"
      );
      const text = document.body.textContent || "";
      assert.ok(text.includes("VPS"), "canonical VPS machine missing");
      assert.ok(text.includes("MacBook"), "canonical MacBook machine missing");
      assert.equal(document.querySelectorAll('[data-machine-key="host-vps"]').length, 1, "same physical host rendered as duplicate machines");
      assert.ok(!text.includes("stale duplicate transport row"), "secondary transport credential label leaked as a machine");
      assert.ok(text.includes("Hub"), "hub pill missing");
      assert.ok(text.includes("This device"), "self pill missing");
      assert.ok(text.includes("linux") && text.includes("macos"), "os tags missing");
      assert.ok(text.includes("Syncing 4 of 7 workspaces…"), "live sync progress banner missing");
      assert.ok(text.includes("2 user-plane ops pending"), "user-plane pending detail missing");
      assert.ok(!text.includes("This device via"), "synthetic owner-link label leaked");
      assert.ok(!text.includes("User sync hosts"), "legacy duplicate user-sync host table leaked");
      assert.ok(!/replicas of/i.test(text), "legacy replicas section remains");
      assert.ok(!text.includes("u_owner"), "raw uid jargon leaked into the canonical devices surface");
      assert.equal(document.querySelector('[aria-label="Revoke device VPS"]'), null, "hub revoke lockout control rendered");
      assert.equal(document.querySelector('[aria-label="Revoke device MacBook"]'), null, "self revoke lockout control rendered");

      const table = document.querySelector('[data-testid="sync-table"]');
      assert.ok(table, "workspace table missing");
      for (const label of ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Omega"]) {
        assert.ok(table.textContent?.includes(label), `${label} missing from full workspace union`);
      }

      await click(document.querySelector('[aria-label="Rename device VPS"]') as Element);
      const renameInput = document.querySelector('input[aria-label="Device name for VPS"]') as HTMLInputElement;
      assert.ok(renameInput, "inline rename input missing");
      await input(renameInput, "Fleet VPS");
      await click(document.querySelector('[aria-label="Save device name VPS"]') as Element);
      await until(
        () => fx.calls.some((c) => c.url.endsWith("/v1/devices/host-vps") && c.init?.method === "PATCH") && (document.body.textContent || "").includes("Fleet VPS"),
        "fleet rename PATCH and revalidated machine name"
      );
      const patch = fx.calls.find((c) => c.url.endsWith("/v1/devices/host-vps") && c.init?.method === "PATCH");
      assert.ok(patch, "fleet rename PATCH missing");
      assert.deepEqual(JSON.parse(String(patch.init?.body || "{}")), { label: "Fleet VPS", display_name: "Fleet VPS" });
      assert.ok((document.body.textContent || "").includes("Fleet VPS"), "optimistic/revalidated machine name missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});
