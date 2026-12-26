import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { listPasskeys, fetchAuthStatus, deletePasskey } from "./services/passkeyApi.ts";

type CapturedCall = { url: string; init?: RequestInit };

function mockFetch(body: unknown = { ok: true, passkeys: [] }) {
  const calls: CapturedCall[] = [];
  const fn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fn: fn as typeof fetch, calls };
}

let originalFetch: typeof fetch;
before(() => {
  originalFetch = globalThis.fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
});

function headerOf(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  const h = new Headers(init.headers);
  return h.get(name);
}

describe("passkey API instance targeting (klanker#363 fix)", () => {
  it("listPasskeys({url, token}) sends the bearer token to the instance base URL", async () => {
    const mock = mockFetch();
    globalThis.fetch = mock.fn;
    await listPasskeys({ url: "http://127.0.0.1:8787", token: "tok123" });
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, "http://localhost:8787/v1/auth/passkeys");
    assert.equal(headerOf(mock.calls[0].init, "Authorization"), "Bearer tok123");
    assert.equal(mock.calls[0].init?.credentials, "include");
  });

  it("listPasskeys() without an instance stays same-origin and sends no bearer", async () => {
    const mock = mockFetch();
    globalThis.fetch = mock.fn;
    await listPasskeys();
    assert.equal(mock.calls[0].url, "/v1/auth/passkeys");
    assert.equal(headerOf(mock.calls[0].init, "Authorization"), null);
    assert.equal(mock.calls[0].init?.credentials, "include");
  });

  it("accepts a KlankerInstance-shaped target (endpoint.base_url + secret)", async () => {
    const mock = mockFetch();
    globalThis.fetch = mock.fn;
    await listPasskeys({ endpoint: { base_url: "http://relay.test:9999/", secret: "sek" } });
    assert.equal(mock.calls[0].url, "http://relay.test:9999/v1/auth/passkeys", "trailing slash must collapse");
    assert.equal(headerOf(mock.calls[0].init, "Authorization"), "Bearer sek");
  });

  it("threads the target through fetchAuthStatus and deletePasskey", async () => {
    const mock = mockFetch({ ok: true });
    globalThis.fetch = mock.fn;
    const target = { url: "http://127.0.0.1:8787", token: "tok123" };
    await fetchAuthStatus(target);
    await deletePasskey("cred-1", target);
    assert.equal(mock.calls[0].url, "http://localhost:8787/v1/auth/status");
    assert.equal(mock.calls[1].url, "http://localhost:8787/v1/auth/passkeys/cred-1");
    assert.equal(headerOf(mock.calls[1].init, "Authorization"), "Bearer tok123");
    assert.equal(mock.calls[1].init?.method, "DELETE");
  });
});
