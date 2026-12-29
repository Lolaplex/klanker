import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { HubDevice, KlankerInstance, UserPlaneProfile } from "./types/klanker.ts";
import { UserProfileSettings } from "./components/UserProfileSettings.tsx";
import { DevicesSyncTab } from "./components/DevicesSyncTab.tsx";
import { clearSWRCache } from "./services/swrCache.ts";

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

function device(id: string, role: string, label = id): HubDevice {
  return {
    id,
    label,
    host_id: `host-${id}`,
    role,
    created_at: 1,
    last_seen: 2,
    has_token: true,
    connected: true,
  };
}

const profileInst = {
  id: "remote",
  kind: "remote",
  name: "remote",
  workspace: "w1",
  endpoint: { base_url: "http://r" },
} as unknown as KlankerInstance;

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

function stubProfileFetch(user: UserPlaneProfile, devices: HubDevice[], hubLinks: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const puts: Record<string, unknown>[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    if (url === "http://r/v1/klanker/user" && !init?.method) {
      return jsonResponse({ ok: true, user });
    }
    if (url === "http://r/v1/klanker/user?user=u_1" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      puts.push(body);
      return jsonResponse({
        ok: true,
        user: { ...user, sync_policy: body.sync_policy, sync_hosts: body.sync_hosts },
      });
    }
    if (url === "http://r/v1/klanker/user/memory?user=u_1") {
      return jsonResponse({ ok: true, files: [] });
    }
    if (url === "http://r/v1/workspaces/w1/members/self/profile") {
      return jsonResponse({ ok: true, member: { id: "dev-self", role: "owner" }, profile: {} });
    }
    if (url === "http://r/v1/hub/devices") {
      return jsonResponse({ ok: true, devices });
    }
    if (url === "http://r/v1/hub/links") {
      return jsonResponse(hubLinks);
    }
    if (url === "http://r/v1/devices") {
      return jsonResponse({ ok: true, uid: "u_1", devices: [] });
    }
    if (url === "http://r/v1/workspaces") {
      return jsonResponse({ ok: true, workspaces: [{ id: "w1", label: "Workspace One" }] });
    }
    if (url === "http://r/v1/hub/leases") {
      return jsonResponse({ ok: true, leases: [] });
    }
    if (url === "http://r/v1/host") {
      return jsonResponse({ ok: true, host_id: "host-self", host_label: "this host" });
    }
    return jsonResponse({ error: `unexpected ${url}` }, 404);
  };
  return {
    calls,
    puts,
    restore: () => void ((globalThis as { fetch: unknown }).fetch = orig),
  };
}

const flushProfile = async (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function renderProfileSettings(): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(UserProfileSettings, { instance: profileInst, workspace: "w1" }));
  });
  await flushProfile(50);
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function renderDevicesSyncSettings(): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(DevicesSyncTab, { instance: profileInst }));
  });
  await flushProfile(80);
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe("User sync editor in Devices", () => {
  it("shows a retryable profile-load error on 503 instead of spinning forever", async () => {
    let userDown = true;
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (url === "http://r/v1/klanker/user") {
        if (userDown) return jsonResponse({ error: "backend busy" }, 503);
        return jsonResponse({ ok: true, user: { id: "u_1", sync_policy: "local", sync_hosts: [] } });
      }
      if (url === "http://r/v1/workspaces/w1/members/self/profile") {
        return jsonResponse({ ok: true, member: { id: "dev-self", role: "owner" }, profile: {} });
      }
      if (url === "http://r/v1/klanker/user/memory?user=u_1") return jsonResponse({ ok: true, files: [] });
      if (url === "http://r/v1/hub/devices") return jsonResponse({ ok: true, devices: [device("dev-host", "host", "host laptop")] });
      if (url === "http://r/v1/hub/links") {
        return jsonResponse({ links: [], legacy_owner_links: [], owner_link_nudge: { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" } });
      }
      return jsonResponse({ error: `unexpected ${url}` }, 404);
    };
    const rendered = await renderProfileSettings();
    try {
      const retry = document.querySelector('[data-testid="profile-retry-btn"]') as HTMLButtonElement;
      assert.ok(retry, "profile retry button missing after 503");
      assert.ok((document.body.textContent || "").includes("backend busy"), "profile 503 message missing");
      userDown = false;
      await act(async () => retry.click());
      await flushProfile(80);
      assert.equal(document.querySelector('[data-testid="profile-retry-btn"]'), null, "profile retry still visible after successful reload");
      assert.ok((document.body.textContent || "").includes("u_1"), "reloaded user profile missing");
    } finally {
      rendered.unmount();
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });

  it("omits the retired Private Memory host-override card from Devices", async () => {
    const fx = stubProfileFetch(
      { id: "u_1", sync_policy: "synced", sync_hosts: ["dev-host"] },
      [device("dev-host", "host", "host laptop")],
      {
        links: [],
        legacy_owner_links: [],
        owner_link_nudge: { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" },
      },
    );
    const rendered = await renderDevicesSyncSettings();
    try {
      assert.equal(document.querySelector('[data-testid="user-sync-settings"]'), null, "retired Private Memory section should not render in Devices");
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });
});
