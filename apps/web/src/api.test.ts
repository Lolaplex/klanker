import assert from "node:assert/strict";
import { test } from "node:test";
import { api, ensureLocalServePort, setAuthExpiredHandler } from "./services/api.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// Node host: no __TAURI__ → caps.keyring=false → every hub method takes
// the same-origin fetch path, so a fetch stub covers the whole surface.

// Browser-ish window for localInstance() — never Tauri.
Object.defineProperty(globalThis, "window", {
  value: { location: { hostname: "hub.example.com" } },
  configurable: true,
});

const lsStore = new Map<string, string>();
const lsStub = {
  getItem: (k: string) => lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
  removeItem: (k: string) => void lsStore.delete(k),
  clear: () => lsStore.clear(),
};
Object.defineProperty(globalThis, "localStorage", { value: lsStub, configurable: true });

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

interface Call {
  url: string;
  init?: RequestInit;
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

function reset() {
  lsStore.clear();
  lsStore.set("klanker.instances_migrated", "1"); // skip legacy LS import path
}

test("fetchHubLinks/devices/leases GET the local relay and parse rows", async () => {
  const { calls, restore } = stubFetch(async (url) => {
    if (url === "/v1/hub/links") {
      return jsonRes({
        ok: true,
        links: [{ hub_id: "h1", hub_url: "https://hub:8787", device_id: "dev-a", label: "hub", connected_at: 1, connected: true }],
      });
    }
    if (url === "/v1/hub/devices") {
      return jsonRes({
        ok: true,
        devices: [{ id: "dev-a", label: "laptop", host_id: "host_x", role: "member", created_at: 1, last_seen: 2, has_token: true, connected: true }],
      });
    }
    if (url === "/v1/hub/leases") {
      return jsonRes({
        ok: true,
        leases: [{ ws: "w1", session: "s1", holder: "dev-a", run_id: "r1", fence: 3, expires_in: 12.5 }],
      });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const links = await api.fetchHubLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0].hub_id, "h1");
    assert.equal(links[0].connected, true);

    const devices = await api.fetchHubDevices();
    assert.equal(devices[0].id, "dev-a");
    assert.equal(devices[0].host_id, "host_x");

    const leases = await api.fetchHubLeases();
    assert.equal(leases[0].holder, "dev-a");
    assert.equal(leases[0].fence, 3);

    assert.deepEqual(
      calls.map((c) => `${c.init?.method || "GET"} ${c.url}`),
      ["GET /v1/hub/links", "GET /v1/hub/devices", "GET /v1/hub/leases"]
    );
  } finally {
    restore();
  }
});

test("fetchHubLinksState preserves owner-link evidence without inferring legacy rows", async () => {
  const { restore } = stubFetch(async (url) => {
    assert.equal(url, "/v1/hub/links");
    return jsonRes({
      ok: true,
      links: [
        { hub_id: "hub-legacy", hub_url: "https://old", device_id: "dev-legacy", label: "old", connected_at: 1, connected: false, owner_link: null, owner_link_state: "legacy", needs_owner_link_assertion: true },
        { hub_id: "hub-guest", hub_url: "https://guest", device_id: "dev-guest", label: "guest", connected_at: 1, connected: false, owner_link: false, owner_link_state: "ws_member", needs_owner_link_assertion: false },
      ],
      legacy_owner_links: ["hub-legacy"],
      owner_link_nudge: { needed: true, count: 1, hubs: ["hub-legacy"], command: "klanker hub mark-owner <hub>" },
    });
  });
  try {
    const state = await api.fetchHubLinksState();
    assert.deepEqual(state.legacy_owner_links, ["hub-legacy"]);
    assert.equal(state.owner_link_nudge?.needed, true);
    assert.equal(state.owner_link_nudge?.command, "klanker hub mark-owner <hub>");
    assert.equal(state.links[0].owner_link, null);
    assert.equal(state.links[0].owner_link_state, "legacy");
    assert.equal(state.links[0].needs_owner_link_assertion, true);
    assert.equal(state.links[1].owner_link_state, "ws_member");
    assert.equal(state.links[1].needs_owner_link_assertion, false);
  } finally {
    restore();
  }
});

test("connectHub POSTs the invite to /v1/hub/connect", async () => {
  const { calls, restore } = stubFetch(async (url, init) => {
    assert.equal(url, "/v1/hub/connect");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.url, "https://hub:8787/#pair=tok123");
    assert.equal(body.label, "my hub");
    return jsonRes({ ok: true, hub_id: "h9", device_id: "dev-me", connected: true });
  });
  try {
    const r = await api.connectHub({ url: "https://hub:8787/#pair=tok123", label: "my hub" });
    assert.equal(r.ok, true);
    assert.equal(r.hub_id, "h9");
    assert.equal(r.connected, true);
    assert.equal(calls[0].init?.method, "POST");
  } finally {
    restore();
  }
});

test("disconnectHub and revokeHubDevice issue the right DELETEs", async () => {
  const { calls, restore } = stubFetch(async () => jsonRes({ ok: true }));
  try {
    await api.disconnectHub("hub-1");
    await api.revokeHubDevice("dev-abc");
    assert.deepEqual(
      calls.map((c) => `${c.init?.method} ${c.url}`),
      ["DELETE /v1/hub/links/hub-1", "DELETE /v1/hub/devices/dev-abc"]
    );
  } finally {
    restore();
  }
});

test("createWsInvite POSTs ws + ttl_sec and returns the pair payload", async () => {
  const { restore } = stubFetch(async (url, init) => {
    assert.equal(url, "/v1/ws/invite");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.ws, "work");
    assert.equal(body.ttl_sec, 120);
    return jsonRes({ ok: true, mode: "ws", code: "ABCD-EFGH", token: "tok", pair_url: "http://h/#pair=tok", expires_in: 120, expires_at: 999, host_id: "host_h", ws: "work" });
  });
  try {
    const inv = await api.createWsInvite("work", 120);
    assert.equal(inv.code, "ABCD-EFGH");
    assert.equal(inv.pair_url, "http://h/#pair=tok");
    assert.equal(inv.ws, "work");
  } finally {
    restore();
  }
});

test("patchWorkspacePolicy PATCHes only the policy keys", async () => {
  const { restore } = stubFetch(async (url, init) => {
    assert.equal(url, "/v1/workspaces/shared-ws");
    assert.equal(init?.method, "PATCH");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body, { sync_policy: "shared", sync_hosts: ["dev-a", "dev-b"], default_host: "dev-a" });
    return jsonRes({ ok: true, workspace: { id: "shared-ws", label: "Shared" } });
  });
  try {
    const row = await api.patchWorkspacePolicy("shared-ws", {
      sync_policy: "shared",
      sync_hosts: ["dev-a", "dev-b"],
      default_host: "dev-a",
    });
    assert.equal(row?.id, "shared-ws");
    assert.equal(row?.label, "Shared");
  } finally {
    restore();
  }
});

test("repo paths GET and PUT the workspace host-path map", async () => {
  const { calls, restore } = stubFetch(async (url, init) => {
    assert.equal(url, "/v1/workspaces/w1/repo-paths");
    if (init?.method === "PUT") {
      assert.deepEqual(JSON.parse(String(init.body)), {
        paths: { klanker: "C:/code/klanker" },
      });
      return jsonRes({ ok: true });
    }
    return jsonRes({ ok: true, paths: { klanker: "C:/code/klanker", ignored: 7 } });
  });
  try {
    const paths = await api.fetchRepoPaths("w1");
    assert.deepEqual(paths, { klanker: "C:/code/klanker" });
    await api.putRepoPaths("w1", { klanker: "C:/code/klanker" });
    assert.deepEqual(
      calls.map((c) => `${c.init?.method || "GET"} ${c.url}`),
      ["GET /v1/workspaces/w1/repo-paths", "PUT /v1/workspaces/w1/repo-paths"]
    );
  } finally {
    restore();
  }
});

test("fetchWorkspaceHosts returns the member/presence payload", async () => {
  const { restore } = stubFetch(async (url) => {
    assert.equal(url, "/v1/workspaces/w1/hosts");
    return jsonRes({
      ok: true,
      workspace: "w1",
      sync_policy: "shared",
      owner: "dev-a",
      default_host: "dev-a",
      hub_offline: false,
      hosts: [
        { device_id: "dev-a", label: "laptop", role: "owner", self: true, online: true, via: "channel", last_seen: 5, status: "online", leases: [] },
        { device_id: "dev-b", label: "vps", role: "member", self: false, online: false, via: "channel", last_seen: 0, status: "offline", leases: [{ session: "s1", run_id: "r1", fence: 1, expires_in: 8 }] },
      ],
    });
  });
  try {
    const r = await api.fetchWorkspaceHosts("w1");
    assert.equal(r.sync_policy, "shared");
    assert.equal(r.hub_offline, false);
    assert.equal(r.hosts.length, 2);
    assert.equal(r.hosts[0].role, "owner");
    assert.equal(r.hosts[1].leases[0].session, "s1");
  } finally {
    restore();
  }
});

test("adoptWorkspace POSTs the workspace collision adoption contract", async () => {
  const { calls, restore } = stubFetch(async (url) => {
    assert.equal(url, "/v1/workspaces/w1/adopt");
    return jsonRes({ ok: true, workspace: "w1", adopted: true });
  });
  try {
    const plain = await api.adoptWorkspace("w1");
    assert.equal(plain.ok, true);
    assert.equal(plain.adopted, true);
    const scoped = await api.adoptWorkspace("w1", "hub-1");
    assert.equal(scoped.workspace, "w1");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {});
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { hub: "hub-1" });
  } finally {
    restore();
  }
});

test("switchSessionHost POSTs host+force and returns 409 conflicts parsed", async () => {
  let respondConflict = false;
  const { calls, restore } = stubFetch(async (url, init) => {
    assert.equal(url, "/v1/workspaces/w1/sessions/s1/host");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.host, "dev-b");
    if (respondConflict) {
      return jsonRes({ ok: false, error: "lease_held", holder: "dev-a", status: 409 }, 409);
    }
    return jsonRes({ ok: true, session: "s1", host: "dev-b", checkpoint: { pushed: true } });
  });
  try {
    const ok = await api.switchSessionHost("w1", "s1", "dev-b");
    assert.equal(ok.ok, true);
    assert.equal(ok.host, "dev-b");

    respondConflict = true;
    const conflict = await api.switchSessionHost("w1", "s1", "dev-b", true);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, "lease_held");
    assert.equal(conflict.holder, "dev-a");
    assert.equal(calls.every((c) => c.init?.method === "POST"), true);
  } finally {
    restore();
  }
});

test("listKlankers keeps via=channel + device_id and never POSTs /v1/remotes", async () => {
  reset();
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "/v1/remotes" && !init?.method) {
      return jsonRes({
        remotes: [
          { id: "dev-abc", base_url: "", label: "peer box", via: "channel", device_id: "abc", has_secret: false },
          { id: "vps", base_url: "https://vps.example:8787", label: "VPS", has_secret: true },
        ],
      });
    }
    return jsonRes({ error: "unexpected" }, 500);
  });
  try {
    const list = await api.listKlankers();
    const channel = list.find((i) => i.id === "dev-abc") as KlankerInstance;
    assert.equal(channel.via, "channel");
    assert.equal(channel.device_id, "abc");
    assert.equal(channel.name, "peer box");
    const relay = list.find((i) => i.id === "vps") as KlankerInstance;
    assert.equal(relay.via, "relay");
    assert.equal(relay.device_id, undefined);
    // No auto-migration: the poll issues only the single GET.
    assert.deepEqual(calls.map((c) => `${c.init?.method || "GET"} ${c.url}`), ["GET /v1/remotes"]);
  } finally {
    restore();
  }
});

test("listKlankers always puts the same-origin local instance first (web herd)", async () => {
  reset();
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "/v1/remotes" && !init?.method) {
      return jsonRes({
        remotes: [
          { id: "vps", base_url: "https://vps.example:8787", label: "VPS", has_secret: true },
        ],
      });
    }
    return jsonRes({ error: "unexpected" }, 500);
  });
  try {
    const list = await api.listKlankers();
    // The serving relay IS the local instance — present no matter how many
    // remotes are mounted. herd["local"] undefined was the empty-sidebar bug.
    assert.equal(list[0].id, "local");
    assert.equal(list[0].kind, "local");
    assert.equal(list[0].endpoint?.base_url, "");
    assert.ok(list.some((i) => i.id === "vps"));
    // Synthetic entry is never persisted — still a single read-only GET.
    assert.deepEqual(calls.map((c) => `${c.init?.method || "GET"} ${c.url}`), ["GET /v1/remotes"]);
  } finally {
    restore();
  }
});

test("listKlankers keeps local first even when /v1/remotes is unreachable", async () => {
  reset();
  const { restore } = stubFetch(async () => jsonRes({ error: "boom" }, 500));
  try {
    const list = await api.listKlankers();
    assert.equal(list[0].id, "local");
    assert.equal(list[0].kind, "local");
  } finally {
    restore();
  }
});

test("ensureLocalServePort never probes loopback ports in a browser context", async () => {
  reset();
  const { calls, restore } = stubFetch(async () => jsonRes({ host_id: "h" }));
  try {
    // A browser never has a managed serve: no 127.0.0.1:8787 spam, ever.
    const port = await ensureLocalServePort();
    assert.equal(port, null);
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test("401 on a same-origin API call fires the auth-expired handler", async () => {
  reset();
  let fired = 0;
  setAuthExpiredHandler(() => {
    fired++;
  });
  const { restore } = stubFetch(async () => jsonRes({ error: "unauthorized" }, 401));
  try {
    const { localInstance } = await import("./services/api.ts");
    await assert.rejects(api.listWorkspaces(localInstance()));
    assert.ok(fired >= 1, "auth-expired handler must fire on a dead session cookie");
  } finally {
    setAuthExpiredHandler(null);
    restore();
  }
});

test("401 on /v1/auth/login never fires the auth-expired handler", async () => {
  reset();
  let fired = 0;
  setAuthExpiredHandler(() => {
    fired++;
  });
  const { restore } = stubFetch(async () => jsonRes({ error: "bad token" }, 401));
  try {
    const { localInstance } = await import("./services/api.ts");
    await assert.rejects(api.login(localInstance(), "wrong-token"));
    assert.equal(fired, 0);
  } finally {
    setAuthExpiredHandler(null);
    restore();
  }
});

test("401 through the remote proxy never fires the auth-expired handler", async () => {
  reset();
  let fired = 0;
  setAuthExpiredHandler(() => {
    fired++;
  });
  const { restore } = stubFetch(async () => jsonRes({ error: "unauthorized" }, 401));
  try {
    const mounted = {
      id: "vps",
      kind: "remote",
      via: "relay",
      endpoint: { base_url: "https://vps.example:8787" },
    } as KlankerInstance;
    await assert.rejects(api.listWorkspaces(mounted));
    assert.equal(fired, 0);
  } finally {
    setAuthExpiredHandler(null);
    restore();
  }
});

test("401 HTML error bodies never surface tags in thrown messages", async () => {
  reset();
  const html =
    '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">\n' +
    "<html><head><title>Error response</title></head><body><h1>Error response</h1>" +
    "<p>Error code: 401</p><p>Message: unauthorized.</p></body></html>";
  const { restore } = stubFetch(
    async () =>
      new Response(html, { status: 401, headers: { "Content-Type": "text/html" } })
  );
  try {
    const { localInstance } = await import("./services/api.ts");
    const err = await api.listWorkspaces(localInstance()).then(
      () => new Error("should have thrown"),
      (e) => e as Error
    );
    assert.equal(/<[^>]+>/.test(err.message), false, `tags leaked: ${err.message}`);
    assert.match(err.message, /session expired/i);
  } finally {
    restore();
  }
});

test("deleteKlanker routes dev- ids to /v1/hub/devices, others to /v1/remotes", async () => {
  reset();
  const remotes = {
    remotes: [
      { id: "dev-abc", base_url: "", label: "peer", via: "channel", device_id: "abc", has_secret: false },
      { id: "vps", base_url: "https://vps.example", label: "VPS", has_secret: false },
    ],
  };
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "/v1/remotes" && !init?.method) return jsonRes(remotes);
    return jsonRes({ ok: true });
  });
  try {
    await api.deleteKlanker("dev-abc");
    await api.deleteKlanker("vps");
    const deletes = calls.filter((c) => c.init?.method === "DELETE").map((c) => c.url);
    assert.deepEqual(deletes, ["/v1/hub/devices/abc", "/v1/remotes/vps"]);
    // The channel row was never touched on /v1/remotes.
    assert.equal(calls.some((c) => c.url === "/v1/remotes/dev-abc"), false);
  } finally {
    restore();
  }
});

test("saveSettings/loadSettings round-trips hub_mode with default false", async () => {
  reset();
  await api.saveSettings({ workspace: "w", autostart: true, hub_mode: true });
  const loaded = await api.loadSettings();
  assert.equal(loaded.hub_mode, true);
  assert.equal(loaded.autostart, true);

  // A pre-hub_mode stored blob loads with the false default.
  lsStore.set("klanker.settings", JSON.stringify({ workspace: "x", autostart: false }));
  const old = await api.loadSettings();
  assert.equal(old.hub_mode, false);
});

const remoteInst = (base_url: string): KlankerInstance => ({
  id: "r",
  name: "r",
  slug: "r",
  role: "remote",
  provider: "",
  model: "",
  workspace: "",
  lock_workspace: false,
  port: 0,
  system_prompt: "",
  kind: "remote",
  endpoint: { base_url },
  created_at: "",
  updated_at: "",
});

test("management requests honor their explicit timeout instead of hanging forever", async () => {
  const inst = remoteInst("http://r");
  const { restore } = stubFetch(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }));
  try {
    const started = Date.now();
    await assert.rejects(
      api.listOwnerDeviceFleet(inst, { timeoutMs: 25 }),
      /request timed out after 1s/
    );
    assert.ok(Date.now() - started < 1000, "timeout did not bound the management request promptly");
  } finally {
    restore();
  }
});

test("sync v2 owner-device and calm-status endpoints use the canonical wire contract", async () => {
  const inst = remoteInst("http://r");
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "http://r/v1/devices" && !init?.method) {
      return jsonRes({
        ok: true,
        uid: "u_owner",
        workspaces: [{ id: "alpha", label: "Alpha" }],
        devices: [{ device_id: "dev-mac", host_id: "host-mac", label: "MacBook", display_name: "MacBook", is_self: true, online: true, status: "active" }],
      });
    }
    if (url === "http://r/v1/devices/host-mac" && init?.method === "PATCH") {
      return jsonRes({ ok: true, device_id: "dev-mac", host_id: "host-mac", label: "Fleet Mac", display_name: "Fleet Mac" });
    }
    if (url === "http://r/v1/sync/status") {
      return jsonRes({ ok: true, phase: "syncing", hub_connected: true, synced_count: 4, total_count: 7, workspaces: { alpha: { state: "bootstrapping" } } });
    }
    if (url === "http://r/v1/workspaces") {
      return jsonRes({ workspaces: [{ id: "alpha", label: "Alpha", sync_policy: "synced", shared_externally: true, shared_member_count: 3, sync_state: "syncing" }] });
    }
    return jsonRes({}, 404);
  });
  try {
    const fleet = await api.listOwnerDeviceFleet(inst);
    assert.equal(fleet.uid, "u_owner");
    assert.equal(fleet.workspaces?.[0]?.id, "alpha");
    assert.equal(fleet.devices[0].host_id, "host-mac");

    await api.patchOwnerDevice(inst, "host-mac", { sync_mode: "metadata-only", excluded_workspaces: ["alpha"] });
    await api.renameOwnerDevice(inst, "host-mac", "Fleet Mac");
    const patches = calls.filter((c) => c.url === "http://r/v1/devices/host-mac" && c.init?.method === "PATCH");
    assert.equal(patches.length, 2, "canonical owner-machine PATCHes missing");
    assert.deepEqual(JSON.parse(String(patches[0].init?.body)), { sync_mode: "metadata-only", excluded_workspaces: ["alpha"] });
    assert.deepEqual(JSON.parse(String(patches[1].init?.body)), { label: "Fleet Mac", display_name: "Fleet Mac" });

    const status = await api.fetchSyncStatus(inst);
    assert.equal(status.phase, "syncing");
    assert.equal(status.workspaces?.alpha?.state, "bootstrapping");

    const rows = await api.listWorkspaces(inst);
    assert.equal(rows[0].shared_externally, true);
    assert.equal(rows[0].shared_member_count, 3);
    assert.equal(rows[0].sync_state, "syncing");
  } finally {
    restore();
  }
});

test("model pick API carries user/options and preserves resolution provenance", async () => {
  reset();
  const inst = remoteInst("http://r");
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "http://r/v1/model?workspace=w1&session=s1&user=u_1" && !init?.method) {
      return jsonRes({
        ok: true,
        provider: "acp.devin",
        model: "swe-2-1-high",
        scope: "session_user",
        user: "u_1",
        ts: 12,
        options: { acp_mode: "smart", thought_level: "deep", speed: "fast" },
      });
    }
    if (url === "http://r/v1/model" && init?.method === "POST") {
      assert.deepEqual(JSON.parse(String(init.body)), {
        workspace: "w1",
        provider: "acp.devin",
        model: "swe-2-1-high",
        session: "s1",
        user: "u_1",
        options: { acp_mode: "smart", thought_level: "deep", speed: "fast" },
      });
      return jsonRes({
        ok: true,
        provider: "acp.devin",
        model: "swe-2-1-high",
        scope: "session_user",
        user: "u_1",
        options: { acp_mode: "smart", thought_level: "deep", speed: "fast" },
      });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const got = await api.getModelPick(inst, "w1", "s1", { user: "u_1" });
    assert.equal(got.scope, "session_user");
    assert.equal(got.user, "u_1");
    assert.deepEqual(got.options, { acp_mode: "smart", thought_level: "deep", speed: "fast" });
    const put = await api.setModelPick(inst, "w1", "acp.devin", "swe-2-1-high", "s1", {
      user: "u_1",
      options: { acp_mode: "smart", thought_level: "deep", speed: "fast" },
    });
    assert.equal(put.scope, "session_user");
    assert.deepEqual(put.options, { acp_mode: "smart", thought_level: "deep", speed: "fast" });
    assert.equal(calls.length, 2);
  } finally {
    restore();
  }
});

test("model pick remoteDeviceId uses the local execution-host remote mount", async () => {
  reset();
  const inst = remoteInst("http://r");
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "/v1/remote/dev-device123/v1/model?workspace=w1&session=s1&user=u_1" && (init?.method || "GET") === "GET") {
      return jsonRes({ ok: true, provider: "echo", model: "m", scope: "user", user: "u_1", options: {} });
    }
    if (url === "/v1/remote/dev-device123/v1/model" && init?.method === "POST") {
      assert.deepEqual(JSON.parse(String(init.body)), {
        workspace: "w1",
        provider: "echo",
        model: "m",
        session: "s1",
        user: "u_1",
        options: { reasoning: "high" },
      });
      return jsonRes({ ok: true, provider: "echo", model: "m", scope: "session_user", user: "u_1", options: { reasoning: "high" } });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const got = await api.getModelPick(inst, "w1", "s1", { user: "u_1", remoteDeviceId: "device123" });
    assert.equal(got.provider, "echo");
    assert.deepEqual(got.options, {});
    const put = await api.setModelPick(inst, "w1", "echo", "m", "s1", {
      user: "u_1",
      remoteDeviceId: "device123",
      options: { reasoning: "high" },
    });
    assert.equal(put.scope, "session_user");
    assert.deepEqual(calls.map((c) => `${c.init?.method || "GET"} ${c.url}`), [
      "GET /v1/remote/dev-device123/v1/model?workspace=w1&session=s1&user=u_1",
      "POST /v1/remote/dev-device123/v1/model",
    ]);
  } finally {
    restore();
  }
});

test("model pick API preserves a missing user echo as missing", async () => {
  reset();
  const inst = remoteInst("http://r");
  const { restore } = stubFetch(async (url, init) => {
    if (url === "http://r/v1/model" && init?.method === "POST") {
      return jsonRes({ ok: true, provider: "echo", model: "m" });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const put = await api.setModelPick(inst, "w1", "echo", "m", "s1", { user: "u_1" });
    assert.equal(put.user, undefined, "older relay responses must not be dressed up as user-scoped state");
  } finally {
    restore();
  }
});

test("pendingApproval matches the open chat's session/device, never a foreign ask", async () => {
  const inst = remoteInst("http://r");
  const { restore } = stubFetch(async (url) => {
    if (url === "http://r/v1/approvals?workspace=w1") {
      return jsonRes({
        ok: true,
        approvals: [
          { id: "a-foreign", tool: "run", summary: "other session's ask", session: "ses_other", device: "dev-b" },
          { id: "a-mine", tool: "run", summary: "mine", session: "ses_1", device: "dev-b" },
        ],
      });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    // Session+device filter picks the matching row, not the first.
    const mine = await api.pendingApproval(inst, "w1", { session: "ses_1", device: "dev-b" });
    assert.equal(mine?.id, "a-mine");
    // A different session on a different device → null (never decide it here).
    assert.equal(await api.pendingApproval(inst, "w1", { session: "ses_9", device: "dev-c" }), null);
    // Session-only filter still matches.
    assert.equal((await api.pendingApproval(inst, "w1", { session: "ses_1" }))?.id, "a-mine");
    // No filters → first row (unfiltered legacy behavior).
    assert.equal((await api.pendingApproval(inst, "w1"))?.id, "a-foreign");
  } finally {
    restore();
  }
});

test("listSessions parses last_message/last_role and listPersonas normalizes allow_peers wire shapes", async () => {
  const inst = remoteInst("http://r");
  const { restore } = stubFetch(async (url) => {
    if (url === "http://r/v1/workspaces/w1/personas/nova/sessions") {
      return jsonRes({
        ok: true,
        sessions: [
          { id: "ses_1", title: "one", last_active: "2026-02-20T10:00:00Z", last_message: "ship it", last_role: "user" },
          { id: "ses_2", title: "two", last_message: "bad role", last_role: "system" },
        ],
      });
    }
    if (url === "http://r/v1/personas?workspace=w1") {
      return jsonRes({
        ok: true,
        personas: [
          { id: "nova", allow_peers: [" scout ", "ops", " "] },
          { id: "rex", allow_peers: false },
          { id: "ivy", allow_peers: true },
        ],
      });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const sessions = await api.listSessions(inst, "w1", "nova");
    assert.equal(sessions[0].last_message, "ship it");
    assert.equal(sessions[0].last_role, "user");
    assert.equal(sessions[1].last_role, undefined);
    const personas = await api.listPersonas(inst, "w1");
    assert.deepEqual(personas[0].allow_peers, ["scout", "ops"]);
    assert.deepEqual(personas[1].allow_peers, []);
    assert.equal(personas[2].allow_peers, null);
  } finally {
    restore();
  }
});

test("user-plane memory and member profile APIs use the canonical routes", async () => {
  reset();
  const inst = remoteInst("http://r");
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "http://r/v1/klanker/user" && !init?.method) {
      return jsonRes({ ok: true, user: { id: "u_1", did: "did:key:zabc", sync_policy: "synced", sync_hosts: ["dev-a"] } });
    }
    if (url === "http://r/v1/klanker/user?user=u_1" && init?.method === "PUT") {
      assert.deepEqual(JSON.parse(String(init.body)), { sync_policy: "synced", sync_hosts: ["dev-host"] });
      return jsonRes({ ok: true, user: { id: "u_1", sync_policy: "synced", sync_hosts: ["dev-host"] } });
    }
    if (url === "http://r/v1/klanker/user/memory?user=u_1&q=md") {
      return jsonRes({ ok: true, files: [{ path: "USER.md", bytes: 12 }] });
    }
    if (url === "http://r/v1/klanker/user/memory/file?path=USER.md&user=u_1" && !init?.method) {
      return jsonRes({ ok: true, content: "# private\n" });
    }
    if (url === "http://r/v1/klanker/user/memory/file?user=u_1" && init?.method === "PUT") {
      assert.deepEqual(JSON.parse(String(init.body)), { path: "USER.md", content: "# private\n" });
      return jsonRes({ ok: true });
    }
    if (url === "http://r/v1/workspaces/w1/members/self/profile" && !init?.method) {
      return jsonRes({ ok: true, member: { id: "dev-a", role: "member" }, profile: { display_name: "Ada", tone: "concise" } });
    }
    if (url === "http://r/v1/workspaces/w1/members/dev-a/profile" && init?.method === "PUT") {
      assert.deepEqual(JSON.parse(String(init.body)), { profile: { display_name: "Ada", tone: "concise" } });
      return jsonRes({ ok: true, profile: { display_name: "Ada", tone: "concise" } });
    }
    return jsonRes({ error: `unexpected ${url}` }, 404);
  });
  try {
    const user = await api.fetchUserProfile(inst);
    assert.equal(user.id, "u_1");
    assert.deepEqual(user.sync_hosts, ["dev-a"]);
    const savedUser = await api.updateUserProfile(inst, "u_1", { sync_policy: "synced", sync_hosts: ["dev-host"] });
    assert.deepEqual(savedUser.sync_hosts, ["dev-host"]);
    assert.deepEqual(await api.listUserMemory(inst, "u_1", "md"), [{ path: "USER.md", bytes: 12 }]);
    assert.equal(await api.readUserMemory(inst, "USER.md", "u_1"), "# private\n");
    await api.writeUserMemory(inst, "USER.md", "# private\n", "u_1");
    const card = await api.fetchMemberProfile(inst, "w1", "self");
    assert.equal(card.member.id, "dev-a");
    assert.equal(card.profile.tone, "concise");
    assert.equal((await api.saveMemberProfile(inst, "w1", "dev-a", { display_name: "Ada", tone: "concise" })).display_name, "Ada");
    assert.equal(calls.some((c) => String(c.url).includes("/workspaces/w1/members/self/profile")), true);
  } finally {
    restore();
  }
});

test("workspace home mapping and setWorkspaceHome use the klanker home endpoint", async () => {
  const inst = remoteInst("http://r");
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "http://r/v1/klanker/workspaces/w1/home") {
      assert.equal(init?.method, "POST");
      return jsonRes({ ok: true, workspace: { id: "w1", label: "Home", is_home: true }, home_workspace: "w1" });
    }
    if (url === "http://r/v1/workspaces") {
      return jsonRes({ workspaces: [{ id: "w1", label: "Home", is_home: true }] });
    }
    return jsonRes({}, 404);
  });
  try {
    const rows = await api.listWorkspaces(inst);
    assert.equal(rows[0].is_home, true);
    const row = await api.setWorkspaceHome(inst, "w1");
    assert.equal(row?.is_home, true);
    assert.ok(calls.some((c) => c.url === "http://r/v1/klanker/workspaces/w1/home"));
  } finally {
    restore();
  }
});

test("listRoutines hydrates scope, last_run, and recent run history", async () => {
  const inst = remoteInst("http://r");
  const { restore } = stubFetch(async (url) => {
    assert.equal(url, "http://r/v1/klanker/routines?scope=all");
    return jsonRes({
      routines: [{
        name: "morning",
        scope: "user",
        prompt: "brief me",
        cron: "0 8 * * *",
        last_run: { status: "delivered", fired_at: "2026-01-01T08:00:00Z", fired_by: "host-a", reply_summary: "done" },
        recent_runs: [
          { status: "delivered", fired_at: "2026-01-01T08:00:00Z", fired_by: "host-a", reply_summary: "done" },
          { status: "failed", fired_at: "2025-12-31T08:00:00Z", fired_by: "host-b", reply_summary: "boom" },
        ],
      }],
    });
  });
  try {
    const rows = await api.listRoutines(inst);
    assert.equal(rows[0].scope, "user");
    assert.equal(rows[0].last_run?.status, "delivered");
    assert.equal(rows[0].recent_runs?.length, 2);
    assert.equal(rows[0].recent_runs?.[1].reply_summary, "boom");
  } finally {
    restore();
  }
});
