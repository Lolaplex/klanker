import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it, test } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

import {
  buildUserSyncPatch,
  cleanUserSyncHostIds,
  hubLinksExposeOwnerState,
  legacyOwnerLinkHubs,
  ownerLinkHostDevices,
  unknownUserSyncHosts,
  userSyncHostChoices,
  userSyncHostDevices,
} from "./userSync.ts";
import type { HubDevice, HubLinksState, KlankerInstance, UserPlaneProfile } from "./types/klanker.ts";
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

function linksState(overrides: Partial<HubLinksState> = {}): HubLinksState {
  return {
    links: [],
    legacy_owner_links: [],
    owner_link_nudge: { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" },
    ...overrides,
  };
}

test("user-sync host candidates admit only host evidence and keep unknown stored ids visible", () => {
  const devices = [
    device("dev-host-b", "host", "beta host"),
    device("dev-guest", "ws_member", "guest"),
    device("dev-client", "client", "client"),
    device("bad id", "host", "malformed"),
    device("dev-host-a", "host", "alpha host"),
  ];
  const state = linksState({
    links: [
      {
        hub_id: "hub-owner",
        hub_url: "https://hub",
        device_id: "dev-linked",
        label: "this laptop",
        connected_at: 3,
        connected: true,
        owner_link: true,
        owner_link_state: "owner",
      },
      {
        hub_id: "hub-legacy",
        hub_url: "https://old",
        device_id: "dev-legacy",
        label: "old laptop",
        connected_at: 2,
        connected: false,
        owner_link: null,
        owner_link_state: "legacy",
      },
      {
        hub_id: "hub-guest",
        hub_url: "https://guest",
        device_id: "dev-guest-link",
        label: "guest credential",
        connected_at: 1,
        connected: false,
        owner_link: false,
        owner_link_state: "ws_member",
      },
    ],
  });

  assert.deepEqual(userSyncHostDevices(devices, state).map((d) => d.id), [
    "dev-host-a",
    "dev-host-b",
    "dev-linked",
  ]);
  assert.deepEqual(ownerLinkHostDevices(state).map((d) => d.id), ["dev-linked"]);

  const rows = userSyncHostChoices(["dev-host-b", "dev-stale"], devices, state);
  assert.deepEqual(rows.map((row) => [row.id, row.selected, row.knownHost]), [
    ["dev-host-a", false, true],
    ["dev-host-b", true, true],
    ["dev-linked", false, true],
    ["dev-stale", true, false],
  ]);
});

test("unknownUserSyncHosts is fail-closed for registry guests, clients, unknowns, and legacy links", () => {
  const devices = [device("dev-host", "host"), device("dev-guest", "ws_member"), device("dev-client", "client")];
  const state = linksState({
    links: [
      {
        hub_id: "hub-owner",
        hub_url: "https://hub",
        device_id: "dev-linked",
        label: "this laptop",
        connected_at: 1,
        connected: true,
        owner_link: true,
        owner_link_state: "owner",
      },
      {
        hub_id: "hub-legacy",
        hub_url: "https://old",
        device_id: "dev-legacy",
        label: "old laptop",
        connected_at: 1,
        connected: false,
        owner_link: null,
        owner_link_state: "legacy",
      },
    ],
  });
  assert.deepEqual(
    unknownUserSyncHosts(["dev-host", "dev-linked", "dev-guest", "dev-client", "dev-missing", "dev-legacy"], devices, state),
    ["dev-guest", "dev-client", "dev-missing", "dev-legacy"],
  );
});

test("buildUserSyncPatch writes explicit local/synced policy and refuses empty or malformed enabled sets", () => {
  assert.deepEqual(buildUserSyncPatch(false, ["dev-host"]), { sync_policy: "local", sync_hosts: [] });
  assert.deepEqual(buildUserSyncPatch(true, [" dev-host ", "dev-host", "dev-other"]), {
    sync_policy: "synced",
    sync_hosts: ["dev-host", "dev-other"],
  });
  assert.throws(() => buildUserSyncPatch(true, []), /at least one host/);
  assert.throws(() => buildUserSyncPatch(true, ["bad id"]), /Invalid host device id/);
  assert.deepEqual(cleanUserSyncHostIds([" a ", "", "a", "b"]), ["a", "b"]);
});

test("legacy owner-link nudge is advisory metadata and old relays stay distinguishable", () => {
  const state = linksState({
    legacy_owner_links: ["hub-legacy"],
    owner_link_nudge: { needed: true, count: 1, hubs: ["hub-legacy"], command: "klanker hub mark-owner <hub>" },
  });
  assert.deepEqual(legacyOwnerLinkHubs(state), ["hub-legacy"]);
  assert.equal(hubLinksExposeOwnerState(state), true);

  const oldRelay = { links: [], legacy_owner_links: undefined, owner_link_nudge: undefined } as HubLinksState;
  assert.deepEqual(legacyOwnerLinkHubs(oldRelay), []);
  assert.equal(hubLinksExposeOwnerState(oldRelay), false);

  const noNudge = linksState();
  assert.deepEqual(legacyOwnerLinkHubs(noNudge), []);
  assert.equal(hubLinksExposeOwnerState(noNudge), true);
});

// --- Devices & Sync surface: the pure fail-closed rules above are wired
// into the replication operator UI without silent mutation or hidden ws_member choices.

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

describe("User sync editor in Devices & Sync", () => {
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

  it("shows the legacy owner-link nudge, hides non-host candidates, and refuses a stored unknown id", async () => {
    const fx = stubProfileFetch(
      { id: "u_1", sync_policy: "synced", sync_hosts: ["dev-stale"] },
      [
        device("dev-host", "host", "host laptop"),
        device("dev-guest", "ws_member", "ws member handheld"),
        device("dev-client", "client", "browser client"),
      ],
      {
        links: [
          { hub_id: "hub-owner", hub_url: "https://hub", device_id: "dev-linked", label: "owner linked laptop", connected_at: 2, connected: true, owner_link: true, owner_link_state: "owner", needs_owner_link_assertion: false },
          { hub_id: "hub-legacy", hub_url: "https://old", device_id: "dev-legacy", label: "old", connected_at: 1, connected: false, owner_link: null, owner_link_state: "legacy", needs_owner_link_assertion: true },
        ],
        legacy_owner_links: ["hub-legacy"],
        owner_link_nudge: { needed: true, count: 1, hubs: ["hub-legacy"], command: "klanker hub mark-owner <hub>" },
      },
    );
    const rendered = await renderDevicesSyncSettings();
    try {
      const syncSection = document.querySelector('[data-testid="user-sync-settings"]') as HTMLElement;
      assert.ok(syncSection, "user sync section missing");
      const html = syncSection.innerHTML;
      assert.ok(html.includes("Legacy hub links need review"), "legacy nudge missing");
      assert.ok(html.includes("klanker hub mark-owner hub-legacy"), "copyable repair command missing");
      assert.ok(html.includes("Copy repair command"), "copy action missing");
      assert.ok(html.includes("host laptop"), "host candidate missing");
      assert.ok(html.includes("this host"), "owner-marked link device did not use the real local host label");
      assert.ok(!html.includes("This device via"), "synthetic owner-link label leaked");
      assert.ok(!html.includes("ws member handheld"), "ws_member device was offered as a user-sync host");
      assert.ok(!html.includes("browser client"), "client device was offered as a user-sync host");
      assert.ok(html.includes("dev-stale"), "stored unknown id must remain visible");
      assert.ok(html.includes("not a paired host"), "stored unknown id is not marked as a refusal");
      const save = [...syncSection.querySelectorAll("button")].find((b) => b.textContent?.includes("Save sync policy")) as HTMLButtonElement;
      assert.ok(save, "save button missing");
      assert.equal(save.disabled, true, "unknown stored host must block the save fail-closed");
      assert.equal(
        fx.calls.some((c) => (c.init?.method || "GET") !== "GET"),
        false,
        "rendering the nudge must never write or auto-assert owner_link",
      );
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });

  it("re-checks owner-link evidence after the operator repairs a legacy link", async () => {
    const linksPayload: {
      links: Record<string, unknown>[];
      legacy_owner_links: string[];
      owner_link_nudge: { needed: boolean; count: number; hubs: string[]; command: string };
    } = {
      links: [
        { hub_id: "hub-legacy", hub_url: "https://old", device_id: "dev-legacy", label: "old", connected_at: 1, connected: false, owner_link: null, owner_link_state: "legacy", needs_owner_link_assertion: true },
      ],
      legacy_owner_links: ["hub-legacy"],
      owner_link_nudge: { needed: true, count: 1, hubs: ["hub-legacy"], command: "klanker hub mark-owner <hub>" },
    };
    const fx = stubProfileFetch(
      { id: "u_1", sync_policy: "local", sync_hosts: [] },
      [device("dev-host", "host", "host laptop")],
      linksPayload,
    );
    const rendered = await renderDevicesSyncSettings();
    try {
      assert.ok(rendered.html().includes("Legacy hub links need review"), "initial legacy nudge missing");
      linksPayload.links = [
        { hub_id: "hub-legacy", hub_url: "https://old", device_id: "dev-legacy", label: "old", connected_at: 1, connected: false, owner_link: true, owner_link_state: "owner", needs_owner_link_assertion: false },
      ];
      linksPayload.legacy_owner_links = [];
      linksPayload.owner_link_nudge = { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" };
      const recheck = [...document.querySelectorAll("button")].find((b) => b.textContent === "Re-check") as HTMLButtonElement;
      assert.ok(recheck, "re-check button missing");
      await act(async () => recheck.click());
      await flushProfile(50);
      assert.ok(!rendered.html().includes("Legacy hub links need review"), "resolved legacy nudge still visible");
      assert.ok(rendered.html().includes("legacy hub links resolved"), "resolution note missing");
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });

  it("saves the fleet-default synced policy after one calm toggle, with host selection behind an explicit override", async () => {
    const fx = stubProfileFetch(
      { id: "u_1", sync_policy: "local", sync_hosts: [] },
      [device("dev-host", "host", "host laptop")],
      {
        links: [],
        legacy_owner_links: [],
        owner_link_nudge: { needed: false, count: 0, hubs: [], command: "klanker hub mark-owner <hub>" },
      },
    );
    const rendered = await renderDevicesSyncSettings();
    try {
      const toggle = document.querySelector('[data-testid="user-sync-settings"] [role="switch"]') as HTMLElement;
      assert.ok(toggle, "sync switch missing");
      assert.equal(document.querySelector('[data-testid="user-sync-host-editor"]'), null, "duplicate host checkbox table rendered in the calm default");
      await act(async () => toggle.click());
      await flushProfile();
      const override = document.querySelector('[data-testid="user-sync-host-override-btn"]') as HTMLButtonElement;
      assert.ok(override, "explicit host-selection override missing");
      await act(async () => override.click());
      await flushProfile();
      const row = [...document.querySelectorAll("label")].find((el) => el.textContent?.includes("host laptop"));
      const box = row?.querySelector('input[type="checkbox"]') as HTMLInputElement;
      assert.ok(box, "host checkbox missing behind explicit override");
      assert.equal(box.checked, true, "calm fleet default did not preselect the owner host");
      const save = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Save sync policy")) as HTMLButtonElement;
      assert.ok(save, "save button missing");
      assert.equal(save.disabled, false, "valid host selection should be saveable");
      await act(async () => save.click());
      await flushProfile(50);
      assert.deepEqual(fx.puts, [{ sync_policy: "synced", sync_hosts: ["dev-host"] }]);
      assert.ok(rendered.html().includes("user sync saved"), "save confirmation missing");
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });
});
