import { test } from "node:test";
import assert from "node:assert/strict";

// Bootstrap window before importing passkeyApi (api.ts reads caps at import).
(globalThis as any).window = {
  location: {
    protocol: "http:",
    hostname: "localhost",
    origin: "http://localhost:8787",
  },
};
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { quietLocalProxyOptions } = await import("./lib/viteProxy.ts");
const { resolvePasskeyTargetForTest } = await import("./services/passkeyApi.ts");

function setLocation(protocol: string, hostname: string, origin: string) {
  (globalThis as any).window.location = { protocol, hostname, origin };
}

test("vite local proxy preserves Host header (changeOrigin false)", () => {
  const opts = quietLocalProxyOptions("http://127.0.0.1:8787");
  assert.equal(opts.changeOrigin, false);
});

test("127.0.0.1 base normalizes to localhost on a non-dev origin", () => {
  setLocation("http:", "localhost", "http://localhost:8787");
  const r = resolvePasskeyTargetForTest({ url: "http://127.0.0.1:8787", token: "tok" });
  // Same origin (localhost:8787 == window origin) -> no same-origin redirect,
  // but the loopback IP must never survive as a Host.
  assert.equal(r.base, "http://localhost:8787");
  assert.ok(!r.base.includes("127.0.0.1"));
});

test("127.0.0.1 base normalizes to localhost on a non-localhost window", () => {
  setLocation("https:", "klanker.example.test", "https://klanker.example.test");
  const r = resolvePasskeyTargetForTest({ url: "http://127.0.0.1:8787" });
  assert.equal(r.base, "http://localhost:8787");
});

test("vite dev origin rides same-origin proxy for loopback relay, keeps token", () => {
  setLocation("http:", "localhost", "http://localhost:1420");
  const r = resolvePasskeyTargetForTest({ url: "http://127.0.0.1:8787", token: "secret-token" });
  assert.equal(r.base, "");
  assert.equal(r.token, "secret-token");
});

test("remote non-loopback base stays untouched", () => {
  setLocation("http:", "localhost", "http://localhost:1420");
  const r = resolvePasskeyTargetForTest({ url: "https://klanker.example.test", token: "t" });
  assert.equal(r.base, "https://klanker.example.test");
  assert.equal(r.token, "t");
});
