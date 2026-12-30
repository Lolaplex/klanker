import { until } from "./testing/until.ts";
import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SurfaceShell } from "./components/SurfaceShell.tsx";
import { AgentsSection } from "./components/AgentsSection.tsx";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import { dialogs } from "./services/dialogs.ts";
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
    const dup = await renderInDom(<SurfaceShell title="Agents" kicker="agents"><div>x</div></SurfaceShell>);
    try {
      const headerText = document.querySelector("[data-testid=\"surface-header-layout\"]")?.textContent || "";
      assert.equal((headerText.match(/agents/gi) || []).length, 1);
    } finally {
      dup.unmount();
    }
    document.body.innerHTML = "";
    const distinct = await renderInDom(<SurfaceShell title="Detail view" kicker="detail:m1"><div>x</div></SurfaceShell>);
    try {
      const headerText = document.querySelector("[data-testid=\"surface-header-layout\"]")?.textContent || "";
      assert.ok(headerText.includes("detail:m1"));
      assert.ok(headerText.includes("Detail view"));
    } finally {
      distinct.unmount();
    }
  });
});

describe("OWN-4 dual-scope agents", () => {
  const alphaWorkspaces = [{ id: "alpha", label: "Alpha" } as WorkspaceRow];

  it("renders workspace and personal agents in the overview section and posts the chosen scope", async () => {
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
        <AgentsSection instance={inst} workspace="alpha" workspaces={alphaWorkspaces} />
      </ContextMenuProvider>
    );
    try {
      await until(
        () => document.querySelector("[data-testid='agent-card-qa']") && document.querySelector("[data-testid='agent-card-notes']"),
        "the workspace and personal agent cards"
      );
      assert.ok(document.querySelector("[data-testid='agents-section']"), "overview agents section missing");
      assert.ok(document.querySelector("[data-testid='agent-card-qa']"), "workspace agent card missing");
      assert.ok(document.querySelector("[data-testid='agent-card-notes']"), "personal agent card missing");
      assert.equal(document.querySelector("[data-testid='agent-card-default']"), null);
      assert.equal(document.querySelector("[data-testid='agent-card-main_client']"), null);

      await click(document.querySelector("[data-testid='new-agent-btn']") as Element);
      const personalRadio = await until(() => document.querySelector("input[value='personal']") as HTMLInputElement | null, "the personal scope radio");
      await click(personalRadio);
      await input(document.querySelector("input[aria-label='Agent name']") as HTMLInputElement, "Researcher");
      await input(document.querySelector("input[aria-label='Agent id']") as HTMLInputElement, "researcher");
      const form = document.querySelector("[role='dialog'] form") as HTMLFormElement;
      await act(async () => {
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      });
      const post = await until(
        () => stub.calls.find((c) => c.init?.method === "POST" && c.url.includes("/v1/specialists")),
        "the agent POST"
      );
      assert.ok(post, "agent POST missing");
      assert.ok(post.url.includes("scope=personal"), `scope query missing: ${post.url}`);
      const body = JSON.parse(String(post.init?.body || "{}")) as Record<string, unknown>;
      assert.equal(body.scope, "personal");
      assert.equal(body.id, "researcher");
      assert.equal(body.enabled, true, "personal agent create must use the user-plane enabled field");
      assert.equal(body.accepts_messages, undefined, "personal agent create must not write workspace accepts_messages");

      await click(document.querySelector("[data-testid='agent-menu-notes']") as Element);
      await click((await until(() => document.querySelector("[data-menu-item='pause-agent']"), "the pause action")) as Element);
      const patch = await until(
        () => stub.calls.find((c) => c.init?.method === "PATCH" && c.url.includes("/v1/specialists/notes")),
        "the personal agent PATCH"
      );
      assert.ok(patch, "personal agent PATCH missing");
      const patchBody = JSON.parse(String(patch.init?.body || "{}")) as Record<string, unknown>;
      assert.equal(patchBody.scope, "personal");
      assert.equal(patchBody.enabled, false, "personal agent toggle must write enabled");
      assert.equal(patchBody.accepts_messages, undefined, "personal agent toggle must not write accepts_messages");
    } finally {
      r.unmount();
      stub.restore();
    }
  });

  it("copies an agent to another workspace with its prompt and model", async () => {
    const qa = { id: "qa", name: "QA", role: "specialist", accepts_messages: true, system_append: "Check releases", model: "fast-model", scope: "workspace" as const };
    const stub = stubFetch((url, init) => {
      if (url.includes("/v1/specialists") && init?.method === "POST") {
        return jsonRes({ ok: true, specialist: { ...JSON.parse(String(init.body || "{}")), role: "specialist" } }, 201);
      }
      if (url.includes("/v1/specialists")) {
        return jsonRes({ ok: true, workspace: [qa], personal: [], specialists: [qa] });
      }
      return null;
    });
    const r = await renderInDom(
      <ContextMenuProvider>
        <AgentsSection instance={inst} workspace="alpha" workspaces={[...alphaWorkspaces, { id: "beta", label: "Beta" } as WorkspaceRow]} />
      </ContextMenuProvider>
    );
    try {
      const card = (await until(() => document.querySelector("[data-testid='agent-card-qa']"), "the agent card")) as HTMLElement;
      const name = Array.from(card.querySelectorAll("span")).find((el) => el.textContent === "QA") as HTMLElement | undefined;
      assert.ok(name, "agent name missing");
      assert.ok(!name.textContent?.startsWith("@"), "agent name keeps @ prefix");
      assert.ok(document.querySelector("[data-testid='agent-face-qa'] [data-avatar-box='true']"), "agent face missing");

      await click(document.querySelector("[data-testid='agent-menu-qa']") as Element);
      await click((await until(() => document.querySelector("[data-menu-item='copy-agent']"), "the copy action")) as Element);
      await click((await until(() => document.querySelector("[data-testid='copy-agent-target-beta']"), "the beta copy target")) as Element);
      const post = await until(
        () => stub.calls.find((c) => c.init?.method === "POST" && c.url.includes("/v1/specialists") && c.url.includes("workspace=beta")),
        "the workspace copy POST"
      );
      assert.ok(post, "workspace copy POST missing");
      assert.ok(post.url.includes("scope=workspace"), `workspace scope query missing: ${post.url}`);
      const body = JSON.parse(String(post.init?.body || "{}")) as Record<string, unknown>;
      assert.equal(body.scope, "workspace");
      assert.equal(body.id, "qa");
      assert.equal(body.system_append, "Check releases");
      assert.equal(body.model, "fast-model");
    } finally {
      r.unmount();
      stub.restore();
    }
  });
});

describe("OWN-4 devices and sync settings", () => {
  it("lists canonical machines, pairs, revokes, and patches sync config", async () => {
    const devices = [{
      device_id: "dev-laptop",
      label: "Laptop",
      status: "active",
      sync_mode: "full",
      excluded_workspaces: [],
      paired_at: "2026-01-01T00:00:00Z",
    }, { device_id: "dev-desk", label: "Desk", status: "active", sync_mode: "full", excluded_workspaces: [] }];
    const stub = stubFetch((url, init) => {
      if (url.endsWith("/v1/devices") && !init?.method) return jsonRes({ ok: true, uid: "u_owner", devices });
      if (url.endsWith("/v1/workspaces")) return jsonRes({ ok: true, workspaces: [{ id: "alpha", label: "Alpha" }] });
      if (url.endsWith("/v1/pair/create")) return jsonRes({ ok: true, code: "ABCD-EFGH", pair_url: "/#kind=remote&pair=tok", expires_in: 60 }, 201);
      if (url.endsWith("/v1/devices/dev-laptop/revoke")) return jsonRes({ ok: true, status: "revoked" });
      if (url.endsWith("/v1/devices/dev-laptop") && init?.method === "PATCH") return jsonRes({ ok: true, device_id: "dev-laptop", sync_mode: "metadata-only", excluded_workspaces: ["alpha"] });
      return null;
    });
    const confirmOrig = dialogs.confirm;
    dialogs.confirm = async () => true;
    const r = await renderInDom(<DevicesSyncTab instance={inst} workspaces={[{ id: "alpha", label: "Alpha" } as WorkspaceRow]} />);
    try {
      await until(() => document.querySelector("[data-device-row='dev-laptop']"), "the device row");
      assert.ok(!(document.body.textContent || "").includes("u_owner"), "raw uid jargon leaked into the canonical devices surface");
      assert.ok(document.querySelector("[data-device-row='dev-laptop']"), "device row missing");

      await click(document.querySelector("[data-testid='connect-device-btn']") as Element);
      await until(() => (document.body.textContent || "").includes("ABCD-EFGH"), "the pair code");
      assert.ok(document.querySelector("[data-testid='pair-qr']"), "QR payload missing");
      assert.match(document.querySelector("[role='progressbar']")?.getAttribute("aria-label") || "", /expires in \d+s/, "live countdown missing");

      const metadata = document.querySelector("[aria-label='Files and memory on Laptop']") as HTMLElement;
      await click(metadata);
      const syncPatch = await until(
        () => stub.calls.find((c) => c.url.endsWith("/v1/devices/dev-laptop") && c.init?.method === "PATCH"),
        "the canonical device PATCH"
      );
      assert.ok(syncPatch, "canonical device PATCH missing");
      assert.equal(JSON.parse(String(syncPatch.init?.body || "{}")).sync_mode, "metadata-only");

      const exclude = document.querySelector("[aria-label='Alpha on Laptop']") as HTMLInputElement;
      await click(exclude);
      await until(
        () => stub.calls.some((c) => c.url.endsWith("/v1/devices/dev-laptop") && c.init?.method === "PATCH" && String(c.init?.body).includes('"excluded_workspaces":["alpha"]')),
        "the workspace exclusion patch"
      );
      const patches = stub.calls.filter((c) => c.url.endsWith("/v1/devices/dev-laptop") && c.init?.method === "PATCH");
      assert.ok(patches.some((c) => String(c.init?.body).includes('"excluded_workspaces":["alpha"]')), "workspace exclusion patch missing");

      await click(document.querySelector("[aria-label='Revoke device Laptop']") as Element);
      await until(
        () => stub.calls.some((c) => c.url.endsWith("/v1/devices/dev-laptop/revoke") && c.init?.method === "POST"),
        "the revoke POST"
      );
      assert.ok(stub.calls.some((c) => c.url.endsWith("/v1/devices/dev-laptop/revoke") && c.init?.method === "POST"), "revoke POST missing");
    } finally {
      dialogs.confirm = confirmOrig;
      r.unmount();
      stub.restore();
    }
  });
});
