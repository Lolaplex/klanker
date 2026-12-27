import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { subscribePush, vapidToKey } from "./push.ts";
import type { KlankerInstance } from "./types/klanker.ts";

describe("vapidToKey", () => {
  // RFC 8292 style uncompressed P-256 public key (65 bytes, 0x04 prefix).
  it("decodes a padded-looking base64url key to 65 raw bytes", () => {
    const raw = new Uint8Array(65);
    raw[0] = 4;
    for (let i = 1; i < 65; i++) raw[i] = i % 256;
    const b64url = Buffer.from(raw).toString("base64url");
    assert.deepEqual([...vapidToKey(b64url)], [...raw]);
  });

  it("handles url-safe -/_ characters and missing padding", () => {
    // 0xfb/0xff bytes force '-' and '_' in base64url.
    const raw = new Uint8Array([251, 255, 254]);
    const b64url = Buffer.from(raw).toString("base64url");
    assert.ok(b64url.includes("-") || b64url.includes("_") || b64url.length > 0);
    assert.deepEqual([...vapidToKey(b64url)], [...raw]);
  });
});

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
} as KlankerInstance;

function keyMaterial(): string {
  const raw = new Uint8Array(65);
  raw[0] = 4;
  for (let i = 1; i < 65; i++) raw[i] = i % 256;
  return Buffer.from(raw).toString("base64url");
}

function neverPromise<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

function defineGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

function installPushMock(opts: {
  serviceWorker?: Record<string, unknown>;
  registration?: Record<string, unknown>;
  pushManager?: Record<string, unknown>;
  notification?: Record<string, unknown>;
  window?: Record<string, unknown>;
} = {}) {
  const pushManager = {
    getSubscription: async () => null,
    subscribe: async () => ({
      toJSON: () => ({ endpoint: "https://push.example/sub/1", keys: {} }),
      unsubscribe: async () => true,
    }),
    ...(opts.pushManager ?? {}),
  };
  const registration = {
    pushManager,
    ...(opts.registration ?? {}),
  };
  const serviceWorker = {
    getRegistration: async () => registration,
    register: async () => registration,
    ready: Promise.resolve(registration),
    ...(opts.serviceWorker ?? {}),
  };
  defineGlobal("window", {
    PushManager: function PushManager() {},
    isSecureContext: true,
    ...(opts.window ?? {}),
  });
  defineGlobal("navigator", { serviceWorker });
  defineGlobal("Notification", {
    permission: "granted",
    requestPermission: async () => "granted",
    ...(opts.notification ?? {}),
  });
  return { registration, serviceWorker };
}

function apiOverride(overrides: Record<string, unknown> = {}) {
  return {
    pushVapidKey: overrides.pushVapidKey ?? (async () => keyMaterial()),
    pushSubscribe: overrides.pushSubscribe ?? (async () => {}),
  };
}

async function settlesFast<T>(promise: Promise<T>): Promise<T> {
  const start = performance.now();
  const out = await promise;
  // Far above the 5 ms limit used here, far below the real one: a busy machine is no hang.
  assert.ok(performance.now() - start < 2000, "push operation hung");
  return out;
}

describe("subscribePush bounded failures", () => {
  const timeoutMs = 5;

  it("missing service worker registration never waits on navigator.serviceWorker.ready", async () => {
    installPushMock({
      serviceWorker: {
        getRegistration: async () => undefined,
        register: async () => undefined,
        ready: neverPromise(),
      },
    });
    const r = await settlesFast(subscribePush(inst, "default", "default", { timeoutMs, apiOverride: apiOverride() }));
    assert.deepEqual(r, {
      ok: false,
      reason: "no active service worker on this origin (web push requires HTTPS or localhost)",
    });
  });

  it("never-resolving notification permission times out cleanly", async () => {
    installPushMock({
      notification: { requestPermission: () => neverPromise() },
    });
    const r = await settlesFast(subscribePush(inst, undefined, undefined, { timeoutMs, apiOverride: apiOverride() }));
    assert.deepEqual(r, { ok: false, reason: "notification permission request timed out" });
  });

  it("never-resolving service worker activation times out cleanly", async () => {
    installPushMock({
      serviceWorker: { ready: neverPromise() },
    });
    const r = await settlesFast(subscribePush(inst, undefined, undefined, { timeoutMs, apiOverride: apiOverride() }));
    assert.deepEqual(r, { ok: false, reason: "service worker activation timed out" });
  });

  it("never-resolving pushManager.subscribe times out cleanly", async () => {
    installPushMock({
      pushManager: { subscribe: () => neverPromise() },
    });
    const r = await settlesFast(subscribePush(inst, undefined, undefined, { timeoutMs, apiOverride: apiOverride() }));
    assert.deepEqual(r, { ok: false, reason: "push subscription request timed out" });
  });

  it("never-resolving pushVapidKey times out cleanly", async () => {
    installPushMock();
    const r = await settlesFast(subscribePush(inst, undefined, undefined, {
      timeoutMs,
      apiOverride: apiOverride({ pushVapidKey: () => neverPromise() }),
    }));
    assert.deepEqual(r, { ok: false, reason: "push key request timed out" });
  });

  it("never-resolving pushSubscribe times out cleanly", async () => {
    installPushMock();
    const r = await settlesFast(subscribePush(inst, undefined, undefined, {
      timeoutMs,
      apiOverride: apiOverride({ pushSubscribe: () => neverPromise() }),
    }));
    assert.deepEqual(r, { ok: false, reason: "push registration request timed out" });
  });

  it("Tauri desktop returns the honest native-notification reason immediately", async () => {
    installPushMock({
      window: { __TAURI_INTERNALS__: {} },
      serviceWorker: {
        getRegistration: () => neverPromise(),
        ready: neverPromise(),
      },
      notification: { requestPermission: () => neverPromise() },
    });
    const r = await settlesFast(subscribePush(inst, undefined, undefined, {
      timeoutMs,
      apiOverride: apiOverride({
        pushVapidKey: () => neverPromise(),
        pushSubscribe: () => neverPromise(),
      }),
    }));
    assert.deepEqual(r, {
      ok: false,
      reason: "web push is only available in a browser session (desktop uses native notifications)",
    });
  });

  it("happy path subscribes and posts the subscription", async () => {
    installPushMock();
    let posted: unknown = null;
    const r = await settlesFast(subscribePush(inst, "alpha", "nova", {
      timeoutMs,
      apiOverride: apiOverride({
        pushSubscribe: async (_inst: unknown, body: unknown) => {
          posted = body;
        },
      }),
    }));
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(posted, {
      workspace: "alpha",
      persona: "nova",
      subscription: { endpoint: "https://push.example/sub/1", keys: {} },
    });
  });
});
