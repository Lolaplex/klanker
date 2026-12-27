import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { act } from "react";

// ui/Dialog portals never render in static SSR markup — modal assertions
// mount into jsdom (klanker#170 U16).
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
import { PairModal, PairMintedBlock } from "./components/PairModal.tsx";
import { DevicesPanel } from "./components/DevicesPanel.tsx";
import { Header } from "./components/Header.tsx";
import { WorkspaceModal } from "./components/WorkspaceModal.tsx";
import { NewKlankerModal } from "./components/NewKlankerModal.tsx";
import { fullInviteUrl, pairLinkView, relayMountError, deviceConnectLabel, parsePairInput } from "./pairLink.ts";
import { api } from "./services/api.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance, WorkspaceHosts, WorkspaceRow } from "./types/klanker.ts";

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

// U04 two-layer pairing oracle (klanker#159): layer-1 device pairing in
// the Devices drawer only, layer-2 ws sharing in workspace settings only.

const inst: KlankerInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

// jsdom-less shell: components touch window/localStorage at render time.
describe("PairModal compatibility wrapper", () => {
  const renderModal = () =>
    renderInDom(React.createElement(PairModal, { instance: inst, onClose: () => {} } as never));

  it("opens the unified connect/add surface on the add tab", async () => {
    const r = await renderModal();
    try {
      const html = r.html();
      assert.ok(html.includes("Connect to a device"), "connect tab missing");
      assert.ok(html.includes("Add another device"), "add tab missing");
      assert.ok(html.includes("Desktop / Host"), "desktop tab missing");
      assert.ok(html.includes("Phone / Browser"), "browser tab missing");
      assert.ok(!html.includes("share ws"), "share ws tab must be gone — layer 2 lives in workspace settings");
    } finally {
      r.unmount();
    }
  });

  it("titles itself CONNECT DEVICE, not pair · instance", async () => {
    const r = await renderModal();
    try {
      const html = r.html();
      assert.ok(html.includes("CONNECT DEVICE"), "title missing");
      assert.ok(!html.includes("LINK A DEVICE"), "retired standalone title still present");
      assert.ok(!html.includes("pair ·"), "legacy instance-scoped title still present");
    } finally {
      r.unmount();
    }
  });
});

describe("PairMintedBlock remote link surface", () => {
  const remotePair = {
    code: "ABCD-1234",
    token: "tok",
    pair_url: "http://127.0.0.1:8787/#kind=remote&pair=tok",
    expires_in: 60,
  };

  it("pairLinkView keeps the full #kind=remote&pair= url (line-86 regression)", () => {
    const { linkUrl, loopback } = pairLinkView(remotePair.pair_url);
    assert.equal(linkUrl, remotePair.pair_url, "remote pair link must survive key-only matching");
    assert.equal(loopback, true, "127.0.0.1 is loopback");
  });

  it("guards loopback links behind an explicit local-link reveal for mode=remote", () => {
    const { linkUrl, loopback } = pairLinkView(remotePair.pair_url);
    const html = renderToStaticMarkup(
      React.createElement(PairMintedBlock, {
        pair: remotePair,
        linkUrl,
        linkLoopback: loopback,
        secondsLeft: 42,
        totalTtl: 60,
        mode: "remote",
      } as never)
    );
    assert.ok(html.includes("Local-only link"), "loopback warning missing");
    assert.ok(html.includes("Show local link anyway"), "explicit reveal missing");
    assert.ok(!html.includes("pair-qr"), "loopback QR must not render by default");
  });

  it("hides the loopback warning for a reachable tailnet url", () => {
    const url = "http://100.64.1.2:8787/#kind=remote&pair=tok";
    const { linkUrl, loopback } = pairLinkView(url);
    assert.equal(loopback, false, "tailnet ipv4 is not loopback");
    const html = renderToStaticMarkup(
      React.createElement(PairMintedBlock, {
        pair: { ...remotePair, pair_url: url },
        linkUrl,
        linkLoopback: loopback,
        secondsLeft: 42,
        totalTtl: 60,
        mode: "remote",
      } as never)
    );
    assert.ok(!html.includes("Local-only link"), "loopback warning must not render for reachable urls");
  });
});

describe("AuthGate invite copy payload", () => {
  it("fullInviteUrl builds a parsePairInput-redeemable url from origin + original hash", () => {
    const hash = "#kind=ws&ws=alpha&pair=tok123";
    const url = fullInviteUrl("https://hub.example", hash);
    assert.equal(url, "https://hub.example/#kind=ws&ws=alpha&pair=tok123");
    const parsed = parsePairInput(url);
    assert.ok(parsed, "copied invite must parse back");
    assert.equal(parsed.credential, "tok123");
    assert.equal(parsed.origin, "https://hub.example");
  });

  it("adds the hash fragment marker when missing and strips trailing slashes", () => {
    assert.equal(fullInviteUrl("https://hub.example/", "kind=ws&pair=t"), "https://hub.example/#kind=ws&pair=t");
    assert.equal(fullInviteUrl("", "#pair=t"), "", "empty origin yields no invite");
  });
});

describe("NewKlankerModal redeem side", () => {
  it("relayMountError rejects ws and web modes, passes remote", () => {
    assert.ok(relayMountError("ws")?.includes("joins a workspace"), "ws must be rejected");
    assert.ok(relayMountError("web")?.includes("pairs a browser"), "web must be rejected");
    assert.equal(relayMountError("remote"), null, "remote mounts fine");
    assert.equal(relayMountError(""), null);
  });

  it("deviceConnectLabel prefers the typed device name, falls back to peer hostname, never empty-ip", () => {
    assert.equal(deviceConnectLabel("dev-laptop", "peerhost"), "dev-laptop");
    assert.equal(deviceConnectLabel("  ", "peerhost"), "peerhost");
    assert.equal(deviceConnectLabel("", null), "");
  });

  it("renders automatic host identity and Nearby Tailscale devices title", async () => {
    const r = await renderInDom(
      React.createElement(NewKlankerModal, {
        instance: inst,
        isOpen: true,
        onClose: () => {},
        onConnected: () => {},
      } as never)
    );
    try {
      const html = r.html();
      assert.ok(html.includes("Connecting as"), "automatic host identity missing");
      assert.ok(html.includes("Nearby Tailscale devices"), "tailscale discovery title missing");
      assert.ok(!html.includes("advanced / ops remote"), "dead legacy ops toggle still renders");
      assert.ok(!html.includes("RELAY_SECRET"), "manual relay secret form still renders");
      assert.ok(!html.includes("Pair remote"), "legacy direct pair form still renders");
      assert.ok(!html.includes("Add manually"), "manual remote form still renders");
    } finally {
      r.unmount();
    }
  });
});

describe("DevicesPanel action bar", () => {
  it("always renders one unified Connect device action", () => {
    const html = renderToStaticMarkup(
      React.createElement(DevicesPanel, {
        instance: inst,
        status: null,
        instances: [inst],
        onEditInstance: () => {},
        onConnect: () => {},
        onPair: () => {},
      } as never)
    );
    assert.ok(html.includes("+ Connect device"), "connect button missing");
    assert.ok(!html.includes("Link a device"), "split pair button must be retired");
    assert.ok(!html.includes("Join a hub"), "split join button must be retired");
    assert.ok(!html.includes("hub on LAN"), "duplicate hub checkbox must be gone");
    assert.ok(!html.includes("PROVIDERS"), "read-only providers card must be gone");
  });

  it("is embedded inline content — no sheet overlay, no close button (klanker#188 W15-06)", () => {
    const html = renderToStaticMarkup(
      React.createElement(DevicesPanel, {
        instance: inst,
        status: null,
        instances: [inst],
        onEditInstance: () => {},
        onConnect: () => {},
        onPair: () => {},
      } as never)
    );
    assert.ok(!html.includes("fixed inset-0"), "sheet overlay chrome must be gone");
    assert.ok(!html.includes("bg-black/70"), "sheet backdrop must be gone");
    // The manual refresh affordance survives the move into settings.
    assert.ok(html.includes("Refresh devices"), "refresh button missing");
  });
});

describe("Header devices pill", () => {
  it("has no standalone Pair button and no permanent devices pill in the healthy state (klanker#188 W15-06)", () => {
    const html = renderToStaticMarkup(
      React.createElement(Header, {
        activeInstance: inst,
        selWs: "alpha",
        status: { is_running: true, port: 8787, state: "running" },
        onOpenSettings: () => {},
        onOpenManage: () => {},
        onOpenNav: () => {},
        onOpenDevices: () => {},
      } as never)
    );
    assert.ok(!/>Pair</.test(html), "standalone Pair button must be retired");
    assert.ok(!html.includes('aria-label="Devices"'), "permanent devices pill must be retired");
    assert.ok(!html.includes(">online<"), "green online pill must not render in the healthy state");
  });
});

describe("WorkspaceModal sharing tab layer-2 gating", () => {
  const ws = (policy: string): WorkspaceRow =>
    ({
      id: "alpha",
      label: "alpha",
      sync_policy: policy,
      sync_hosts: [],
      repos: [],
      execution: { failover: "none" },
    }) as unknown as WorkspaceRow;

  const renderSettings = (policy: string) =>
    renderInDom(
      React.createElement(WorkspaceModal, {
        instance: inst,
        workspace: ws(policy),
        initialTab: "sharing",
        onSaved: () => {},
        onClose: () => {},
      } as never)
    );

  it("hides sharing controls when sync_policy is local", async () => {
    const r = await renderSettings("local");
    try {
      const html = r.html();
      assert.ok(!html.includes("Shared devices"), "member checklist must be hidden on local");
      assert.ok(!html.includes("default host"), "default host must be hidden on local");
      assert.ok(!html.includes("Invite guest"), "guest invite must be hidden on local");
    } finally {
      r.unmount();
    }
  });

  it("shows sharing controls when synced", async () => {
    const r = await renderSettings("synced");
    try {
      const html = r.html();
      assert.ok(html.includes("Shared devices"), "member checklist missing on synced");
      assert.ok(html.includes("default host"), "default host missing on synced");
      assert.ok(html.includes("+ Invite guest to this workspace only"), "guest invite collapsible missing on synced");
    } finally {
      r.unmount();
    }
  });

  it("never prints sync_hosts or fail-closed jargon", async () => {
    for (const policy of ["local", "synced"]) {
      const r = await renderSettings(policy);
      try {
        const html = r.html();
        assert.ok(!html.includes("sync_hosts"), `sync_hosts jargon on ${policy}`);
        assert.ok(!html.includes("fail-closed"), `fail-closed jargon on ${policy}`);
        assert.ok(!html.includes("host_paths.json"), `host_paths.json jargon on ${policy}`);
      } finally {
        r.unmount();
      }
    }
  });
});

// klanker#187 (W15-05): honest 2-tier sync policy, hub-row clarity and
// external-only guest invite copy. The backend enforces `shared`
// identically to `synced` — the UI must not invent a third tier.
describe("WorkspaceModal honest sync tiers (klanker#187)", () => {
  const ws = (policy: string): WorkspaceRow =>
    ({
      id: "alpha",
      label: "alpha",
      sync_policy: policy,
      sync_hosts: [],
      repos: [],
      execution: { failover: "none" },
    }) as unknown as WorkspaceRow;

  const hostsPayload = (over: Partial<WorkspaceHosts> = {}): WorkspaceHosts => ({
    workspace: "alpha",
    sync_policy: "synced",
    owner: "dev-me",
    default_host: "dev-me",
    hub_offline: false,
    self_device_id: "dev-me",
    hosts: [
      { device_id: "dev-me", label: "devbox", role: "owner", self: true, online: true, via: "local", last_seen: 0, status: "online", leases: [] },
      { device_id: "hub1", label: "klanker-vps", role: "hub", self: false, online: true, via: "hub", last_seen: 0, status: "online", leases: [] },
    ],
    ...over,
  });

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  const mockRelayFetch = (hosts: WorkspaceHosts): (() => void) => {
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : ((input as { url?: string })?.url || "");
      if (url.includes("/v1/workspaces/alpha/hosts")) return jsonResponse(hosts);
      if (url.includes("/v1/hub/devices")) return jsonResponse({ devices: [] });
      return jsonResponse({});
    };
    return () => {
      (globalThis as { fetch: unknown }).fetch = orig;
    };
  };

  const renderSharing = async (policy: string) => {
    const r = await renderInDom(
      React.createElement(WorkspaceModal, {
        instance: inst,
        workspace: ws(policy),
        initialTab: "sharing",
        onSaved: () => {},
        onClose: () => {},
      } as never)
    );
    return r;
  };

  it("policy select source offers exactly the two honest tiers", () => {
    const s = readFileSync("src/components/WorkspaceModal.tsx", "utf-8");
    assert.match(s, /local only — stays on this device/);
    assert.match(s, /synced — two-way sync across selected devices & hub/);
    assert.ok(!s.includes("open member join"), "dishonest open-join copy must be gone");
    // Exactly two options in the sync-policy select (the repo checkout-mode
    // select legitimately carries its own `shared` value — scope to the
    // policy options array).
    const m = s.match(/ariaLabel="sync policy"\s*\n?\s*options=\{([\s\S]*?)\]\}/);
    assert.ok(m, "sync policy select options block not found");
    const values = [...m[1].matchAll(/value: "(\w+)"/g)].map((v) => v[1]);
    assert.deepEqual(values, ["local", "synced"], "sync policy must offer exactly local + synced");
  });

  it("legacy shared input displays as synced without throwing", async () => {
    const restore = mockRelayFetch(hostsPayload());
    try {
      const r = await renderSharing("shared");
      try {
        await until(() => r.html().includes("synced — two-way sync across selected devices"), "the synced tier label");
        const html = r.html();
        assert.ok(
          html.includes("synced — two-way sync across selected devices"),
          "legacy shared must display the synced tier label"
        );
        assert.ok(!html.includes("open member join"), "open-join lie rendered");
      } finally {
        r.unmount();
      }
    } finally {
      restore();
    }
  });

  it("renders the hub row with a HUB badge and automatic-destination copy, never a checkbox", async () => {
    const restore = mockRelayFetch(hostsPayload());
    try {
      const r = await renderSharing("synced");
      try {
        await until(() => r.html().includes("automatic sync destination"), "the hub auto-destination copy");
        const html = r.html();
        assert.ok(html.includes("automatic sync destination"), "hub auto-destination copy missing");
        assert.ok(html.includes(">hub</span>"), "HUB badge missing on the hub row");
        assert.ok(
          !html.includes('aria-label="sync member klanker-vps"'),
          "hub row must not render as a toggleable member checkbox"
        );
        // No peer devices beyond the hub — the copy must not imply nothing syncs.
        assert.ok(
          html.includes("syncs with your hub — share with more devices by pairing them first"),
          "hub-is-a-sync-destination empty state missing"
        );
        assert.ok(!html.includes("no paired devices — pair one"), "misleading nothing-syncs empty state");
      } finally {
        r.unmount();
      }
    } finally {
      restore();
    }
  });

  it("peers_degraded and hub_offline render distinct accurate copy", async () => {
    const restore = mockRelayFetch(hostsPayload({ peers_degraded: true }));
    try {
      const r = await renderSharing("synced");
      try {
        await until(() => r.html().includes("peer list unavailable — hub link is live"), "the peers_degraded copy");
        const html = r.html();
        assert.ok(html.includes("peer list unavailable — hub link is live"), "peers_degraded copy missing");
        assert.ok(!html.includes("hub offline — member devices are unreachable"), "degraded must not read as offline");
      } finally {
        r.unmount();
      }
    } finally {
      restore();
    }

    clearSWRCache();
    window.sessionStorage.clear();
    const restore2 = mockRelayFetch(hostsPayload({ hub_offline: true }));
    try {
      const r = await renderSharing("synced");
      try {
        await until(() => r.html().includes("hub offline — member devices are unreachable"), "the hub_offline copy");
        const html = r.html();
        assert.ok(html.includes("hub offline — member devices are unreachable"), "hub_offline copy missing");
        assert.ok(!html.includes("peer list unavailable — hub link is live"), "offline must not read as degraded");
      } finally {
        r.unmount();
      }
    } finally {
      restore2();
    }
  });

  it("guest invite copy scopes itself to this workspace only", async () => {
    const restore = mockRelayFetch(hostsPayload());
    try {
      const r = await renderSharing("synced");
      try {
        await until(
          () => r.html().includes("Guest invite (this workspace only)") || r.html().includes("Invite guest to this workspace only"),
          "the workspace-scoped guest invite heading"
        );
        const html = r.html();
        assert.ok(
          html.includes("Guest invite (this workspace only)") || html.includes("Invite guest to this workspace only"),
          "workspace-scoped guest invite heading missing"
        );
      } finally {
        r.unmount();
      }
    } finally {
      restore();
    }
  });
});

describe("WorkspaceModal collision adopt action", () => {
  const adoptInst = { ...inst, endpoint: { base_url: "" } } as KlankerInstance;
  const row = (policy = "synced"): WorkspaceRow =>
    ({
      id: "alpha",
      label: "alpha",
      sync_policy: policy,
      sync_hosts: [],
      repos: [],
      execution: { failover: "none" },
    }) as unknown as WorkspaceRow;
  const baseHosts = (): WorkspaceHosts => ({
    workspace: "alpha",
    sync_policy: "synced",
    owner: "dev-me",
    default_host: "dev-me",
    hub_offline: false,
    self_device_id: "dev-me",
    hosts: [
      { device_id: "dev-me", label: "devbox", role: "owner", self: true, online: true, via: "local", last_seen: 0, status: "online", leases: [] },
    ],
  });
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  function installFetch(opts: { collision: boolean; adoptStatus?: number; syncRejected?: boolean }) {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    let collision = opts.collision;
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : ((input as { url?: string })?.url || "");
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url === "/v1/workspaces/alpha/adopt" && method === "POST") {
        if ((opts.adoptStatus || 200) !== 200) {
          return jsonResponse({ ok: false, workspace: "alpha", error: "pending collision exists but its hub link is not attached" }, opts.adoptStatus || 409);
        }
        collision = false;
        return jsonResponse({ ok: true, workspace: "alpha", adopted: true });
      }
      if (url === "/v1/workspaces/alpha/hosts") {
        return jsonResponse({
          ...baseHosts(),
          ...(collision ? { pending_collisions: [{ hub: "hub1", ws: "alpha", label: "shared alpha", owner: "dev-remote" }] } : {}),
          ...((opts.syncRejected ?? collision) ? { sync_rejected: true, sync_error: "workspace id collides on hub" } : {}),
        });
      }
      if (url === "/v1/workspaces") {
        return jsonResponse({ workspaces: [{ id: "alpha", label: "adopted alpha", sync_policy: "synced" }] });
      }
      if (url === "/v1/hub/devices") return jsonResponse({ devices: [] });
      if (url === "/v1/host") return jsonResponse({ host_id: "host-me", host_label: "devbox" });
      return jsonResponse({});
    };
    return {
      calls,
      restore: () => {
        (globalThis as { fetch: unknown }).fetch = orig;
      },
    };
  }

  async function settle() {
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await new Promise((res) => setTimeout(res, 0));
      });
    }
  }

  async function renderSharing(onSaved: (row: WorkspaceRow) => void = () => {}, policy = "synced") {
    const rendered = await renderInDom(
      React.createElement(WorkspaceModal, {
        instance: adoptInst,
        workspace: row(policy),
        initialTab: "sharing",
        onSaved,
        onClose: () => {},
      } as never)
    );
    return rendered;
  }

  async function click(el: Element) {
    await act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  }

  const adoptButton = () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Adopt remote workspace")) as HTMLButtonElement | undefined;

  it("renders Adopt for a stored pending collision and POSTs the exact hub-scoped backend payload on click", async () => {
    const fx = installFetch({ collision: true });
    const saved: WorkspaceRow[] = [];
    try {
      const r = await renderSharing((savedRow) => saved.push(savedRow));
      try {
        const button = await until(() => adoptButton(), "the adopt button on collision");
        assert.ok(button, "adopt button missing on collision");
        assert.ok((button.className || "").includes("min-h-[40px]"), "touch sizing missing");
        await click(button);
        await until(() => fx.calls.some((c) => c.url === "/v1/workspaces/alpha/adopt"), "the adopt POST");
        const posts = fx.calls.filter((c) => c.url === "/v1/workspaces/alpha/adopt");
        assert.equal(posts.length, 1);
        assert.equal(posts[0].method, "POST");
        assert.deepEqual(posts[0].body, { hub: "hub1" });
        assert.ok(fx.calls.some((c) => c.url === "/v1/workspaces" && c.method === "GET"), "workspace list not refreshed");
        await until(() => fx.calls.filter((c) => c.url === "/v1/workspaces/alpha/hosts").length >= 2, "the sync status refresh");
        await until(() => saved.length > 0, "the onSaved callback");
        assert.equal(saved[0]?.label, "adopted alpha");
        await until(() => !adoptButton(), "the adopt button to disappear");
        assert.equal(adoptButton(), undefined, "adopt button remains after successful adoption");
      } finally {
        r.unmount();
      }
    } finally {
      fx.restore();
    }
  });

  it("surfaces a concise inline error when adoption fails", async () => {
    const fx = installFetch({ collision: true, adoptStatus: 409 });
    try {
      const r = await renderSharing();
      try {
        const button = await until(() => adoptButton(), "the adopt button on collision");
        assert.ok(button, "adopt button missing on collision");
        await click(button);
        const err = await until(() => document.querySelector('[data-testid="ws-adopt-error"]'), "the inline adoption error");
        assert.ok(err, "inline adoption error missing");
        assert.ok((err.textContent || "").includes("409: pending collision exists"), "backend error not surfaced");
        assert.ok(adoptButton(), "adopt action must remain available after failure");
      } finally {
        r.unmount();
      }
    } finally {
      fx.restore();
    }
  });

  it("renders Adopt inside the Sharing tab even while the local workspace policy is local", async () => {
    const fx = installFetch({ collision: true, syncRejected: false });
    try {
      const r = await renderSharing(() => {}, "local");
      try {
        const button = await until(() => adoptButton(), "the adopt button for local-policy pending collision");
        assert.ok(button, "adopt button missing for local-policy pending collision");
        await click(button);
        await until(() => fx.calls.some((c) => c.url === "/v1/workspaces/alpha/adopt"), "the adopt POST");
        const posts = fx.calls.filter((c) => c.url === "/v1/workspaces/alpha/adopt");
        assert.equal(posts.length, 1);
        assert.deepEqual(posts[0].body, { hub: "hub1" });
      } finally {
        r.unmount();
      }
    } finally {
      fx.restore();
    }
  });

  it("shows the honest hub rejection warning without a broken Adopt button when no collision is stored", async () => {
    const fx = installFetch({ collision: false, syncRejected: true });
    try {
      const r = await renderSharing();
      try {
        await until(() => document.querySelector('[data-testid="ws-sync-rejected"]'), "the sync rejection warning");
        assert.ok(document.querySelector('[data-testid="ws-sync-rejected"]'), "sync rejection warning missing");
        assert.ok((document.body.textContent || "").includes("No adoptable remote workspace announcement"), "honest no-adopt copy missing");
        assert.equal(adoptButton(), undefined, "sync rejection without a stored collision rendered a 404ing adopt button");
      } finally {
        r.unmount();
      }
    } finally {
      fx.restore();
    }
  });

  it("does not render Adopt on a healthy non-colliding workspace", async () => {
    const fx = installFetch({ collision: false });
    try {
      const r = await renderSharing();
      try {
        // Negative proof: a fixed wait is correct here — the test asserts
        // the adopt action never appears on a healthy workspace.
        await settle();
        assert.equal(adoptButton(), undefined, "healthy workspace rendered adopt action");
        assert.equal(document.querySelector('[data-testid="ws-sync-rejected"]'), null, "healthy workspace rendered collision banner");
      } finally {
        r.unmount();
      }
    } finally {
      fx.restore();
    }
  });
});

describe("api.setHostLabel wire contract", () => {
  it("PATCHes /v1/host with { label }, never { host_label }", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, host_id: "host_1", host_label: "dev-pc" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const res = await api.setHostLabel("dev-pc");
      assert.equal(res.host_label, "dev-pc");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/v1/host");
      assert.equal(calls[0].init?.method, "PATCH");
      const body = JSON.parse(String(calls[0].init?.body || "{}"));
      assert.equal(body.label, "dev-pc");
      assert.ok(!("host_label" in body), "must not send deprecated/rejected host_label field");
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });
});
