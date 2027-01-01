import { until } from "./testing/until.ts";
import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PrimaryRail } from "./components/PrimaryRail.tsx";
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

function assertMenuAction(menu: ParentNode, itemId: string) {
  const row = menu.querySelector(`[data-menu-item="${itemId}"]`) as HTMLButtonElement;
  assert.ok(row, `menu row ${itemId} missing`);
  assert.equal(row.getAttribute("role"), "menuitem");
  assert.ok((row.textContent || "").trim().length > 0, `menu row ${itemId} label missing`);
}

const WS: WorkspaceRow[] = [
  { id: "alpha", label: "Alpha" } as WorkspaceRow,
  { id: "web-engine", label: "web-engine" } as WorkspaceRow,
];

function railProps(overrides: Record<string, unknown> = {}) {
  return {
    active: "overview" as const,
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
  it("right-clicking a workspace section opens the context menu; selecting an action closes it", async () => {
    const settings: string[] = [];
    const r = await renderRail(railProps({
      onWorkspaceSettings: (ws: string) => settings.push(ws),
      onWorkspaceShare: () => {},
      onWorkspaceDelete: () => {},
    }));
    try {
      const row = await until(() => document.querySelector<HTMLElement>('[data-testid="ws-section-toggle-web-engine"]'), "the workspace section");

      await rightClick(row);

      const menu = await until(() => document.querySelector<HTMLElement>('[data-testid="context-menu"]'), "the workspace context menu");
      assert.ok(document.querySelector('[data-testid="ws-section-web-engine"]'), "workspace section disappeared on right-click");
      for (const itemId of ["rename-workspace", "workspace-settings", "share-invite", "archive-workspace", "delete-workspace"]) {
        assertMenuAction(menu, itemId);
      }

      const settingsItem = document.querySelector('[data-menu-item="workspace-settings"]') as HTMLElement;
      await click(settingsItem);

      assert.deepEqual(settings, ["web-engine"]);
      await until(() => !document.querySelector('[data-testid="context-menu"]'), "the context menu to close");
      assert.ok(document.querySelector('[data-testid="ws-section-web-engine"]'), "workspace section disappeared after action");
    } finally {
      r.unmount();
    }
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
    } finally {
      restore();
    }
  });
});
