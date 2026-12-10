import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { DevicesPanel } from "./components/DevicesPanel.tsx";
import { FoldersPicker, folderBaseName, mergeFolder } from "./components/FoldersPicker.tsx";
import { WorkspaceModal } from "./components/WorkspaceModal.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

// Wave 22 oracle (klanker#175/#176 + sidebar logo menu + hub copy):
// logo-bar right-click menu, DevicesPanel herd/guests split with hub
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

describe("sidebar logo-bar context menu", () => {
  it("right-clicking the logo header opens the sidebar background menu", async () => {
    const r = await renderInDom(
      React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, sidebarProps()))
    );
    try {
      const bar = document.querySelector('[data-testid="sidebar-logo-bar"]') as HTMLElement;
      assert.ok(bar, "logo bar missing");
      await contextmenu(bar);
      const html = r.html();
      for (const label of ["Grouped by Klanker", "All Chats", "Last chatted", "Custom (drag order)", "Name (A–Z)", "Collapse all"]) {
        assert.ok(html.includes(label), `menu item ${label} missing`);
      }
    } finally {
      r.unmount();
    }
  });

  it("right-clicking the logo button itself still opens the menu (bubbles)", async () => {
    const r = await renderInDom(
      React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, sidebarProps()))
    );
    try {
      const btn = document.querySelector('[data-testid="sidebar-logo-bar"] button') as HTMLElement;
      assert.ok(btn, "logo button missing");
      await contextmenu(btn);
      assert.ok(r.html().includes("Grouped by Klanker"), "menu did not open from logo button");
    } finally {
      r.unmount();
    }
  });
});

// --- 2. DevicesPanel herd/guest split -----------------------------------------

describe("DevicesPanel herd vs guests", () => {
  const payloads = (url: string) => {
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

  it("renders hub badges and separates own herd from workspace guests", async () => {
    const fx = stubFetch(payloads);
    const r = await renderInDom(
      React.createElement(DevicesPanel, {
        instance: localInst,
        status: { is_running: true, port: 8787, state: "running" },
        instances: [localInst],
        onEditInstance: () => {},
        onConnect: () => {},
      } as never)
    );
    try {
      await flush(80);
      const html = r.html();
      assert.ok(html.includes(">hub</span>"), "hub badge missing");
      assert.ok(!html.includes(">relay</span>"), "stale relay badge remains");
      assert.ok(html.includes("your instances"), "instances heading missing");
      assert.ok(html.includes("workspace guests"), "guests heading missing");
      assert.ok(html.includes("never other workspaces"), "guest restriction subtitle missing");
      const herd = document.querySelector('[data-testid="devices-herd"]');
      const guests = document.querySelector('[data-testid="devices-guests"]');
      assert.ok(herd, "herd section missing");
      assert.ok(guests, "guests section missing");
      assert.ok(herd.textContent?.includes("phone"), "own device must be in herd");
      assert.ok(!herd.textContent?.includes("friend-laptop"), "guest leaked into herd");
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
    const r = await renderInDom(
      React.createElement(DevicesPanel, {
        instance: localInst,
        status: { is_running: true, port: 8787, state: "running" },
        instances: [localInst],
        onEditInstance: () => {},
        onConnect: () => {},
      } as never)
    );
    try {
      await flush(80);
      assert.equal(document.querySelector('[data-testid="devices-guests"]'), null, "empty guests section rendered");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("filters out self-host device rows that duplicate the this-device row", async () => {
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
    const r = await renderInDom(
      React.createElement(DevicesPanel, {
        instance: localInst,
        status: { is_running: true, port: 8787, state: "running" },
        instances: [localInst],
        onEditInstance: () => {},
        onConnect: () => {},
      } as never)
    );
    try {
      await flush(80);
      const herd = document.querySelector('[data-testid="devices-herd"]');
      assert.ok(herd, "herd section missing");
      assert.ok(!herd.textContent?.includes("klanker-desktop-WORKSTATION"), "self-host device rendered as duplicate row");
      assert.ok(herd.textContent?.includes("phone"), "unrelated device with different host_id must still render");
      assert.ok(herd.textContent?.includes("browser-tab"), "device without host_id must still render");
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

// --- 4+5. WorkspaceModal workdir lock + guest execution -------------------------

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
    if (url.includes("/v1/hub/devices")) return { devices: [] };
    if (url.includes("/v1/host")) return { ok: true, host_id: "host-me", host_label: "devbox", docker_ready: false };
    if (url.includes("/v1/workspaces/alpha") && (init?.method || "").toUpperCase() === "PATCH") {
      captured.patch = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      return { ok: true, workspace: { id: "alpha" } };
    }
    return { ok: true };
  };
}

async function renderModal(ws: WorkspaceRow, initialTab: "general" | "sharing" = "general") {
  const r = await renderInDom(
    React.createElement(WorkspaceModal, {
      instance: localInst,
      workspace: ws,
      initialTab,
      onSaved: () => {},
      onClose: () => {},
    } as never)
  );
  await flush(30);
  return r;
}

async function clickSave() {
  const btn = [...document.querySelectorAll("button")].find((b) => b.textContent === "save") as HTMLButtonElement;
  assert.ok(btn, "save button missing");
  await click(btn);
  await flush(30);
}

describe("WorkspaceModal workdir lock boundary", () => {
  it("is forced on + disabled for shared workspaces with the sandbox caption", async () => {
    const fx = stubFetch(modalFetchHandler({}));
    const r = await renderModal(wsRow({ sync_policy: "shared" }));
    try {
      const sw = document.querySelector('[aria-label="workdir lock"]') as HTMLElement;
      assert.ok(sw, "workdir lock switch missing");
      assert.equal(sw.getAttribute("aria-checked"), "true", "lock not forced on");
      assert.ok(sw.hasAttribute("disabled") || sw.getAttribute("data-disabled") !== null || sw.getAttribute("aria-disabled") === "true" || sw.hasAttribute("data-disabled"), "lock not disabled");
      assert.ok(r.html().includes("Always locked on shared workspaces"), "shared caption missing");
    } finally {
      r.unmount();
      fx.restore();
    }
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
      await clickSave();
      assert.deepEqual(captured.patch?.folders, ["C:\\proj\\alpha-app"], "folders not patched");
      assert.equal(typeof captured.patch?.workdir_lock, "boolean", "workdir_lock missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("WorkspaceModal guest execution selector", () => {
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
