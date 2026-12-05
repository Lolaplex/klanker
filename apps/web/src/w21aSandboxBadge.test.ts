import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SandboxBadge } from "./components/SandboxBadge.tsx";
import { api } from "./services/api.ts";

// Wave 21A (klanker#169): universal default sandboxing — HostInfo carries
// docker_ready/default_shared_isolation and the Sharing UI badge reflects
// docker_ready (true / false / undefined backward-compat).

const lsStore = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
      removeItem: (k: string) => void lsStore.delete(k),
      clear: () => lsStore.clear(),
    },
    configurable: true,
  });
}

test("SandboxBadge renders ready copy when docker_ready=true", () => {
  const html = renderToStaticMarkup(React.createElement(SandboxBadge, { dockerReady: true }));
  assert.match(html, /Container sandbox ready/);
  assert.match(html, /isolated per-workspace containers/);
  assert.doesNotMatch(html, /Docker unavailable/);
});

test("SandboxBadge renders blocked copy when docker_ready=false", () => {
  const html = renderToStaticMarkup(React.createElement(SandboxBadge, { dockerReady: false }));
  assert.match(html, /Docker unavailable — guest execution blocked until opted in/);
  assert.doesNotMatch(html, /Container sandbox ready/);
});

test("SandboxBadge renders nothing when docker_ready is undefined", () => {
  const html = renderToStaticMarkup(React.createElement(SandboxBadge, { dockerReady: undefined }));
  assert.equal(html, "");
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(handler: (url: string) => Response) {
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    return handler(url);
  };
  return () => void ((globalThis as { fetch: unknown }).fetch = orig);
}

test("fetchHostInfo passes through docker_ready and default_shared_isolation", async () => {
  const restore = stubFetch((url) => {
    assert.equal(url, "/v1/host");
    return jsonRes({
      ok: true,
      host_id: "h1",
      host_label: "Studio",
      docker_ready: true,
      default_shared_isolation: "container",
    });
  });
  try {
    const info = await api.fetchHostInfo();
    assert.equal(info.docker_ready, true);
    assert.equal(info.default_shared_isolation, "container");
  } finally {
    restore();
  }
});

test("fetchHostInfo tolerates older relays without the new fields", async () => {
  const restore = stubFetch(() => jsonRes({ ok: true, host_id: "h1", host_label: "Studio" }));
  try {
    const info = await api.fetchHostInfo();
    assert.equal(info.docker_ready, undefined);
    assert.equal(info.default_shared_isolation, undefined);
  } finally {
    restore();
  }
});
