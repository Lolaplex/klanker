import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import { dialogs } from "./services/dialogs.ts";
import { until } from "./testing/until.ts";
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
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("DevicesSyncTab hub switching, disconnect, and revoked device cleanup", () => {
  it("exposes Make hub, Disconnect on hub row, Server badge, and working Delete for removed devices", async () => {
    let devices = [
      {
        device_id: "dev-pc",
        host_id: "host-pc",
        label: "Desktop PC",
        role: "hub",
        is_hub: true,
        host_kind: "desktop",
        is_server: false,
        is_self: false,
        online: true,
        status: "active",
        sync_mode: "full",
        excluded_workspaces: [],
      },
      {
        device_id: "dev-vps",
        host_id: "host-vps",
        label: "Coolify VPS",
        role: "host",
        is_hub: false,
        host_kind: "server",
        is_server: true,
        is_self: true,
        online: true,
        status: "active",
        sync_mode: "full",
        excluded_workspaces: [],
      },
      {
        device_id: "dev-old",
        host_id: "host-old",
        label: "Old Laptop",
        role: "host",
        is_hub: false,
        status: "revoked",
        sync_mode: "full",
        excluded_workspaces: [],
      },
    ];

    const stub = stubFetch((url, init) => {
      if (url.endsWith("/v1/devices") && !init?.method) {
        return jsonRes({ ok: true, uid: "u_owner", devices, workspaces: [{ id: "alpha", label: "Projekt Alpha" }] });
      }
      if (url.endsWith("/v1/devices/self/make-hub") && init?.method === "POST") {
        devices = devices.map((d) => ({
          ...d,
          role: d.host_id === "host-vps" ? "hub" : "host",
          is_hub: d.host_id === "host-vps",
        }));
        return jsonRes({ ok: true, hub_host_id: "host-vps", switched: true });
      }
      if (url.endsWith("/v1/devices/host-pc/disconnect") && init?.method === "POST") {
        return jsonRes({ ok: true, disconnected: "hub_link", hub_id: "host-pc" });
      }
      if (url.endsWith("/v1/devices/host-old") && init?.method === "DELETE") {
        devices = devices.filter((d) => d.host_id !== "host-old");
        return jsonRes({ ok: true, deleted: true, device_id: "host-old" });
      }
      if (url.includes("/v1/hub/links")) return jsonRes({ links: [{ hub_id: "host-pc", hub_url: "http://192.168.1.20:8787", device_id: "dev-vps", label: "Desktop PC", connected: true }] });
      if (url.includes("/v1/hub/devices")) return jsonRes({ devices: [] });
      if (url.includes("/v1/hub/leases")) return jsonRes({ leases: [] });
      if (url.includes("/v1/host")) return jsonRes({ ok: true, host_id: "host-vps", host_label: "Coolify VPS" });
      if (url.includes("/v1/sync/status")) return jsonRes({ ok: true, phase: "synced", hub_connected: true, synced_count: 1, total_count: 1 });
      return null;
    });

    const origConfirm = dialogs.confirm;
    dialogs.confirm = async () => true;
    const r = await renderInDom(<DevicesSyncTab instance={inst} workspaces={[{ id: "alpha", label: "Projekt Alpha" } as WorkspaceRow]} />);
    try {
      await until(() => document.querySelector("[data-testid='make-hub-host-vps']"), "Make hub button");
      assert.ok((document.body.textContent || "").includes("Server"), "Server badge missing");

      // Hub row exposes Disconnect directly in the main device list.
      const disconnectHubBtn = document.querySelector("[data-testid='disconnect-device-host-pc']");
      assert.ok(disconnectHubBtn, "Disconnect button missing on hub row");
      await click(disconnectHubBtn);
      await until(
        () => stub.calls.some((c) => c.url.endsWith("/v1/devices/host-pc/disconnect") && c.init?.method === "POST"),
        "disconnect POST",
      );

      // Switch hub to Coolify VPS (self).
      const makeHubBtn = document.querySelector("[data-testid='make-hub-host-vps']") as HTMLElement;
      await click(makeHubBtn);
      await until(
        () => stub.calls.some((c) => c.url.endsWith("/v1/devices/self/make-hub") && c.init?.method === "POST"),
        "make-hub POST",
      );

      // Removed devices row has a working Delete button (calls DELETE /v1/devices/host-old)
      // and removes the device from the list cleanly.
      const deleteRevokedBtn = document.querySelector("[data-testid='delete-revoked-device-dev-old']") as HTMLElement;
      assert.ok(deleteRevokedBtn, "Delete revoked device button missing");
      assert.ok((deleteRevokedBtn.textContent || "").includes("Delete"), "Delete label missing");
      await click(deleteRevokedBtn);
      await until(
        () => stub.calls.some((c) => c.url.endsWith("/v1/devices/host-old") && c.init?.method === "DELETE"),
        "delete revoked POST",
      );
      await until(() => !document.querySelector("[data-device-row='dev-old']"), "revoked row removal");
    } finally {
      dialogs.confirm = origConfirm;
      r.unmount();
      stub.restore();
    }
  });
});
