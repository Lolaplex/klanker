import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import {
  applyPresenceUpdate,
  canonicalWorkspaceHostRows,
  hostBinding,
  hostPickerRows,
  leaseHolderFor,
  providerScope,
} from "./hostPicker.ts";
import { HostPicker } from "./components/HostPicker.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { api } from "./services/api.ts";
import type { KlankerInstance, WorkspaceHost, WorkspaceHosts } from "./types/klanker.ts";

const hostRow = (over: Partial<WorkspaceHost>): WorkspaceHost => ({
  device_id: "dev-x",
  label: "device",
  role: "member",
  self: false,
  online: true,
  via: "channel",
  last_seen: 1,
  status: "online",
  leases: [],
  ...over,
});

const payload = (hosts: WorkspaceHost[], over: Partial<WorkspaceHosts> = {}): WorkspaceHosts => ({
  workspace: "w1",
  sync_policy: "synced",
  owner: "dev-mac-old",
  default_host: "dev-mac-old",
  hub_offline: false,
  self_device_id: "dev-self-current",
  hosts,
  ...over,
});

const fleetPayload = (): WorkspaceHosts => payload([
  hostRow({
    device_id: "dev-self-current",
    host_id: "host-self",
    aliases: ["host-self", "dev-self-current", "host-reset-alpha"],
    label: "Fleet Hub",
    role: "owner",
    self: true,
    online: true,
    via: "local",
  }),
  hostRow({
    device_id: "dev-mac-current",
    host_id: "host-mac",
    aliases: ["host-mac", "dev-mac-current", "dev-mac-old", "dev-mac-secondary"],
    label: "Fleet Mac",
    role: "default",
    online: true,
    leases: [{ session: "ses-mac", run_id: "run-1", fence: 7, expires_in: 30 }],
  }),
  hostRow({
    device_id: "dev-pc-current",
    host_id: "host-pc",
    aliases: ["host-pc", "dev-pc-current"],
    label: "Fleet PC",
    online: false,
    status: "offline",
    via: "none",
  }),
]);

test("new execution-target rows stay one per machine and are never grouped by uid, label or DID", () => {
  const rows = canonicalWorkspaceHostRows(fleetPayload());
  assert.deepEqual(rows.map((r) => r.device_id), ["dev-self-current", "dev-mac-current", "dev-pc-current"]);
  assert.equal(rows.filter((r) => r.self).length, 1);
  assert.equal(rows.find((r) => r.device_id === "dev-mac-current")?.leases.length, 1);
  assert.equal(rows.find((r) => r.device_id === "dev-pc-current")?.online, false);

  const lookalikes = payload([
    hostRow({ device_id: "dev-a", host_id: "host-a", label: "same", uid: "u1", online: false, status: "offline", ...({ pubkey: "did:key:zSame" } as object) }),
    hostRow({ device_id: "dev-b", host_id: "host-b", label: "same", uid: "u1", online: true, ...({ pubkey: "did:key:zSame" } as object) }),
  ]);
  const normalized = canonicalWorkspaceHostRows(lookalikes);
  assert.equal(normalized.length, 2, "same uid/label/DID evidence must not collapse distinct machines");
  assert.equal(normalized.some((r) => r.device_id === "dev-a" && !r.online), true, "legitimate offline row disappeared");
});

test("old structural duplicate rows fold onto canonical device ids without dropping offline machines", () => {
  const old = payload([
    hostRow({ device_id: "dev-self-current", host_id: "host-self", label: "Fleet Hub", self: false, online: true, via: "local" }),
    hostRow({ device_id: "host-self", label: "Fleet Hub", role: "host", self: true, online: true, via: "local" }),
    hostRow({ device_id: "dev-mac-old", host_id: "host-mac", label: "Fleet Mac", online: false, status: "offline", via: "none" }),
    hostRow({ device_id: "dev-mac-current", host_id: "host-mac", label: "Fleet Mac", online: true, leases: [{ session: "ses-mac", run_id: "run-1", fence: 7, expires_in: 30 }] }),
    hostRow({ device_id: "dev-pc-current", host_id: "host-pc", label: "Fleet PC", online: false, status: "offline", via: "none" }),
  ]);
  const rows = canonicalWorkspaceHostRows(old);
  assert.deepEqual(rows.map((r) => r.device_id), ["dev-self-current", "dev-mac-current", "dev-pc-current"]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].self, true);
  assert.equal(rows[0].host_id, "host-self");
  assert.equal(rows[1].leases.length, 1);
  assert.equal(rows[2].online, false, "offline machine must stay visible");
  assert.deepEqual(hostPickerRows(old).map((r) => r.deviceId), ["dev-self-current", "dev-mac-current", "dev-pc-current"]);
});

test("binding, default, lease and provider scope resolve aliases but expose canonical device ids", () => {
  const hosts = fleetPayload();
  const bound = hostBinding({ sessionHost: "dev-mac-secondary", session: "ses-free", hosts });
  assert.equal(bound.kind, "bound");
  assert.equal(bound.host, "dev-mac-current");
  assert.equal(bound.label, "Fleet Mac");
  assert.equal(bound.online, true);

  const unbound = hostBinding({ sessionHost: "", session: "ses-free", hosts });
  assert.equal(unbound.host, "dev-mac-current", "default_host alias did not normalize");
  assert.equal(leaseHolderFor("ses-mac", hosts), "dev-mac-current");
  assert.deepEqual(providerScope("dev-mac-old", hosts), {
    kind: "remote",
    deviceId: "dev-mac-current",
    mountId: "dev-mac-current",
    online: true,
  });
  assert.deepEqual(providerScope("host-reset-alpha", hosts), { kind: "local" });

  const runningDefault = hostBinding({ sessionHost: "", session: "ses-running", hosts, running: true });
  assert.equal(runningDefault.kind, "locked");
  assert.equal(runningDefault.host, "dev-mac-current", "a running unbound turn belongs to the workspace default host");

  const sidebarOnly = { ...hosts, default_host: "" };
  assert.equal(
    hostBinding({ sessionHost: "", session: "ses-sidebar", hosts: sidebarOnly }).host,
    "dev-mac-current",
    "sidebar rows without top-level metadata still expose the default machine role"
  );
});

test("unique alias disconnect refreshes instead of falsely offlining the machine; exact canonical disconnect applies", () => {
  const hosts = fleetPayload();
  const alias = applyPresenceUpdate(hosts, "dev-mac-old", false);
  assert.equal(alias.refresh, true);
  assert.equal(alias.applied, false);
  assert.equal(alias.payload.hosts.find((r) => r.device_id === "dev-mac-current")?.online, true);

  const exact = applyPresenceUpdate(hosts, "dev-mac-current", false);
  assert.equal(exact.refresh, false);
  assert.equal(exact.applied, true);
  assert.equal(exact.payload.hosts.find((r) => r.device_id === "dev-mac-current")?.online, false);

  const connect = applyPresenceUpdate({
    ...hosts,
    hosts: hosts.hosts.map((r) => r.device_id === "dev-pc-current" ? { ...r, online: false, status: "offline" } : r),
  }, "dev-pc-current", true);
  assert.equal(connect.applied, true);
  assert.equal(connect.payload.hosts.find((r) => r.device_id === "dev-pc-current")?.online, true);
});

test("ambiguous alias disconnect refreshes and leaves every candidate online", () => {
  const hosts = payload([
    hostRow({ device_id: "dev-a-current", host_id: "host-a", aliases: ["dev-a-current", "dev-shared"], label: "A" }),
    hostRow({ device_id: "dev-b-current", host_id: "host-b", aliases: ["dev-b-current", "dev-shared"], label: "B" }),
  ]);
  const res = applyPresenceUpdate(hosts, "dev-shared", false);
  assert.equal(res.refresh, true);
  assert.equal(res.applied, false);
  assert.deepEqual(res.payload.hosts.map((r) => r.online), [true, true]);
});

async function render(node: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return {
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

test("HostPicker is flat, marks alias-bound canonical row selected, disables offline rows and switches by canonical id", async () => {
  const rows = hostPickerRows(fleetPayload()).map((r) => ({ ...r, uid: "u-owner" }));
  const switches: string[] = [];
  const view = await render(
    <HostPicker
      rows={rows}
      binding={{ kind: "bound", host: "dev-mac-old", label: "Fleet Mac", online: true }}
      onSwitch={(id) => switches.push(id)}
    />
  );
  try {
    await click(document.querySelector('button[aria-label^="Chat host"]') as Element);
    assert.equal(document.querySelector('[data-testid^="host-replica-group-"]'), null, "uid replica grouping rendered");
    const selected = document.querySelector('button[aria-label="Switch host to Fleet Mac"]') as HTMLButtonElement;
    const offline = document.querySelector('button[aria-label="Switch host to Fleet PC"]') as HTMLButtonElement;
    const self = document.querySelector('button[aria-label="Switch host to Fleet Hub"]') as HTMLButtonElement;
    assert.equal(selected.disabled, true, "alias-bound canonical row is not selected/disabled");
    assert.equal(offline.disabled, true, "offline row is not disabled");
    assert.equal(self.disabled, false);
    await click(self);
    assert.deepEqual(switches, ["dev-self-current"]);
  } finally {
    view.unmount();
  }
});

for (const kind of ["bound", "unbound"] as const) {
test(`ModelPicker marks the effective ${kind} target and switches via canonical ids`, async () => {
  const rows = hostPickerRows(fleetPayload());
  const switches: string[] = [];
  const view = await render(
    <ProviderModelPicker
      providers={[]}
      favorites={[]}
      pick={{ provider: "", model: "" }}
      onPick={() => {}}
      onStar={() => {}}
      hostSelector={{
        rows,
        binding: { kind, host: "dev-mac-old", label: "Fleet Mac", online: true },
        onSwitch: (id) => switches.push(id),
      }}
    />
  );
  try {
    await click(document.querySelector('button[aria-label="Choose provider and model"]') as Element);
    const mac = document.querySelector('[data-testid="model-picker-host-dev-mac-current"]') as HTMLButtonElement;
    const pc = document.querySelector('[data-testid="model-picker-host-dev-pc-current"]') as HTMLButtonElement;
    const self = document.querySelector('[data-testid="model-picker-host-dev-self-current"]') as HTMLButtonElement;
    assert.equal(mac.getAttribute("aria-pressed"), "true");
    assert.equal(mac.disabled, kind === "bound", "a default can still be pinned explicitly");
    assert.equal(pc.disabled, true, "offline execution chip is not disabled");
    assert.equal(self.disabled, false);
    await click(self);
    assert.deepEqual(switches, ["dev-self-current"]);
  } finally {
    view.unmount();
  }
});
}


test("PowerComposer exposes the standalone HostPicker with canonical execution-target switching", async () => {
  const rows = hostPickerRows(fleetPayload());
  const switches: string[] = [];
  const inst = {
    id: "local",
    kind: "local",
    name: "klanker",
    workspace: "",
    endpoint: { base_url: "http://relay.test" },
  } as unknown as KlankerInstance;
  const view = await render(
    <PowerComposer
      instance={inst}
      input=""
      onInput={() => {}}
      onSubmit={() => {}}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onPickFiles={() => {}}
      onDrop={() => {}}
      onSteer={async () => {}}
      files={[]}
      setFiles={() => {}}
      textareaRef={createRef<HTMLTextAreaElement>()}
      fileRef={createRef<HTMLInputElement>()}
      isLoading={false}
      sendHold={false}
      displaySpeaker="Fleet Operator"
      session="ses-fleet"
      workspace="w1"
      persona="default"
      providers={[]}
      pick={{ provider: "", model: "" }}
      onPick={() => {}}
      hostSelector={{
        rows,
        binding: { kind: "bound", host: "dev-mac-old", label: "Fleet Mac", online: true },
        onSwitch: (id) => switches.push(id),
      }}
    />
  );
  try {
    await act(async () => new Promise((res) => setTimeout(res, 60)));
    const trigger = document.querySelector('[data-testid="composer-host-picker-trigger"]') as HTMLButtonElement;
    assert.ok(trigger, "standalone execution HostPicker missing from the composer strip");
    await click(trigger);
    assert.equal(document.querySelectorAll('button[aria-label^="Switch host to "]').length, 3);
    const offline = document.querySelector('button[aria-label="Switch host to Fleet PC"]') as HTMLButtonElement;
    const self = document.querySelector('button[aria-label="Switch host to Fleet Hub"]') as HTMLButtonElement;
    assert.equal(offline.disabled, true);
    assert.equal(self.disabled, false);
    await click(self);
    assert.deepEqual(switches, ["dev-self-current"]);
  } finally {
    view.unmount();
  }
});

test("workspace hosts wire mapping preserves scoped aliases and normalizes old duplicate rows", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    assert.equal(url, "/v1/workspaces/w1/hosts");
    return new Response(JSON.stringify({
      ok: true,
      workspace: "w1",
      sync_policy: "synced",
      owner: "dev-mac-old",
      default_host: "dev-mac-old",
      hub_offline: false,
      self_device_id: "dev-self-current",
      hosts: [
        { device_id: "dev-self-current", host_id: "host-self", label: "Fleet Hub", role: "host", self: false, online: true, via: "local", last_seen: 1, status: "online", leases: [] },
        { device_id: "host-self", label: "Fleet Hub", role: "host", self: true, online: true, via: "local", last_seen: 1, status: "online", leases: [] },
        { device_id: "dev-mac-current", host_id: "host-mac", aliases: ["host-mac", "dev-mac-current", "dev-mac-old"], label: "Fleet Mac", role: "default", self: false, online: true, via: "channel", last_seen: 2, status: "online", leases: [] },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const res = await api.fetchWorkspaceHosts("w1");
    assert.equal(res.hosts.length, 2);
    assert.deepEqual(res.hosts.map((r) => r.device_id), ["dev-self-current", "dev-mac-current"]);
    assert.ok(res.hosts[1].aliases?.includes("dev-mac-old"));
  } finally {
    globalThis.fetch = orig;
  }
});
