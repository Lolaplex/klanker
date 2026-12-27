import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyPresence,
  bindingText,
  checkpointBranch,
  classifySwitch,
  confirmMessage,
  hostBinding,
  hostEventEffect,
  hostLabelFor,
  hostPickerRows,
  hostPickerVisible,
  hostReplicaGroups,
  friendlyHostName,
  originHostLabel,
  ownerOfflineOf,
  ownerOfflineText,
  takeBackRefused,
  leaseHolderFor,
  presenceDelta,
  providerScope,
  remoteMountId,
  runHostSwitch,
} from "./hostPicker.ts";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { HostPicker } from "./components/HostPicker.tsx";
import { api } from "./services/api.ts";
import type { RelayEvent, SessionHostSwitch, WorkspaceHosts } from "./types/klanker.ts";

// Node host: no __TAURI__ → caps.keyring=false → hub/remote calls take the
// same-origin fetch path, so a fetch stub covers listRemoteProviders.
const lsStore = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
    removeItem: (k: string) => void lsStore.delete(k),
    clear: () => lsStore.clear(),
  },
  configurable: true,
});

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

const wsHosts = (over: Partial<WorkspaceHosts> = {}): WorkspaceHosts => ({
  workspace: "w1",
  sync_policy: "synced",
  owner: "dev-a",
  default_host: "dev-a",
  hub_offline: false,
  hosts: [
    { device_id: "dev-a", label: "laptop", role: "owner", self: true, online: true, via: "channel", last_seen: 1, status: "online", leases: [] },
    { device_id: "dev-b", label: "vps", role: "member", self: false, online: true, via: "channel", last_seen: 2, status: "online", leases: [] },
    { device_id: "dev-c", label: "phone", role: "member", self: false, online: false, via: "channel", last_seen: 0, status: "offline", leases: [] },
  ],
  ...over,
});

// --- picker rows: strictly the ws members the relay returned -------------

test("hostPickerRows lists only members+self from the hosts payload", () => {
  const rows = hostPickerRows(wsHosts());
  assert.deepEqual(
    rows.map((r) => r.deviceId).sort(),
    ["dev-a", "dev-b", "dev-c"]
  );
  // Self floats first, offline members last.
  assert.equal(rows[0].deviceId, "dev-a");
  assert.equal(rows[0].self, true);
  assert.equal(rows[rows.length - 1].online, false);
  // No payload => no rows (old relay hides the chip).
  assert.deepEqual(hostPickerRows(undefined), []);
  // A device that is NOT in sync_hosts never appears.
  const extra = wsHosts();
  const rows2 = hostPickerRows(extra);
  assert.equal(rows2.some((r) => r.deviceId === "dev-stranger"), false);
});

// --- binding states + lock ------------------------------------------------

test("hostBinding: unbound shows the ws default, bound shows host+online, locked wins", () => {
  const h = wsHosts();
  const unbound = hostBinding({ sessionHost: "", session: "s1", hosts: h });
  assert.equal(unbound.kind, "unbound");
  assert.equal(unbound.host, "dev-a");
  assert.equal(bindingText(unbound), "unbound (default: laptop)");

  const bound = hostBinding({ sessionHost: "dev-b", session: "s1", hosts: h });
  assert.equal(bound.kind, "bound");
  assert.equal(bound.label, "vps");
  assert.equal(bound.online, true);
  assert.equal(bindingText(bound), "bound: vps");

  const boundOffline = hostBinding({ sessionHost: "dev-c", session: "s1", hosts: h });
  assert.equal(boundOffline.kind, "bound");
  assert.equal(boundOffline.online, false);

  // A live turn locks the picker (Running).
  const running = hostBinding({ sessionHost: "dev-b", session: "s1", hosts: h, running: true });
  assert.equal(running.kind, "locked");
  assert.equal(bindingText(running), "running (locked): vps");

  // A server-side lease on the session locks it even without a local run.
  const withLease = wsHosts();
  withLease.hosts[1].leases = [{ session: "s9", run_id: "r1", fence: 1, expires_in: 30 }];
  const leased = hostBinding({ sessionHost: "", session: "s9", hosts: withLease });
  assert.equal(leased.kind, "locked");
  assert.equal(leaseHolderFor("s9", withLease), "dev-b");
  // Other sessions are unaffected by that lease.
  const free = hostBinding({ sessionHost: "", session: "s1", hosts: withLease });
  assert.equal(free.kind, "unbound");
});

// --- switch: POST once, confirm only on confirmable conflicts -------------

const okRes = (over: Partial<SessionHostSwitch> = {}): SessionHostSwitch => ({
  ok: true,
  session: "s1",
  host: "dev-b",
  ...over,
});

test("runHostSwitch POSTs sessions/<sid>/host once and binds without force", async () => {
  const calls: { ws: string; session: string; host: string; force: boolean }[] = [];
  const out = await runHostSwitch({
    ws: "w1",
    session: "ses_abc123",
    host: "dev-b",
    post: async (ws, session, host, force) => {
      calls.push({ ws, session, host, force });
      return okRes();
    },
    confirm: () => { throw new Error("confirm must not fire on a clean switch"); },
  });
  assert.deepEqual(calls, [{ ws: "w1", session: "ses_abc123", host: "dev-b", force: false }]);
  assert.equal(out.switched, true);
  assert.equal(out.forced, false);
  assert.equal(out.note, "bound: dev-b · klanker/s-ses_abc123");
});

test("runHostSwitch: 409 wip_unpushed prompts confirm, retries with force:true", async () => {
  const calls: { host: string; force: boolean }[] = [];
  const confirmed: string[] = [];
  const out = await runHostSwitch({
    ws: "w1",
    session: "s1",
    host: "dev-b",
    hostLabel: "vps",
    post: async (_ws, _s, host, force) => {
      calls.push({ host, force });
      if (!force) return { ok: false, error: "wip_unpushed", status: 409 };
      return okRes({ host });
    },
    confirm: async (msg) => { confirmed.push(msg); return true; },
  });
  assert.deepEqual(calls, [
    { host: "dev-b", force: false },
    { host: "dev-b", force: true },
  ]);
  assert.equal(confirmed.length, 1);
  assert.match(confirmed[0], /unpushed wip/i);
  assert.match(confirmed[0], /switch/i);
  assert.match(confirmed[0], /anyway/i);
  assert.equal(out.switched, true);
  assert.equal(out.forced, true);
  assert.equal(out.note, "bound: vps · klanker/s-s1");
});

test("runHostSwitch: declined confirm never retries with force", async () => {
  const calls: { force: boolean }[] = [];
  const out = await runHostSwitch({
    ws: "w1",
    session: "s1",
    host: "dev-b",
    post: async (_w, _s, _h, force) => {
      calls.push({ force });
      return { ok: false, error: "wip_unpushed", status: 409 };
    },
    confirm: async () => false,
  });
  assert.deepEqual(calls, [{ force: false }]);
  assert.equal(out.switched, false);
  assert.equal(out.cancelled, true);
});

test("runHostSwitch: lease_held refuses without a confirm", async () => {
  let confirmFired = false;
  const out = await runHostSwitch({
    ws: "w1",
    session: "s1",
    host: "dev-b",
    post: async () => ({ ok: false, error: "lease_held", holder: "dev-a", status: 409 }),
    confirm: () => { confirmFired = true; return true; },
  });
  assert.equal(confirmFired, false);
  assert.equal(out.switched, false);
  assert.equal(out.refused?.reason, "lease_held");
  assert.match(out.note, /lease held by dev-a/);
});

test("classifySwitch: host_offline under failover none is confirmable, standby refuses", () => {
  assert.deepEqual(
    classifySwitch({ ok: false, error: "host_offline", status: 503, failover: "none" } as SessionHostSwitch),
    { kind: "confirm", reason: "host_offline", holder: undefined }
  );
  assert.equal(
    classifySwitch({ ok: false, error: "host_offline", status: 503, failover: "standby" } as SessionHostSwitch).kind,
    "refused"
  );
  assert.equal(classifySwitch(okRes()).kind, "switched");
  assert.equal(classifySwitch(okRes({ unchanged: true })).unchanged, true);
  assert.equal(classifySwitch(null).kind, "refused");
});

test("confirmMessage + checkpointBranch carry the contract phrases", () => {
  assert.equal(checkpointBranch("ses_abc123"), "klanker/s-ses_abc123");
  const wip = confirmMessage("wip_unpushed", "s1", "vps");
  assert.match(wip, /unpushed wip/i);
  assert.match(wip, /switch.*anyway/i);
  assert.match(wip, /klanker\/s-s1/);
  const off = confirmMessage("host_offline", "s1", "vps");
  assert.match(off, /host offline/i);
  assert.match(off, /switch.*anyway/i);
});

// --- provider scope: never mix host A's providers into host B's chat ------

test("providerScope: self/unbound reads local, remote member reads its mount", () => {
  const h = wsHosts();
  assert.deepEqual(providerScope("", h), { kind: "local" });
  assert.deepEqual(providerScope("dev-a", h), { kind: "local" }); // self
  const remote = providerScope("dev-b", h);
  assert.equal(remote.kind, "remote");
  if (remote.kind === "remote") {
    assert.equal(remote.mountId, "dev-b");
    assert.equal(remote.online, true);
  }
  const offline = providerScope("dev-c", h);
  assert.equal(offline.kind, "remote");
  if (offline.kind === "remote") assert.equal(offline.online, false);
  // A bound host unknown to the payload still scopes remote (fail-closed).
  assert.equal(providerScope("dev-x", h).kind, "remote");
});

test("remoteMountId normalizes bare device ids and keeps dev- ids", () => {
  assert.equal(remoteMountId("abc123"), "dev-abc123");
  assert.equal(remoteMountId("dev-abc"), "dev-abc");
  assert.equal(remoteMountId("  x "), "dev-x");
});

test("listRemoteProviders GETs /v1/remote/dev-<id>/v1/providers and caches stale", async () => {
  const { calls, restore } = stubFetch(async (url) => {
    if (url === "/v1/remote/dev-b/v1/providers") {
      return jsonRes({ providers: [{ name: "acp.devin", kind: "acp-agent" }, { name: "lmstudio.local", models: ["qwen3"] }] });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const r = await api.listRemoteProviders("b");
    assert.deepEqual(calls.map((c) => `${c.init?.method || "GET"} ${c.url}`), ["GET /v1/remote/dev-b/v1/providers"]);
    assert.equal(r.stale, false);
    assert.equal(r.rows.length, 2);
    assert.equal(r.rows[0].name, "acp.devin");
  } finally {
    restore();
  }
  // Offline: the cached manifest comes back marked stale.
  const { restore: restore2 } = stubFetch(async () => { throw new Error("offline"); });
  try {
    const r2 = await api.listRemoteProviders("b");
    assert.equal(r2.stale, true);
    assert.equal(r2.rows.length, 2);
    const never = await api.listRemoteProviders("never-seen");
    assert.deepEqual(never, { rows: [], stale: false });
  } finally {
    restore2();
  }
});

test("listRemoteProviders with refresh appends ?refresh=1 to force rediscovery", async () => {
  lsStore.delete("klanker.providers.dev-b");
  const { calls, restore } = stubFetch(async (url) => {
    if (url === "/v1/remote/dev-b/v1/providers?refresh=1") {
      return jsonRes({ providers: [{ name: "acp.devin", kind: "acp-agent" }] });
    }
    return jsonRes({ error: "not found" }, 404);
  });
  try {
    const r = await api.listRemoteProviders("b", { refresh: true });
    assert.deepEqual(calls.map((c) => `${c.init?.method || "GET"} ${c.url}`), ["GET /v1/remote/dev-b/v1/providers?refresh=1"]);
    assert.equal(r.stale, false);
    assert.equal(r.rows.length, 1);
  } finally {
    restore();
  }
});

// --- SSE: presence badges + scoped refreshes ------------------------------

const ev = (kind: string, payload: Record<string, unknown>, workspace = ""): RelayEvent => ({
  id: 1,
  kind,
  workspace,
  ts: 1,
  payload,
});

test("device.connected/disconnected flips the member's online badge", () => {
  const on = presenceDelta(ev("device.connected", { device_id: "dev-c" }));
  assert.deepEqual(on, { deviceId: "dev-c", online: true });
  const off = presenceDelta(ev("device.disconnected", { device_id: "dev-c" }));
  assert.deepEqual(off, { deviceId: "dev-c", online: false });

  const h = wsHosts();
  assert.equal(h.hosts[2].online, false);
  const updated = applyPresence(h, "dev-c", true);
  assert.equal(updated.hosts[2].online, true);
  assert.equal(updated.hub_offline, false);
  // Last device dropping marks the hub offline.
  const downed = applyPresence(
    applyPresence(h, "dev-a", false),
    "dev-b", false
  );
  assert.equal(downed.hub_offline, true);
  // Untouched rows keep their identity (memo-friendly state update).
  const flipped = applyPresence(updated, "dev-a", false);
  assert.equal(flipped.hosts[2], updated.hosts[2]);
});

test("hostEventEffect scopes refresh to the event's workspace", () => {
  const conn = hostEventEffect(ev("device.connected", { device_id: "dev-b" }));
  assert.deepEqual(conn?.presence, { deviceId: "dev-b", online: true });
  assert.deepEqual(conn?.refreshHosts, []);

  const lease = hostEventEffect(ev("lease.changed", { action: "acquire", ws: "w1", session: "s1", holder: "dev-b" }, "w1"));
  assert.deepEqual(lease?.refreshHosts, ["w1"]);

  const ann = hostEventEffect(ev("ws.announced", { device_id: "dev-b", ws: "shared" }, "shared"));
  assert.deepEqual(ann?.refreshHosts, ["shared"]);
  const rev = hostEventEffect(ev("ws.revoked", { device_id: "dev-b", ws: "shared" }, "shared"));
  assert.deepEqual(rev?.refreshHosts, ["shared"]);

  const bound = hostEventEffect(ev("session.bound", { session: "s1", host: "dev-b" }, "w1"));
  assert.deepEqual(bound?.sessionBound, { ws: "w1", session: "s1", host: "dev-b" });
  assert.deepEqual(bound?.refreshHosts, ["w1"]);

  const devChange = hostEventEffect(ev("device.changed", { action: "revoke", id: "dev-c" }));
  assert.equal(devChange?.refreshAll, true);

  // workspace.changed (policy/default_host writes) must refresh hosts.
  const wc = hostEventEffect(ev("workspace.changed", { ws: "w1" }, "w1"));
  assert.deepEqual(wc?.refreshHosts, ["w1"]);

  // Kinds this surface ignores return null.
  assert.equal(hostEventEffect(ev("approval.changed", { action: "pending", id: "a1" }, "w1")), null);
  assert.equal(hostEventEffect(ev("store.changed", {})), null);
});

test("classifySwitch surfaces checkpoint.unpushed on a successful switch", () => {
  const ok = classifySwitch({ ok: true, session: "s1", host: "dev-b", checkpoint: { unpushed: true } });
  assert.equal(ok.kind, "switched");
  if (ok.kind === "switched") assert.equal(ok.unpushed, true);
  const clean = classifySwitch({ ok: true, session: "s1", host: "dev-b" });
  assert.equal(clean.kind, "switched");
  if (clean.kind === "switched") assert.equal(clean.unpushed, false);
});

test("hostLabelFor resolves member labels and falls back to the id", () => {
  const h = wsHosts();
  assert.equal(hostLabelFor(h, "dev-b"), "vps");
  assert.equal(hostLabelFor(h, "dev-x"), "dev-x");
});

test("hostPickerVisible hides the chip for a local single-host ws (klanker#158)", () => {
  const local1 = wsHosts({
    sync_policy: "local",
    hosts: [
      { device_id: "dev-a", label: "laptop", role: "owner", self: true, online: true, via: "", last_seen: 1, status: "", leases: [] },
    ],
  });
  assert.equal(hostPickerVisible(local1), false);
  // No payload at all: nothing to pick from — hidden.
  assert.equal(hostPickerVisible(null), false);
  assert.equal(hostPickerVisible(undefined), false);
  // Local multi-host: a choice exists — visible.
  const local2 = wsHosts({ sync_policy: "local" });
  assert.equal(hostPickerVisible(local2), true);
  // A single online compute host is not a choice even in a synced workspace.
  // A solo-device user NEVER sees the host picker, even when a local
  // repo/workdir pin is attached — there is no other device to switch to.
  const synced1 = wsHosts({
    sync_policy: "synced",
    hosts: [
      { device_id: "dev-a", label: "laptop", role: "owner", self: true, online: true, via: "", last_seen: 1, status: "", leases: [] },
    ],
  });
  assert.equal(hostPickerVisible(synced1), false);
  assert.equal(hostPickerVisible(synced1, { repoPinned: true }), false, "single configured device must never show the host picker, even when repoPinned");
});


test("host_id aliases resolve labels, presence and self provider scope on spokes", () => {
  const hostId = "host_11223344556677889900aabbccddeeff";
  const spoke = wsHosts({
    sync_policy: "local",
    self_device_id: "dev-spoke-1",
    hosts: [
      { device_id: "dev-spoke-1", host_id: hostId, label: "Workstation", role: "owner", self: true, online: true, via: "channel", last_seen: 1, status: "online", leases: [] },
    ],
  });
  assert.equal(hostLabelFor(spoke, hostId), "Workstation");
  const bound = hostBinding({ sessionHost: hostId, session: "s1", hosts: spoke });
  assert.equal(bound.label, "Workstation");
  assert.equal(bound.online, true);
  assert.deepEqual(providerScope(hostId, spoke), { kind: "local" });
});

test("hostPickerVisible includes hub (VPS) as selectable compute and stays visible with offline peers", () => {
  const selfOnly = wsHosts({
    sync_policy: "local",
    hosts: [
      { device_id: "dev-a", label: "laptop", role: "owner", self: true, online: true, via: "local", last_seen: 1, status: "online", leases: [] },
    ],
  });
  assert.equal(hostPickerVisible(selfOnly), false);
  const withHub = wsHosts({
    sync_policy: "synced",
    hosts: [
      ...selfOnly.hosts,
      { device_id: "hub-device", label: "VPS", role: "hub", self: false, online: true, via: "hub", last_seen: 1, status: "online", leases: [] },
    ],
  });
  assert.equal(hostPickerVisible(withHub), true);
  const withOfflinePeer = wsHosts({
    sync_policy: "synced",
    hosts: [
      ...selfOnly.hosts,
      { device_id: "dev-pc", label: "WorkPC", role: "member", self: false, online: false, via: "channel", last_seen: 1, status: "offline", leases: [] },
    ],
  });
  assert.equal(hostPickerVisible(withOfflinePeer), true);
});

test("online member hosts and hub (VPS) rows count as selectable compute", () => {
  const hubTransported = wsHosts({
    sync_policy: "synced",
    hosts: [
      { device_id: "dev-a", label: "laptop", role: "owner", self: true, online: true, via: "local", last_seen: 1, status: "online", leases: [] },
      { device_id: "dev-member", label: "member box", role: "member", self: false, online: true, via: "hub", last_seen: 1, status: "online", leases: [] },
      { device_id: "hub-device", label: "VPS", role: "hub", self: false, online: true, via: "hub", last_seen: 1, status: "online", leases: [] },
    ],
  });
  assert.equal(hostPickerVisible(hubTransported), true, "via=hub member transport must count as compute host");
  const rows = hostPickerRows(hubTransported);
  assert.ok(rows.some((row) => row.deviceId === "dev-member"), "via=hub member missing from picker rows");
  assert.ok(rows.some((row) => row.deviceId === "hub-device"), "hub (VPS) must be selectable as compute host");
});


test("hostReplicaGroups folds rows with the same authenticated uid into one replica group", () => {
  const rows = [
    { deviceId: "dev-a", label: "laptop", online: true, self: true, role: "owner", uid: "u_owner", leased: false },
    { deviceId: "dev-b", label: "phone", online: true, self: false, role: "member", uid: "u_owner", leased: false },
    { deviceId: "dev-c", label: "guest", online: true, self: false, role: "member", uid: "u_guest", leased: false },
    { deviceId: "dev-d", label: "legacy", online: true, self: false, role: "member", leased: false },
  ];
  const groups = hostReplicaGroups(rows);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.find((g) => g.uid === "u_owner")?.rows.map((r) => r.deviceId), ["dev-a", "dev-b"]);
  assert.equal(groups.find((g) => g.key === "device:dev-d")?.rows.length, 1);
});

test("friendlyHostName never leaks raw 37-char hex ids", () => {
  const raw = "host_f3a9c1e7b2d40596813ef7a2c4b6d8e0";
  assert.equal(raw.length, 37);
  const friendly = friendlyHostName(raw);
  assert.ok(!friendly.includes("f3a9c1e7b2d40596813ef7a2c4b6d8e0"));
  assert.equal(friendly, "host·f3a9c1");
  // A real label always wins.
  assert.equal(friendlyHostName(raw, "GPU box"), "GPU box");
  assert.equal(friendlyHostName(raw, "  "), "host·f3a9c1");
  // Short non-hex ids pass through unchanged.
  assert.equal(friendlyHostName("dev-a"), "dev-a");
  // Bare did:key channel ids shorten to a legible stub, never the full key.
  const did = "did:key:z6Mkj2oSVoCnBKYk2hbB2HC5WxGxANjx7cSCbeqeYFspo9tv";
  assert.equal(friendlyHostName(did), "did·z6Mkj2");
  assert.ok(!friendlyHostName(did).includes("z6Mkj2oSVoCnBKYk2hbB2HC5WxGxANjx7cSCbeqeYFspo9tv"));
});

test("originHostLabel resolves machine labels across id schemes", () => {
  const did = "did:key:z6Mkj2oSVoCnBKYk2hbB2HC5WxGxANjx7cSCbeqeYFspo9tv";
  const legacy = "host_556645127322476280cc32349af1cf5a";
  const hosts = wsHosts({
    hosts: [
      { device_id: did, host_id: legacy, label: "sigmanas", role: "hub", self: false, online: true, via: "hub", last_seen: 0, status: "online", leases: [] },
    ],
  });
  // member rows resolve by device_id AND by their legacy host_id
  assert.equal(originHostLabel(did, { hosts }), "sigmanas");
  assert.equal(originHostLabel(legacy, { hosts }), "sigmanas");
  // self resolves by the caller's own host id before the member map
  assert.equal(
    originHostLabel("host_1b5084bbcab14f969fde34c0ea0883d3",
      { selfHostId: "host_1b5084bbcab14f969fde34c0ea0883d3", selfLabel: "SCHINDI-GAMING", hosts }),
    "SCHINDI-GAMING");
  // unknown id: friendly stub, never the raw id
  const stub = originHostLabel(legacy, { hosts: null });
  assert.ok(!stub.includes("556645127322476280cc32349af1cf5a"));
  assert.equal(originHostLabel("", { hosts }), "");
});

test("hostPickerRows renders friendly labels, never raw hex (klanker#158)", () => {
  const raw = "host_f3a9c1e7b2d40596813ef7a2c4b6d8e0";
  const h = wsHosts({
    hosts: [
      { device_id: raw, label: "", role: "member", self: false, online: true, via: "", last_seen: 1, status: "", leases: [] },
    ],
  });
  const rows = hostPickerRows(h);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "host·f3a9c1");
  assert.ok(!rows[0].label.includes("f3a9c1e7b2d40596813ef7a2c4b6d8e0"));
});


async function renderHostPicker(props: Parameters<typeof HostPicker>[0]) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(HostPicker, props)));
  return {
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function clickDom(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

test("compact HostPicker reuses replica grouping, offline rows, selected disabling and the switch note", async () => {
  const rows = [
    { deviceId: "dev-a", label: "laptop", online: true, self: true, role: "owner", uid: "u-owner", leased: false },
    { deviceId: "dev-b", label: "phone", online: true, self: false, role: "member", uid: "u-owner", leased: false },
    { deviceId: "dev-c", label: "guest", online: false, self: false, role: "member", uid: "u-guest", leased: false },
  ];
  const r = await renderHostPicker({
    rows,
    binding: { kind: "bound", host: "dev-a", label: "laptop", online: true },
    switching: false,
    note: "bound: laptop · klanker/s-ses_1",
    onSwitch: () => {},
    compact: true,
  });
  try {
    const trigger = document.querySelector('button[aria-label="Switch host"]') as HTMLButtonElement;
    assert.ok(trigger, "compact host trigger missing");
    assert.ok(trigger.className.includes("min-h-[44px]"), "compact trigger is not a 44px mobile target");
    await clickDom(trigger);
    const menu = document.querySelector('[data-testid="mobile-host-menu"]');
    assert.ok(menu, "compact host menu missing");
    assert.ok(document.querySelector('[data-testid="host-replica-group-u-owner"]'), "replica group header missing");
    assert.ok(menu.textContent?.includes("offline"), "offline state missing");
    assert.ok(menu.textContent?.includes("bound: laptop · klanker/s-ses_1"), "switch note missing");
    assert.equal((document.querySelector('button[aria-label="Switch host to laptop"]') as HTMLButtonElement).disabled, true, "selected row is not disabled");
    assert.equal((document.querySelector('button[aria-label="Switch host to phone"]') as HTMLButtonElement).disabled, false, "switchable row is disabled");
  } finally {
    r.unmount();
  }
});

test("compact HostPicker stays inspectable while locked but disables every switch row", async () => {
  const rows = [
    { deviceId: "dev-a", label: "laptop", online: true, self: true, role: "owner", leased: false },
    { deviceId: "dev-b", label: "vps", online: true, self: false, role: "member", leased: false },
  ];
  const r = await renderHostPicker({
    rows,
    binding: { kind: "locked", host: "dev-a", label: "laptop", online: true },
    switching: false,
    note: "checkpoint → klanker/s-ses_1",
    onSwitch: () => {},
    compact: true,
  });
  try {
    const trigger = document.querySelector('button[aria-label="Switch host"]') as HTMLButtonElement;
    assert.ok(trigger, "locked compact trigger missing");
    await clickDom(trigger);
    const menu = document.querySelector('[data-testid="mobile-host-menu"]');
    assert.ok(menu, "locked compact menu did not open read-only");
    for (const row of [...menu.querySelectorAll('button[aria-label^="Switch host to"]')] as HTMLButtonElement[]) {
      assert.equal(row.disabled, true, `${row.getAttribute("aria-label")} must stay disabled while locked`);
    }
    assert.ok(menu.textContent?.includes("checkpoint → klanker/s-ses_1"), "locked progress note missing");
  } finally {
    r.unmount();
  }
});

// --- owner-offline failure detail (continue-here surface) ----------------

test("ownerOfflineOf reads 503 host_offline", () => {
  const err = { status: 503, payload: { error: "host_offline", bound_host: "dev-b" } };
  assert.deepEqual(ownerOfflineOf(err), { reason: "host_offline", host: "dev-b" });
});

test("ownerOfflineOf reads 409 wip_unpushed", () => {
  const err = { status: 409, payload: { error: "wip_unpushed", bound_host: "dev-c" } };
  assert.deepEqual(ownerOfflineOf(err), { reason: "wip_unpushed", host: "dev-c" });
});

test("ownerOfflineOf returns null for 409 lease_held", () => {
  const err = { status: 409, payload: { error: "lease_held", bound_host: "dev-b" } };
  assert.equal(ownerOfflineOf(err), null);
});

test("ownerOfflineOf returns null for a string error", () => {
  assert.equal(ownerOfflineOf("boom"), null);
});

test("ownerOfflineOf returns null for null", () => {
  assert.equal(ownerOfflineOf(null), null);
});

test("ownerOfflineText falls back through label chain", () => {
  assert.deepEqual(
    ownerOfflineText({ reason: "host_offline", host: "dev-b" }, "vps"),
    { key: "This chat lives on {label}, which is offline right now.", vars: { label: "vps" } }
  );
  assert.deepEqual(
    ownerOfflineText({ reason: "wip_unpushed", host: "dev-b" }, ""),
    { key: "This chat lives on {label}, which is offline and still has unsaved code changes.", vars: { label: "dev-b" } }
  );
  assert.deepEqual(
    ownerOfflineText({ reason: "host_offline", host: "" }, ""),
    { key: "This chat lives on {label}, which is offline right now.", vars: { label: "another device" } }
  );
});

test("a refused prompt is taken back with its failed bubble only", () => {
  const msg = (id: string, role: "user" | "klanker") => ({ id, role, content: id, timestamp: "" });
  const chat = [msg("u1", "user"), msg("a1", "klanker"), msg("u2", "user"), msg("a2", "klanker")];
  const out = takeBackRefused(chat, "a2");
  assert.deepEqual(out.messages.map((m) => m.id), ["u1", "a1"]);
  assert.equal(out.prompt?.id, "u2");
  assert.equal(takeBackRefused(chat, "gone").messages, chat);
});
