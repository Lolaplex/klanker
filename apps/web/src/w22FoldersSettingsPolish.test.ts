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
// logo-bar right-click menu, DevicesSyncTab owner/guest split with hub
// badges, Antigravity FoldersPicker, forced workdir lock on shared
// workspaces, and the guest execution mode patching contract.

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

describe("DevicesSyncTab owner devices vs guests", () => {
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

  it("renders hub badges and separates own herd from workspace guests", async () => {
    const fx = stubFetch(payloads);
    const r = await renderDevices();
    try {
      await flush(80);
      const html = r.html();
      const hubRow = document.querySelector('[data-device-row="dev-hub"]');
      assert.ok(hubRow?.innerHTML.includes(">Hub</span>"), "hub badge missing");
      assert.ok(!html.includes(">relay</span>"), "stale relay badge remains");
      assert.ok(html.includes("Your devices"), "owner devices heading missing");
      assert.ok(html.includes("Workspace guests"), "guests heading missing");
      assert.ok(html.includes("other users — restricted access"), "guest restriction subtitle missing");
      const herd = document.querySelector('section[aria-label="Your devices"]');
      const guests = document.querySelector('section[aria-label="Workspace guests"]');
      assert.ok(herd, "owner devices section missing");
      assert.ok(guests, "guests section missing");
      assert.ok(herd.textContent?.includes("phone"), "own device must be in owner devices");
      assert.ok(!herd.textContent?.includes("friend-laptop"), "guest leaked into owner devices");
      assert.ok(guests.textContent?.includes("friend-laptop"), "guest missing from guests section");
      assert.ok(guests.textContent?.includes("Revoke"), "guest revoke missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("omits the guests section entirely when no guest devices exist", async () => {
    const fx = stubFetch((url) => {
      if (url.includes("/v1/hub/devices")) {
        return { devices: [{ id: "dev-phone", label: "phone", role: "host", created_at: 1, last_seen: 2, has_token: true, connected: true }] };
      }
      return payloads(url);
    });
    const r = await renderDevices();
    try {
      await flush(80);
      assert.equal(document.querySelector('section[aria-label="Workspace guests"]'), null, "empty guests section rendered");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("shows no device twice, but every access that belongs to none", async () => {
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
      assert.ok(document.querySelector('[data-transport-device-row="dev-nohost"]'), "device without host_id must still render");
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

// --- 4+5. WorkspaceSettings workdir lock + guest execution -------------------------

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

async function toggleWorkdirLock() {
  const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement | null;
  assert.ok(sw, "workdir lock switch missing");
  await click(sw);
}

async function checkAdditionalDevice() {
  const box = await until(
    () => [...document.querySelectorAll('input[aria-label^="sync member"]')].find((el) => !(el as HTMLInputElement).disabled),
    "an additional sync-member checkbox"
  );
  await click(box);
}

describe("WorkspaceSettings workdir lock boundary", () => {
  it("is forced on + disabled for multi-user shared workspaces with the sandbox caption, and stays toggleable on single-user legacy shared workspaces", async () => {
    const fx = stubFetch(modalFetchHandler({}));
    const r = await renderModal(wsRow({ sync_policy: "shared", shared_member_count: 2 }));
    try {
      const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement;
      assert.ok(sw, "workdir lock switch missing");
      assert.equal(sw.getAttribute("aria-checked"), "true", "lock not forced on");
      assert.ok(sw.hasAttribute("disabled") || sw.getAttribute("data-disabled") !== null || sw.getAttribute("aria-disabled") === "true" || sw.hasAttribute("data-disabled"), "lock not disabled");
      assert.ok(r.html().includes("Always locked on shared workspaces"), "shared caption missing");
    } finally {
      r.unmount();
    }
    const rSolo = await renderModal(wsRow({ sync_policy: "shared", shared_member_count: 1 }));
    try {
      const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement;
      assert.ok(sw, "workdir lock switch missing");
      assert.ok(!sw.hasAttribute("disabled") && !sw.hasAttribute("data-disabled"), "single-user legacy shared workspace must allow toggling workdir lock");
    } finally {
      rSolo.unmount();
      fx.restore();
    }
  });

  it("believes the server when it says that nobody else takes part", async () => {
    const base = modalFetchHandler({});
    const fx = stubFetch((url: string, init?: RequestInit) => url.includes("/hosts")
      ? { ok: true, sync_policy: "synced", hosts: [
          { device_id: "pc", label: "PC", role: "host", self: true, online: true },
          { device_id: "old", label: "868c308849e7", role: "member", self: false, online: false },
        ] }
      : base(url, init));
    const r = await renderModal(wsRow({ id: "ws-alone", sync_policy: "synced", shared_externally: false, shared_member_count: 1 }));
    try {
      const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement;
      assert.ok(!sw.hasAttribute("disabled") && !sw.hasAttribute("data-disabled"), "an old pairing of the owner's own device forced the lock");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("does not take the owner's own computers and hub for other people", async () => {
    const base = modalFetchHandler({});
    const lock = async (role: string) => {
      const fx = stubFetch((url: string, init?: RequestInit) => url.includes("/hosts")
        ? { ok: true, sync_policy: "synced", hosts: [
            { device_id: "pc", label: "PC", role: "host", self: true, online: true },
            { device_id: "other", label: "Other", role, self: false, online: true },
          ] }
        : base(url, init));
      const r = await renderModal(wsRow({ id: `ws-${role}`, sync_policy: "synced" }));
      try {
        const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement;
        return sw.hasAttribute("disabled") || sw.hasAttribute("data-disabled");
      } finally {
        r.unmount();
        fx.restore();
      }
    };
    for (const role of ["host", "hub", "default", "owner"]) assert.equal(await lock(role), false, role);
    assert.equal(await lock("ws_member"), true);
  });

  it("stays toggleable on local workspaces without the forced caption", async () => {
    const fx = stubFetch(modalFetchHandler({}));
    const r = await renderModal(wsRow({ sync_policy: "local" }));
    try {
      const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement;
      assert.ok(sw, "workdir lock switch missing");
      assert.ok(!sw.hasAttribute("disabled") && !sw.hasAttribute("data-disabled"), "lock wrongly disabled on local");
      assert.ok(!r.html().includes("Always locked on shared workspaces"), "forced caption leaked onto local");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("persists folders and workdir lock in the PATCH body", async () => {
    const captured: { patch?: Record<string, unknown> } = {};
    const fx = stubFetch(modalFetchHandler(captured));
    const r = await renderModal(wsRow({ sync_policy: "local", folders: ["C:\\proj\\alpha-app"] }));
    try {
      assert.ok(r.html().includes("alpha-app/"), "folder row missing in general tab");
      await toggleWorkdirLock();
      await clickSave();
      assert.deepEqual(captured.patch?.folders, ["C:\\proj\\alpha-app"], "folders not patched");
      assert.equal(typeof captured.patch?.workdir_lock, "boolean", "workdir_lock missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("WorkspaceSettings guest execution selector", () => {
  it("renders the three honest modes with the sandbox badge on synced", async () => {
    const fx = stubFetch(modalFetchHandler({}));
    const r = await renderModal(wsRow({ sync_policy: "synced" }), "sharing");
    try {
      const html = r.html();
      assert.ok(html.includes("guest execution"), "guest execution selector missing");
      assert.ok(html.includes("Sync only (default)") || html.includes("Sync only"), "sync_only option missing");
      assert.ok(html.includes("Docker unavailable"), "sandbox badge missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("local_strict patches allow_guest_local + strict approval atomically", async () => {
    const captured: { patch?: Record<string, unknown> } = {};
    const fx = stubFetch(modalFetchHandler(captured));
    const r = await renderModal(
      wsRow({ sync_policy: "synced", execution: { failover: "none", guest_mode: "local_strict" } }),
      "sharing"
    );
    try {
      await checkAdditionalDevice();
      await clickSave();
      const execution = (captured.patch?.execution || {}) as Record<string, unknown>;
      assert.equal(execution.guest_mode, "local_strict");
      assert.equal(execution.allow_guest_local, true);
      assert.equal(captured.patch?.approval_mode, "strict", "strict approval not pinned");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("container patches guest_mode + isolation without local opt-in", async () => {
    const captured: { patch?: Record<string, unknown> } = {};
    const fx = stubFetch(modalFetchHandler(captured));
    const r = await renderModal(
      wsRow({ sync_policy: "synced", execution: { failover: "none", guest_mode: "container" } }),
      "sharing"
    );
    try {
      await checkAdditionalDevice();
      await clickSave();
      const execution = (captured.patch?.execution || {}) as Record<string, unknown>;
      assert.equal(execution.guest_mode, "container");
      assert.equal(execution.allow_guest_local, false);
      assert.equal(captured.patch?.isolation, "container", "isolation not patched");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("sync_only patches an explicit hard block", async () => {
    const captured: { patch?: Record<string, unknown> } = {};
    const fx = stubFetch(modalFetchHandler(captured));
    const r = await renderModal(
      wsRow({ sync_policy: "synced", execution: { failover: "none", guest_mode: "sync_only" } }),
      "sharing"
    );
    try {
      await checkAdditionalDevice();
      await clickSave();
      const execution = (captured.patch?.execution || {}) as Record<string, unknown>;
      assert.equal(execution.guest_mode, "sync_only");
      assert.equal(execution.allow_guest_local, false);
      assert.equal(captured.patch?.isolation, undefined, "sync_only must not touch isolation");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});
