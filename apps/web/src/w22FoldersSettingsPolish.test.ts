import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { until } from "./testing/until.ts";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { FoldersPicker, folderBaseName, mergeFolder } from "./components/FoldersPicker.tsx";
import { WorkspaceSettings } from "./components/workspace/WorkspaceSettings.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

// Wave 22 oracle (klanker#175/#176 + sidebar logo menu + hub copy):
// logo-bar right-click menu, DevicesSyncTab owner devices plus diagnostic
// other-access rows, Antigravity FoldersPicker, and the workspace settings
// PATCH contract after guest execution and workdir-lock controls went away.

const localInst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 40) => act(async () => new Promise((res) => setTimeout(res, ms)));

async function contextmenu(el: Element, x = 40, y = 20) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? { ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

beforeEach(() => {
  localStorage.clear();
  clearSWRCache();
  delete (window as { __TAURI__?: unknown }).__TAURI__;
});

// --- 1. sidebar logo-bar right-click -----------------------------------------

function sidebarProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [{ id: "alpha", label: "Alpha" }],
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "nova", name: "Nova", role: "coder" }],
    sessionRowsOf: (): SessionRow[] => [],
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
    ...overrides,
  } as never;
}

// --- 2. DevicesSyncTab owner/guest split -----------------------------------------

describe("DevicesSyncTab owner devices and other access", () => {
  const payloads = (url: string) => {
    if (url.endsWith("/v1/devices")) {
      return {
        uid: "u_owner",
        devices: [
          { device_id: "dev-phone", host_id: "host-phone", label: "phone", status: "active", online: true, sync_mode: "full", excluded_workspaces: [] },
          { device_id: "dev-hub", host_id: "host-hub", label: "vps", status: "active", online: true, sync_mode: "full", excluded_workspaces: [], is_hub: true },
        ],
        workspaces: [],
      };
    }
    if (url.includes("/v1/hub/links")) {
      return { links: [{ hub_id: "hub1", hub_url: "https://hub.example", device_id: "dev-me", label: "vps", connected_at: 1, connected: true }] };
    }
    if (url.includes("/v1/hub/devices")) {
      return {
        devices: [
          { id: "dev-phone", label: "phone", host_id: "host-phone", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: [] },
          { id: "dev-guest", label: "friend-laptop", host_id: "host-guest", role: "ws_member", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: ["alpha"] },
        ],
      };
    }
    if (url.includes("/v1/hub/leases")) return { leases: [] };
    if (url.includes("/v1/host")) return { ok: true, host_id: "host-me", host_label: "devbox" };
    return { ok: true };
  };

  const renderDevices = () => renderInDom(
    React.createElement(DevicesSyncTab, { instance: localInst, workspaces: [] } as never)
  );

  it("renders hub badges and files legacy ws_member rows under Other access", async () => {
    const fx = stubFetch(payloads);
    const r = await renderDevices();
    try {
      await flush(80);
      const html = r.html();
      const hubRow = document.querySelector('[data-device-row="dev-hub"]');
      assert.ok(hubRow?.innerHTML.includes(">Hub</span>"), "hub badge missing");
      assert.ok(!html.includes(">relay</span>"), "stale relay badge remains");
      assert.ok(html.includes("Your devices"), "owner devices heading missing");
      assert.ok(!html.includes("Workspace guests"), "removed guests section still rendered");
      assert.ok(!html.includes("other users — restricted access"), "removed guest restriction subtitle remains");
      const herd = document.querySelector('section[aria-label="Your devices"]');
      assert.ok(herd, "owner devices section missing");
      assert.ok(herd.textContent?.includes("phone"), "own device must be in owner devices");
      assert.ok(!herd.textContent?.includes("friend-laptop"), "other access leaked into owner devices");
      assert.ok(html.includes("Other access"), "other access heading missing");
      const legacy = document.querySelector('[data-transport-device-row="dev-guest"]');
      assert.ok(legacy, "legacy ws_member row missing from other access");
      assert.ok(legacy.textContent?.includes("friend-laptop"), "legacy ws_member label missing");
      assert.ok(legacy.textContent?.includes("ws_member"), "legacy transport role missing");
      assert.ok(legacy.textContent?.includes("Revoke"), "legacy access revoke missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("does not list owner-fleet transport rows as other access", async () => {
    const fx = stubFetch((url) => {
      if (url.includes("/v1/hub/devices")) {
        return { devices: [{ id: "dev-phone", label: "phone", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true }] };
      }
      return payloads(url);
    });
    const r = await renderDevices();
    try {
      await flush(80);
      assert.equal(document.querySelector('[data-transport-device-row="dev-phone"]'), null, "owner-fleet device duplicated as other access");
      assert.equal(document.querySelector('section[aria-label="Workspace guests"]'), null, "removed guests section rendered");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows no owner device twice, but every other access that belongs to none", async () => {
    const fx = stubFetch((url) => {
      if (url.includes("/v1/hub/devices")) {
        return {
          devices: [
            { id: "dev-self", label: "klanker-desktop-WORKSTATION", host_id: "host_local_1", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: [] },
            { id: "dev-phone", label: "phone", host_id: "host-phone", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: [] },
            { id: "dev-nohost", label: "browser-tab", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: [] },
          ],
        };
      }
      if (url.includes("/v1/host")) return { ok: true, host_id: "host_local_1", host_label: "devbox" };
      return payloads(url);
    });
    const r = await renderDevices();
    try {
      await flush(80);
      assert.equal(document.querySelector('[data-transport-device-row="dev-self"]'), null, "self-host device rendered as duplicate row");
      assert.equal(document.querySelector('[data-transport-device-row="dev-phone"]'), null, "a listed device came up a second time");
      assert.ok(document.querySelector('[data-transport-device-row="dev-nohost"]'), "access without owner device must still render");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

// --- 3. FoldersPicker ----------------------------------------------------------

describe("FoldersPicker", () => {
  it("renders folder rows with basename + full path and removes entries", async () => {
    let current = ["C:\\proj\\alpha-app", "/home/user/beta"];
    const r = await renderInDom(
      React.createElement(FoldersPicker, {
        folders: current,
        onChange: (next) => {
          current = next;
        },
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes("alpha-app/"), "basename missing");
      assert.ok(html.includes("C:\\proj\\alpha-app"), "full path subtitle missing");
      const rows = document.querySelectorAll('[data-testid="folder-row"]');
      assert.equal(rows.length, 2);
      const removeBtn = rows[0].querySelector("button") as HTMLButtonElement;
      await click(removeBtn);
      assert.deepEqual(current, ["/home/user/beta"]);
    } finally {
      r.unmount();
    }
  });

  it("shows the empty state hint with no folders", async () => {
    const r = await renderInDom(React.createElement(FoldersPicker, { folders: [], onChange: () => {} }));
    try {
      assert.ok(r.html().includes("No folders attached yet"), "empty state missing");
    } finally {
      r.unmount();
    }
  });

  it("adds a folder via the inline input in web runtime", async () => {
    let current: string[] = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = () =>
      React.createElement(FoldersPicker, {
        folders: current,
        onChange: (next) => {
          current = next;
          act(() => root.render(render()));
        },
      });
    await act(async () => {
      root.render(render());
    });
    try {
      const input = document.querySelector('input[aria-label="folder path"]') as HTMLInputElement;
      assert.ok(input, "inline path input missing in web runtime");
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "/home/user/project");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((res) => setTimeout(res, 20));
      });
      const addBtn = [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "add folder path") as HTMLButtonElement;
      await click(addBtn);
      assert.deepEqual(current, ["/home/user/project"]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("uses the native pick_folder bridge in desktop runtime", async () => {
    let invoked = "";
    (window as { __TAURI__?: unknown }).__TAURI__ = {
      core: {
        invoke: async (cmd: string) => {
          invoked = cmd;
          return cmd === "pick_folder" ? "C:\\picked\\folder" : null;
        },
      },
    };
    let current: string[] = [];
    const r = await renderInDom(
      React.createElement(FoldersPicker, {
        folders: current,
        onChange: (next) => {
          current = next;
        },
      })
    );
    try {
      const addBtn = document.querySelector('[data-testid="add-folder"]') as HTMLButtonElement;
      await click(addBtn);
      await flush(30);
      assert.equal(invoked, "pick_folder", "native bridge never invoked");
      assert.deepEqual(current, ["C:\\picked\\folder"]);
    } finally {
      r.unmount();
    }
  });

  it("mergeFolder dedupes case- and separator-insensitively", () => {
    assert.deepEqual(mergeFolder(["C:/a/b"], "C:\\a\\b\\"), ["C:/a/b"]);
    assert.deepEqual(mergeFolder([], "  /x  "), ["/x"]);
    assert.equal(folderBaseName("C:\\proj\\alpha-app\\"), "alpha-app");
  });
});

// --- 4+5. WorkspaceSettings folder persistence + sharing patch contract ---------

const wsRow = (over: Record<string, unknown> = {}): WorkspaceRow =>
  ({
    id: "alpha",
    label: "alpha",
    sync_policy: "local",
    sync_hosts: [],
    repos: [],
    execution: { failover: "none" },
    ...over,
  }) as unknown as WorkspaceRow;

function modalFetchHandler(captured: { patch?: Record<string, unknown> }) {
  return (url: string, init?: RequestInit) => {
    if (url.includes("/v1/workspaces/alpha/hosts")) {
      return {
        workspace: "alpha",
        sync_policy: "synced",
        owner: "dev-me",
        default_host: "dev-me",
        hub_offline: false,
        self_device_id: "dev-me",
        hosts: [
          { device_id: "dev-me", label: "devbox", role: "owner", self: true, online: true, via: "local", last_seen: 0, status: "online", leases: [] },
        ],
      };
    }
    if (url.includes("/v1/hub/devices")) {
      return { devices: [{ id: "dev-other", label: "laptop", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: [] }] };
    }
    if (url.includes("/v1/host")) return { ok: true, host_id: "host-me", host_label: "devbox", docker_ready: false };
    if (url.includes("/v1/workspaces/alpha") && (init?.method || "").toUpperCase() === "PATCH") {
      captured.patch = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      return { ok: true, workspace: { id: "alpha" } };
    }
    return { ok: true };
  };
}

async function renderModal(ws: WorkspaceRow, section: "general" | "sharing" = "general") {
  const r = await renderInDom(
    React.createElement(WorkspaceSettings, {
      instance: localInst,
      workspace: ws,
      section,
      onSaved: () => {},
    } as never)
  );
  await flush(30);
  return r;
}

async function clickSave() {
  const btn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Save") as HTMLButtonElement;
  assert.ok(btn, "save button missing");
  await click(btn);
  await flush(30);
}

async function editLabel(value: string) {
  const input = document.querySelector('input[placeholder="alpha"]') as HTMLInputElement | null;
  assert.ok(input, "label input missing");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 20));
  });
}

async function checkAdditionalDevice() {
  const box = await until(
    () => [...document.querySelectorAll('input[aria-label^="sync member"]')].find((el) => !(el as HTMLInputElement).disabled),
    "an additional sync-member checkbox"
  );
  await click(box);
}

const hasKey = (obj: unknown, key: string) =>
  !!obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);

describe("WorkspaceSettings boundary controls removed", () => {
  it("renders neither the workdir-lock switch nor guest execution controls", async () => {
    const fx = stubFetch(modalFetchHandler({}));
    const rGeneral = await renderModal(wsRow({ sync_policy: "shared", shared_member_count: 2 }));
    try {
      assert.equal(document.querySelector('[aria-label="workdir lock"]'), null, "removed workdir-lock switch rendered");
      assert.ok(!rGeneral.html().includes("Always locked on shared workspaces"), "removed forced-lock caption remains");
    } finally {
      rGeneral.unmount();
    }
    const rSharing = await renderModal(wsRow({ sync_policy: "synced" }), "sharing");
    try {
      const html = rSharing.html();
      assert.ok(!html.includes("guest execution"), "removed guest execution selector rendered");
      assert.ok(!html.includes("Sync only (default)"), "removed sync_only guest option rendered");
      assert.ok(!html.includes("Docker unavailable"), "removed sandbox warning rendered");
    } finally {
      rSharing.unmount();
      fx.restore();
    }
  });

  it("persists folders without re-adding workdir_lock or guest execution keys", async () => {
    const captured: { patch?: Record<string, unknown> } = {};
    const fx = stubFetch(modalFetchHandler(captured));
    const r = await renderModal(wsRow({ sync_policy: "local", folders: ["C:\\proj\\alpha-app", "C:\\proj\\beta-app"] }));
    try {
      assert.ok(r.html().includes("alpha-app/"), "folder row missing in general tab");
      // Label-only rename sends diff-only PATCH without touching folders or policy.
      await editLabel("alpha edited");
      await clickSave();
      assert.deepEqual(captured.patch, { label: "alpha edited" }, "label rename should send diff-only patch");
      // Editing folders persists updated folders without workdir_lock or guest execution keys.
      const removeBeta = await until(
        () => document.querySelector('button[aria-label^="remove folder beta-app"]'),
        "remove beta folder button"
      );
      await click(removeBeta);
      await clickSave();
      assert.deepEqual(captured.patch?.folders, ["C:\\proj\\alpha-app"], "folders not patched");
      assert.equal(hasKey(captured.patch, "workdir_lock"), false, "workdir_lock reappeared in PATCH");
      assert.equal(hasKey(captured.patch, "isolation"), false, "guest isolation reappeared in PATCH");
      const execution = (captured.patch?.execution || {}) as Record<string, unknown>;
      assert.equal(hasKey(execution, "guest_mode"), false, "guest_mode reappeared in PATCH");
      assert.equal(hasKey(execution, "allow_guest_local"), false, "allow_guest_local reappeared in PATCH");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("WorkspaceSettings sharing patch contract", () => {
  it("uses ordinary sync-member edits without resurrecting guest execution keys", async () => {
    const captured: { patch?: Record<string, unknown> } = {};
    const fx = stubFetch(modalFetchHandler(captured));
    const r = await renderModal(wsRow({ sync_policy: "synced", execution: { failover: "none" } }), "sharing");
    try {
      await checkAdditionalDevice();
      await clickSave();
      const syncHosts = captured.patch?.sync_hosts as string[] | undefined;
      assert.ok(syncHosts?.includes("dev-other"), "additional sync member missing from PATCH");
      const execution = (captured.patch?.execution || {}) as Record<string, unknown>;
      assert.equal(execution.failover, "none", "ordinary execution failover missing");
      assert.equal(hasKey(execution, "guest_mode"), false, "guest_mode reappeared in PATCH");
      assert.equal(hasKey(execution, "allow_guest_local"), false, "allow_guest_local reappeared in PATCH");
      assert.equal(hasKey(captured.patch, "isolation"), false, "guest isolation reappeared in PATCH");
      assert.notEqual(captured.patch?.approval_mode, "strict", "sharing edit re-imposed strict guest approvals");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});
