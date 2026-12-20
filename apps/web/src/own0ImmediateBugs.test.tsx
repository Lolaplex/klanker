import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PrimaryRail } from "./components/PrimaryRail.tsx";
import { SpecialistsTab } from "./components/SpecialistsTab.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { api, MAIN_CLIENT_ENDPOINT_UNAVAILABLE } from "./services/api.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  document.body.innerHTML = "";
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

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 25));
  });
}

async function rightClick(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 180, clientY: 180 }));
    await new Promise((res) => setTimeout(res, 25));
  });
}

async function pointerDown(el: Element) {
  await act(async () => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    await new Promise((res) => setTimeout(res, 25));
  });
}

function assertUniformMenuIcon(menu: ParentNode, itemId: string) {
  const row = menu.querySelector(`[data-menu-item="${itemId}"]`) as HTMLButtonElement;
  assert.ok(row, `menu row ${itemId} missing`);
  const gutter = row.querySelector("span:first-child") as HTMLElement;
  const icon = row.querySelector("svg");
  assert.ok(gutter?.className.includes("h-3.5") && gutter.className.includes("w-3.5"), `menu row ${itemId} icon gutter missing`);
  assert.ok(icon, `menu row ${itemId} icon missing`);
  assert.ok(icon.classList.contains("h-3.5") && icon.classList.contains("w-3.5"), `menu row ${itemId} icon is not uniform sizing`);
}

const WS: WorkspaceRow[] = [
  { id: "alpha", label: "Alpha" } as WorkspaceRow,
  { id: "web-engine", label: "web-engine" } as WorkspaceRow,
];

function railProps(overrides: Record<string, unknown> = {}) {
  return {
    active: "herder" as const,
    onSelect: () => {},
    mainClientName: "Klanker",
    onCustomizeMainClient: () => {},
    workspaces: WS,
    activeWs: WS[0],
    badgeOf: () => ({ kind: "local" as const, count: 0, tooltip: "" }),
    onSwitchWorkspace: () => {},
    onNewWorkspace: () => {},
    onWorkspaceSettings: () => {},
    ...overrides,
  };
}

function renderRail(props: Record<string, unknown>) {
  return renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(PrimaryRail, props as never)));
}

function remoteInst(): KlankerInstance {
  return {
    id: "remote",
    kind: "remote",
    name: "remote",
    base_url: "https://relay.example",
  } as unknown as KlankerInstance;
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

describe("OWN-0 workspace selector context-menu regression", () => {
  it("right-clicking a workspace row opens the context menu without closing the selector; selecting an action closes both", async () => {
    const settings: string[] = [];
    const r = await renderRail(railProps({ onWorkspaceSettings: (ws: string) => settings.push(ws) }));
    try {
      await click(document.querySelector('button[aria-label="Switch workspace"]') as HTMLElement);
      const row = document.querySelector('[data-workspace-id="web-engine"]') as HTMLElement;
      assert.ok(row, "workspace selector row missing before right-click");

      await rightClick(row);

      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "workspace context menu missing");
      assert.ok(document.querySelector('[data-workspace-id="web-engine"]'), "workspace selector popup closed on right-click");
      for (const itemId of ["rename-workspace", "workspace-settings", "share-invite", "delete-leave-workspace"]) {
        assertUniformMenuIcon(menu, itemId);
      }
      const menuNodes = [...menu.children];
      const separatorIndex = menuNodes.findIndex((node) => node.getAttribute("role") === "separator");
      const destructiveIndex = menuNodes.findIndex((node) => node.getAttribute("data-menu-item") === "delete-leave-workspace");
      assert.ok(separatorIndex >= 0 && destructiveIndex > separatorIndex, "workspace destructive-action separator missing");

      const settingsItem = document.querySelector('[data-menu-item="workspace-settings"]') as HTMLElement;
      await pointerDown(settingsItem);
      assert.ok(document.querySelector('[data-workspace-id="web-engine"]'), "inside-menu pointerdown dismissed the selector as an outside click");
      await click(settingsItem);

      assert.deepEqual(settings, ["web-engine"]);
      assert.equal(document.querySelector('[data-testid="context-menu"]'), null, "context menu did not close after action");
      assert.equal(document.querySelector('[data-workspace-row="true"]'), null, "workspace selector did not close after action");
    } finally {
      r.unmount();
    }
  });
});

describe("OWN-0 legacy first-persona dialog regression", () => {
  it("switching to an old workspace with an unnamed default persona cannot mount the legacy first-name dialog", () => {
    const app = readFileSync("src/App.tsx", "utf-8");
    assert.ok(!app.includes("needsFirstPersonaName"), "per-workspace first-persona naming predicate is still wired");
    assert.ok(!app.includes("showFirstPersonaCard"), "per-workspace first-persona dialog state is still wired");
    assert.ok(!app.includes('mode: "first" as const'), "workspace default persona still uses first-name mode");
    assert.ok(!app.includes("Name your first Klanker"), "legacy first-persona dialog title remains in the shell");
  });
});

describe("OWN-0 specialists canonical endpoint", () => {
  it("api.listSpecialists queries /v1/specialists with the workspace filter", async () => {
    const { calls, restore } = stubFetch(async (url) => {
      assert.equal(url, "https://relay.example/v1/specialists?workspace=web-engine");
      return jsonRes({ ok: true, specialists: [{ id: "qa", name: "QA", role: "specialist", accepts_messages: true, status: "idle", workspace: "web-engine" }] });
    });
    try {
      const rows = await api.listSpecialists(remoteInst(), "web-engine");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, "qa");
      assert.equal(rows[0].status, "idle");
      assert.equal(rows[0].workspace, "web-engine");
      assert.equal(calls.length, 1);
    } finally {
      restore();
    }
  });

  it("api.listSpecialists falls back to filtered personas only on a legacy 404", async () => {
    const { calls, restore } = stubFetch(async (url) => {
      if (url.startsWith("https://relay.example/v1/specialists")) return new Response("not found", { status: 404 });
      if (url.startsWith("https://relay.example/v1/personas")) {
        return jsonRes({ ok: true, personas: [{ id: "default", name: "default" }, { id: "main_client", name: "Klanker" }, { id: "qa", name: "QA", role: "specialist" }] });
      }
      return jsonRes({ error: "unexpected" }, 500);
    });
    try {
      const rows = await api.listSpecialists(remoteInst(), "web-engine");
      assert.deepEqual(rows.map((row) => row.id), ["qa"]);
      assert.deepEqual(
        calls.map((call) => call.url),
        [
          "https://relay.example/v1/specialists?workspace=web-engine",
          "https://relay.example/v1/personas?workspace=web-engine",
        ],
      );
    } finally {
      restore();
    }
  });

  it("SpecialistsTab uses the scoped specialists endpoint instead of the legacy workspace persona list", async () => {
    const inst = remoteInst();
    const specialistCalls: string[] = [];
    let personaCalls = 0;
    const originalListSpecialists = api.listSpecialistsScoped;
    const originalListPersonas = api.listPersonas;
    (api as unknown as { listSpecialistsScoped: typeof originalListSpecialists }).listSpecialistsScoped = async (_instance, workspace) => {
      specialistCalls.push(workspace);
      const row = { id: "qa", name: "QA", role: "specialist", accepts_messages: true, workspace, scope: "workspace" as const };
      return { workspace: [row], personal: [], all: [row] };
    };
    (api as unknown as { listPersonas: typeof originalListPersonas }).listPersonas = async () => {
      personaCalls += 1;
      return [];
    };
    const r = await renderInDom(React.createElement(SpecialistsTab, { instance: inst, workspace: "web-engine" }));
    try {
      await act(async () => new Promise((res) => setTimeout(res, 25)));
      assert.deepEqual(specialistCalls, ["web-engine"]);
      assert.equal(personaCalls, 0, "SpecialistsTab called legacy listPersonas directly");
      assert.ok(document.querySelector('[data-specialist-row="qa"]'), "specialist row missing");
    } finally {
      r.unmount();
      (api as unknown as { listSpecialistsScoped: typeof originalListSpecialists }).listSpecialistsScoped = originalListSpecialists;
      (api as unknown as { listPersonas: typeof originalListPersonas }).listPersonas = originalListPersonas;
    }
  });

  it("renders uniform icons and a clean state separator in the specialist row menu", async () => {
    const r = await renderInDom(React.createElement(ContextMenuProvider, null,
      React.createElement(SpecialistsTab, {
        workspace: "web-engine",
        specialists: [{ id: "qa", name: "QA", role: "specialist", accepts_messages: true, scope: "workspace" }],
        onEditSpecialist: () => {},
      } as never)
    ));
    try {
      const row = document.querySelector('[data-specialist-row="qa"]') as HTMLElement;
      assert.ok(row, "specialist row missing");
      await rightClick(row);
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "specialist context menu missing");
      assertUniformMenuIcon(menu, "edit-specialist");
      assertUniformMenuIcon(menu, "toggle-specialist");
      const menuNodes = [...menu.children];
      const separatorIndex = menuNodes.findIndex((node) => node.getAttribute("role") === "separator");
      const toggleIndex = menuNodes.findIndex((node) => node.getAttribute("data-menu-item") === "toggle-specialist");
      assert.ok(separatorIndex >= 0 && toggleIndex > separatorIndex, "specialist state separator missing");
    } finally {
      r.unmount();
    }
  });
});

describe("OWN-0 main-client stale-host error", () => {
  it("PATCH /v1/main-client translates a stale-host 404 into the restart instruction", async () => {
    const { restore } = stubFetch(async () => new Response("<title>404 Not Found</title>", { status: 404 }));
    try {
      const err = await api.patchMainClient(remoteInst(), { name: "Jarvis" }).then(
        () => null,
        (e: unknown) => e,
      );
      assert.ok(err instanceof Error, "PATCH did not fail");
      assert.equal(err.message, MAIN_CLIENT_ENDPOINT_UNAVAILABLE);
      assert.equal(err.message, "Main-client endpoint not available on this host — restart klanker serve to update.");
    } finally {
      restore();
    }
  });
});
