import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SurfaceShell } from "./components/SurfaceShell.tsx";
import { MissionsOverview } from "./components/missions/MissionsOverview.tsx";
import { SpecialistsTab } from "./components/SpecialistsTab.tsx";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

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

async function settle(ms = 50): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function input(el: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("OWN-4 SurfaceShell kicker", () => {
  it("suppresses a duplicate kicker but keeps a genuinely distinct parent kicker", async () => {
    const dup = await renderInDom(<SurfaceShell title="Specialists" kicker="specialists"><div>x</div></SurfaceShell>);
    try {
      const headerText = document.querySelector("header")?.textContent || "";
      assert.equal((headerText.match(/specialists/gi) || []).length, 1);
    } finally {
      dup.unmount();
    }
    document.body.innerHTML = "";
    const distinct = await renderInDom(<SurfaceShell title="Mission detail" kicker="mission:m1"><div>x</div></SurfaceShell>);
    try {
      const headerText = document.querySelector("header")?.textContent || "";
      assert.ok(headerText.includes("mission:m1"));
      assert.ok(headerText.includes("Mission detail"));
    } finally {
      distinct.unmount();
    }
  });
});

describe("OWN-4 missions cleanup", () => {
  const mission = (id: string, ws: string, title: string) => ({
    mission_id: id,
    entity: `mission:${id}`,
    workspace: ws,
    meta: { title, status: "active", workspace_id: ws, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
    summary: { decisions: [], outcomes: [], open_questions: [], next_action: "" },
    participants: [],
    milestones: [],
    links: [],
  });

  it("follows the active workspace, uses one All workspaces pill, and has no nested tabs", async () => {
    const stub = stubFetch((url) => {
      if (url.includes("/v1/missions")) return jsonRes({ ok: true, missions: [mission("m-a", "alpha", "alpha work"), mission("m-b", "beta", "beta work")] });
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, jobs: [{ id: "job-live", status: "running", prompt: "live job" }] });
      if (url.includes("/v1/workspaces/alpha/a2a/threads")) return jsonRes({ ok: true, threads: [{ conversation_id: "conv-1", status: "pending", subject: "pending thread" }] });
      return null;
    });
    const r = await renderInDom(<MissionsOverview instance={inst} workspace="alpha" />);
    try {
      await settle();
      assert.ok(document.querySelector("[data-testid='mission-all-workspaces']"), "all-workspaces pill missing");
      assert.equal(document.querySelector("[data-testid='mission-workspace-filter']"), null, "legacy workspace dropdown remains");
      assert.equal(document.querySelector("[data-missions-tab]"), null, "nested missions/jobs tab remains");
      assert.equal(document.querySelector("[data-mc-tab]"), null, "nested specialists tab remains");
      assert.ok(document.querySelector("[data-mission-row='m-a']"), "active workspace row missing");
      assert.equal(document.querySelector("[data-mission-row='m-b']"), null, "foreign workspace visible before opting in");
      assert.ok(document.querySelector("[data-testid='missions-live-activity']"), "live activity section missing");
      assert.ok(document.querySelector("[data-live-job='job-live']"), "running job missing");
      assert.ok(document.querySelector("[data-live-thread='conv-1']"), "pending A2A thread missing");

      await click(document.querySelector("[data-testid='mission-all-workspaces']") as Element);
      await settle(20);
      assert.ok(document.querySelector("[data-mission-row='m-b']"), "all-workspaces pill did not reveal beta");
    } finally {
      r.unmount();
      stub.restore();
    }
  });
});

describe("OWN-4 dual-scope specialists", () => {
  it("renders workspace and personal sections and posts the chosen scope", async () => {
    const stub = stubFetch((url, init) => {
      if (url.includes("/v1/specialists") && init?.method === "POST") {
        return jsonRes({ ok: true, specialist: { id: "researcher", name: "Researcher", role: "specialist", enabled: true } }, 201);
      }
      if (url.includes("/v1/specialists/notes") && init?.method === "PATCH") {
        return jsonRes({ ok: true, specialist: { id: "notes", name: "Notes", role: "specialist", enabled: false } });
      }
      if (url.includes("/v1/specialists")) {
        return jsonRes({
          ok: true,
          specialists: [
            { id: "qa", name: "QA", role: "specialist", accepts_messages: true },
            { id: "notes", name: "Notes", role: "specialist", accepts_messages: true },
          ],
          workspace: [{ id: "qa", name: "QA", role: "specialist", accepts_messages: true }],
          personal: [{ id: "notes", name: "Notes", role: "specialist", enabled: true }],
        });
      }
      return null;
    });
    const r = await renderInDom(
      <ContextMenuProvider>
        <SpecialistsTab instance={inst} workspace="alpha" />
      </ContextMenuProvider>
    );
    try {
      await settle();
      const text = document.body.textContent || "";
      assert.ok(text.includes("workspace specialists"), "workspace section missing");
      assert.ok(text.includes("personal specialists"), "personal section missing");
      assert.ok(document.querySelector("[data-specialist-row='qa'][data-specialist-scope='workspace']"), "workspace row missing");
      assert.ok(document.querySelector("[data-specialist-row='notes'][data-specialist-scope='personal']"), "personal row missing");
      assert.equal(document.querySelector("[data-specialist-row='default']"), null);
      assert.equal(document.querySelector("[data-specialist-row='main_client']"), null);

      await click(document.querySelector("[data-testid='new-specialist-btn']") as Element);
      const personalRadio = document.querySelector("input[value='personal']") as HTMLInputElement;
      await click(personalRadio);
      await input(document.querySelector("input[aria-label='Specialist name']") as HTMLInputElement, "Researcher");
      await input(document.querySelector("input[aria-label='Specialist id']") as HTMLInputElement, "researcher");
      const form = document.querySelector("form") as HTMLFormElement;
      await act(async () => {
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      const post = stub.calls.find((c) => c.init?.method === "POST" && c.url.includes("/v1/specialists"));
      assert.ok(post, "specialist POST missing");
      assert.ok(post.url.includes("scope=personal"), `scope query missing: ${post.url}`);
      const body = JSON.parse(String(post.init?.body || "{}")) as Record<string, unknown>;
      assert.equal(body.scope, "personal");
      assert.equal(body.id, "researcher");
      assert.equal(body.enabled, true, "personal specialist create must use the user-plane enabled field");
      assert.equal(body.accepts_messages, undefined, "personal specialist create must not write workspace accepts_messages");

      await click(document.querySelector("[data-specialist-toggle='notes']") as Element);
      await settle(30);
      const patch = stub.calls.find((c) => c.init?.method === "PATCH" && c.url.includes("/v1/specialists/notes"));
      assert.ok(patch, "personal specialist PATCH missing");
      const patchBody = JSON.parse(String(patch.init?.body || "{}")) as Record<string, unknown>;
      assert.equal(patchBody.scope, "personal");
      assert.equal(patchBody.enabled, false, "personal specialist toggle must write enabled");
      assert.equal(patchBody.accepts_messages, undefined, "personal specialist toggle must not write accepts_messages");
    } finally {
      r.unmount();
      stub.restore();
    }
  });
});

describe("OWN-4 devices and sync settings", () => {
  it("lists uid replicas, pairs, revokes, and patches sync config", async () => {
    const devices = [{
      device_id: "dev-laptop",
      label: "Laptop",
      status: "active",
      sync_mode: "full",
      excluded_workspaces: [],
      paired_at: "2026-01-01T00:00:00Z",
    }];
    const stub = stubFetch((url, init) => {
      if (url.endsWith("/v1/devices") && !init?.method) return jsonRes({ ok: true, uid: "u_owner", devices });
      if (url.endsWith("/v1/workspaces")) return jsonRes({ ok: true, workspaces: [{ id: "alpha", label: "Alpha" }] });
      if (url.endsWith("/v1/devices/pair")) return jsonRes({ ok: true, code: "ABCD-EFGH", pair_url: "/#kind=remote&pair=tok", expires_in: 60 }, 201);
      if (url.endsWith("/v1/devices/dev-laptop/revoke")) return jsonRes({ ok: true, status: "revoked" });
      if (url.endsWith("/v1/devices/sync-config")) return jsonRes({ ok: true, device_id: "dev-laptop", sync_mode: "metadata-only", excluded_workspaces: ["alpha"] });
      return null;
    });
    const confirmOrig = window.confirm;
    window.confirm = () => true;
    const r = await renderInDom(<DevicesSyncTab instance={inst} workspaces={[{ id: "alpha", label: "Alpha" } as WorkspaceRow]} />);
    try {
      await settle();
      assert.ok((document.body.textContent || "").includes("u_owner"), "uid grouping missing");
      assert.ok(document.querySelector("[data-device-row='dev-laptop']"), "device row missing");

      await click(document.querySelector("[data-testid='pair-device-btn']") as Element);
      await settle(20);
      assert.ok((document.body.textContent || "").includes("ABCD-EFGH"), "pair code missing");
      assert.ok(document.querySelector("[data-testid='owner-device-pair-qr']"), "QR payload missing");

      const metadata = document.querySelector("[aria-label='Metadata-only sync for Laptop']") as HTMLElement;
      await click(metadata);
      await settle(30);
      const syncPatch = stub.calls.find((c) => c.url.endsWith("/v1/devices/sync-config") && c.init?.method === "PATCH");
      assert.ok(syncPatch, "sync-config PATCH missing");
      assert.equal(JSON.parse(String(syncPatch.init?.body || "{}")).sync_mode, "metadata-only");

      const exclude = document.querySelector("[aria-label='Exclude Alpha on Laptop']") as HTMLInputElement;
      await click(exclude);
      await settle(30);
      const patches = stub.calls.filter((c) => c.url.endsWith("/v1/devices/sync-config") && c.init?.method === "PATCH");
      assert.ok(patches.some((c) => String(c.init?.body).includes('\"excluded_workspaces\":[\"alpha\"]')), "workspace exclusion patch missing");

      await click(document.querySelector("[aria-label='Revoke device Laptop']") as Element);
      await settle(30);
      assert.ok(stub.calls.some((c) => c.url.endsWith("/v1/devices/dev-laptop/revoke") && c.init?.method === "POST"), "revoke POST missing");
    } finally {
      window.confirm = confirmOrig;
      r.unmount();
      stub.restore();
    }
  });
});
