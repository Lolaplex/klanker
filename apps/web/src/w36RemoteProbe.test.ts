import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { api } from "./services/api.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// klanker#254 — a channel-mounted remote must never be probed with bare
// /v1/workspaces enumeration: the device deliberately denies it (privacy
// boundary, pinned in klanker tests/test_w20b_acl_guest_guard.py). The
// compat probe for channel mounts is /v1/capabilities, and a 401/403 there
// can never be a stale user secret — channel mounts pair by device
// credential, so there is nothing a user could fix.

const channelInstance = {
  id: "dev-abc123",
  kind: "remote",
  name: "peer",
  via: "channel",
  endpoint: { base_url: "http://hub.local" },
} as unknown as KlankerInstance;

const relayInstance = {
  id: "direct-1",
  kind: "remote",
  name: "direct",
  endpoint: { base_url: "http://direct.local" },
} as unknown as KlankerInstance;

function stubFetch(handler: (url: string) => Response): { urls: string[]; restore: () => void } {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    return handler(url);
  };
  return { urls, restore: () => { globalThis.fetch = original; } };
}

const healthOk = () =>
  new Response(JSON.stringify({ ok: true, ready: true, version: "0.2.0" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("W36 #254 channel-mount health probe", () => {
  it("channel instances probe /v1/capabilities, never bare /v1/workspaces", async () => {
    const { urls, restore } = stubFetch((url) => {
      if (url.endsWith("/health")) return healthOk();
      if (url.includes("/v1/capabilities")) return json(200, { ok: true });
      if (url.includes("/v1/workspaces")) return json(403, { error: "channel http rpc denied: workspace enumeration" });
      return json(404);
    });
    try {
      const status = await api.getGatewayStatus(channelInstance);
      assert.equal(status.state, "running");
      assert.equal(urls.some((u) => u.includes("/v1/workspaces")), false);
      assert.equal(urls.some((u) => u.includes("/v1/capabilities")), true);
    } finally {
      restore();
    }
  });

  it("a 403 on the channel probe is not classified as a fixable unauthorized secret", async () => {
    const { restore } = stubFetch((url) => {
      if (url.endsWith("/health")) return healthOk();
      return json(403, { error: "denied" });
    });
    try {
      const status = await api.getGatewayStatus(channelInstance);
      assert.notEqual(status.detail, "unauthorized");
    } finally {
      restore();
    }
  });

  it("direct relay mounts keep the /v1/workspaces probe and the unauthorized classification", async () => {
    const { urls, restore } = stubFetch((url) => {
      if (url.endsWith("/health")) return healthOk();
      if (url.includes("/v1/workspaces")) return json(403, { error: "forbidden" });
      return json(404);
    });
    try {
      const status = await api.getGatewayStatus(relayInstance);
      assert.equal(status.detail, "unauthorized");
      assert.equal(urls.some((u) => u.includes("/v1/workspaces")), true);
    } finally {
      restore();
    }
  });

  it("a 404 capabilities probe on channel still means incompatible relay", async () => {
    const { restore } = stubFetch((url) => {
      if (url.endsWith("/health")) return healthOk();
      return json(404);
    });
    try {
      const status = await api.getGatewayStatus(channelInstance);
      assert.equal(status.state, "incompatible");
    } finally {
      restore();
    }
  });
});
