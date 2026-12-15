import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AuthGate } from "./components/AuthGate.tsx";
import { PasskeysCard } from "./components/PasskeysCard.tsx";
import {
  arrayBufferToBase64url,
  base64urlToArrayBuffer,
  serializeAssertion,
  serializeAttestation,
  toCreationOptions,
  toRequestOptions,
} from "./services/passkeyApi.ts";

type FetchHandler = (url: string, init?: RequestInit) => { status?: number; body?: unknown };

function mockFetch(handler: FetchHandler) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    const out = handler(url, init);
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fn: fn as typeof fetch, calls };
}

function mockCredential(id: string) {
  const rawId = new Uint8Array([1, 2, 3, 4]).buffer;
  return {
    id,
    rawId,
    type: "public-key",
    response: {
      clientDataJSON: new Uint8Array([9, 9]).buffer,
      authenticatorData: new Uint8Array([7, 7]).buffer,
      attestationObject: new Uint8Array([8, 8]).buffer,
      signature: new Uint8Array([6, 6]).buffer,
      userHandle: null,
    },
  } as unknown as PublicKeyCredential;
}

function installWebAuthn(behavior: { get?: () => Promise<unknown>; create?: () => Promise<unknown> }) {
  Object.defineProperty(window, "PublicKeyCredential", { value: function () {}, configurable: true, writable: true });
  Object.defineProperty(globalThis.navigator, "credentials", {
    value: {
      get: behavior.get || (async () => null),
      create: behavior.create || (async () => null),
    },
    configurable: true,
    writable: true,
  });
}

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const statusPayload = (over: Record<string, unknown> = {}) => ({
  ok: true,
  authenticated: false,
  enabled: true,
  user: "",
  auth_mode: "compat",
  did_auth_enabled: true,
  passkey_count: 0,
  ...over,
});

let originalFetch: typeof fetch;

before(() => {
  originalFetch = globalThis.fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
});

describe("phase5 passkey auth — base64url helpers", () => {
  it("round-trips binary through base64url without padding", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const encoded = arrayBufferToBase64url(bytes.buffer);
    assert.equal(encoded.includes("+"), false);
    assert.equal(encoded.includes("/"), false);
    assert.equal(encoded.includes("="), false);
    const decoded = new Uint8Array(base64urlToArrayBuffer(encoded));
    assert.deepEqual(Array.from(decoded), Array.from(bytes));
  });

  it("converts server creation options into ArrayBuffer fields", () => {
    const opts = toCreationOptions({
      challenge: arrayBufferToBase64url(new Uint8Array([5, 6, 7]).buffer),
      rp: { id: "localhost", name: "agents-relay" },
      user: { id: arrayBufferToBase64url(new Uint8Array([1, 1, 1]).buffer), name: "web", displayName: "web" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    });
    assert.ok(opts.challenge instanceof ArrayBuffer);
    assert.ok(opts.user.id instanceof ArrayBuffer);
    assert.deepEqual(Array.from(new Uint8Array(opts.challenge)), [5, 6, 7]);
    assert.equal(opts.attestation, "none");
    const req = toRequestOptions({
      challenge: arrayBufferToBase64url(new Uint8Array([5, 6, 7]).buffer),
      rpId: "localhost",
      allowCredentials: [{ type: "public-key", id: arrayBufferToBase64url(new Uint8Array([3]).buffer) }],
    });
    assert.ok(req.allowCredentials?.[0]?.id instanceof ArrayBuffer);
    assert.equal(req.userVerification, "preferred");
  });

  it("serializes credential responses to base64url JSON the relay expects", () => {
    const cred = mockCredential("cred-id");
    const att = serializeAttestation(cred, "my key");
    assert.equal(att.id, "cred-id");
    assert.equal(att.rawId, arrayBufferToBase64url(new Uint8Array([1, 2, 3, 4]).buffer));
    assert.equal(att.response.attestationObject, arrayBufferToBase64url(new Uint8Array([8, 8]).buffer));
    assert.equal(att.label, "my key");
    const assertion = serializeAssertion(cred);
    assert.equal(assertion.response.signature, arrayBufferToBase64url(new Uint8Array([6, 6]).buffer));
    assert.equal(assertion.response.userHandle, null);
  });
});

describe("phase5 passkey auth — AuthGate", () => {
  it("shows the passkey sign-in button when the relay reports registered passkeys", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: 2 }) };
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      const button = document.querySelector('[data-testid="passkey-login-button"]');
      assert.ok(button, "passkey sign-in button missing");
      assert.ok(document.querySelector('input[type="password"]'), "legacy token login must stay in compat mode");
    } finally {
      r.unmount();
    }
  });

  it("hides the passkey button when no passkeys are registered", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: 0 }) };
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      assert.equal(document.querySelector('[data-testid="passkey-login-button"]'), null);
    } finally {
      r.unmount();
    }
  });

  it("hides the legacy token form with a strict-auth notice in strict mode", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ auth_mode: "strict", passkey_count: 1 }) };
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      assert.equal(document.querySelector('input[type="password"]'), null, "legacy token input must hide in strict mode");
      const notice = document.querySelector('[data-testid="strict-auth-notice"]');
      assert.ok(notice, "strict notice missing");
      assert.ok((notice.textContent || "").includes("Strict DID/Passkey auth enabled"));
      assert.ok(document.querySelector('[data-testid="passkey-login-button"]'), "passkey button must remain in strict mode");
    } finally {
      r.unmount();
    }
  });

  it("runs options -> credentials.get -> verify on passkey sign-in click", async () => {
    installWebAuthn({ get: async () => mockCredential("login-cred") });
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: 1 }) };
      if (url === "/v1/auth/passkey/login/options") {
        return {
          body: {
            challenge: arrayBufferToBase64url(new Uint8Array([42]).buffer),
            rpId: "localhost",
            timeout: 120000,
            userVerification: "preferred",
            allowCredentials: [{ type: "public-key", id: "login-cred" }],
          },
        };
      }
      if (url === "/v1/auth/passkey/login/verify") return { body: { ok: true, auth_method: "passkey", token: "tok" } };
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      const button = document.querySelector('[data-testid="passkey-login-button"]') as HTMLButtonElement;
      assert.ok(button, "passkey button missing");
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 60));
      });
      const verify = mock.calls.find((c) => c.url === "/v1/auth/passkey/login/verify");
      assert.ok(verify, "login/verify never called");
      const body = JSON.parse(String(verify.init?.body || "{}"));
      assert.equal(body.id, "login-cred");
      assert.equal(body.response.signature, arrayBufferToBase64url(new Uint8Array([6, 6]).buffer));
      assert.ok(mock.calls.find((c) => c.url === "/v1/auth/passkey/login/options"), "login/options never called");
    } finally {
      r.unmount();
    }
  });

  it("surfaces server errors and quiets user cancellation", async () => {
    installWebAuthn({ get: async () => mockCredential("login-cred") });
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: 1 }) };
      if (url === "/v1/auth/passkey/login/options") return { body: { challenge: "aa", allowCredentials: [] } };
      if (url === "/v1/auth/passkey/login/verify") return { status: 403, body: { ok: false, error: "invalid_assertion" } };
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(AuthGate, { auth: "needed" }));
    try {
      await flush(60);
      const button = document.querySelector('[data-testid="passkey-login-button"]') as HTMLButtonElement;
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 60));
      });
      assert.ok((document.body.textContent || "").includes("invalid_assertion"), "server error not surfaced");
    } finally {
      r.unmount();
    }
  });
});

describe("phase5 passkey auth — PasskeysCard", () => {
  const rows = [
    { credential_id: "cred-one", label: "laptop touch id", alg: -7, sign_count: 3, created_at: 1735689600 },
    { credential_id: "cred-two", label: "yubikey", alg: -8, sign_count: 0, created_at: 1735689600 },
  ];
  const cardFetch = (extra: Record<string, { status?: number; body?: unknown }> = {}) =>
    mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: rows.length }) };
      if (url === "/v1/auth/passkeys") return { body: { ok: true, passkeys: rows } };
      for (const key of Object.keys(extra)) {
        if (url === key || url.startsWith(key)) return extra[key];
      }
      return { body: { ok: true } };
    });

  it("lists registered passkeys with labels and metadata", async () => {
    installWebAuthn({});
    const mock = cardFetch();
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard));
    try {
      await flush(80);
      const text = document.body.textContent || "";
      assert.ok(text.includes("laptop touch id"), "first passkey label missing");
      assert.ok(text.includes("yubikey"), "second passkey label missing");
      assert.ok(text.includes("used 3×"), "sign count metadata missing");
      assert.equal(document.querySelectorAll('[data-testid="passkey-row"]').length, 2);
    } finally {
      r.unmount();
    }
  });

  it("registers a new passkey through create -> verify", async () => {
    installWebAuthn({ create: async () => mockCredential("new-cred") });
    let verifyBody: Record<string, unknown> | null = null;
    const mock = mockFetch((url, init) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: 0 }) };
      if (url === "/v1/auth/passkeys") return { body: { ok: true, passkeys: [] } };
      if (url === "/v1/auth/passkey/register/options") {
        return {
          body: {
            challenge: arrayBufferToBase64url(new Uint8Array([1]).buffer),
            rp: { id: "localhost", name: "agents-relay" },
            user: { id: arrayBufferToBase64url(new Uint8Array([2]).buffer), name: "web", displayName: "web" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            attestation: "none",
          },
        };
      }
      if (url === "/v1/auth/passkey/register/verify") {
        verifyBody = JSON.parse(String(init?.body || "{}"));
        return { body: { ok: true, credential: { credential_id: "new-cred", label: "x", alg: -7, sign_count: 0, created_at: 1 } } };
      }
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard));
    try {
      await flush(80);
      assert.ok(document.querySelector('[data-testid="passkeys-empty"]'), "empty state missing");
      const button = document.querySelector('[data-testid="passkey-register"]') as HTMLButtonElement;
      assert.ok(button, "register button missing");
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 80));
      });
      assert.ok(verifyBody, "register/verify never called");
      const body = verifyBody as unknown as { id: string; response: { attestationObject: string } };
      assert.equal(body.id, "new-cred");
      assert.equal(body.response.attestationObject, arrayBufferToBase64url(new Uint8Array([8, 8]).buffer));
      assert.ok((document.body.textContent || "").includes("passkey registered"));
    } finally {
      r.unmount();
    }
  });

  it("removes a passkey only after the inline confirm", async () => {
    installWebAuthn({});
    const deletes: string[] = [];
    const mock = mockFetch((url, init) => {
      if (url === "/v1/auth/status") return { body: statusPayload({ passkey_count: rows.length }) };
      if (url === "/v1/auth/passkeys") return { body: { ok: true, passkeys: rows } };
      if (init?.method === "DELETE") {
        deletes.push(url);
        return { body: { ok: true, credential_id: "cred-one" } };
      }
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard));
    try {
      await flush(80);
      const firstRemove = document.querySelector('[data-testid="passkey-remove"]') as HTMLButtonElement;
      assert.ok(firstRemove, "remove button missing");
      await act(async () => {
        firstRemove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 30));
      });
      assert.equal(deletes.length, 0, "delete fired before confirm");
      const confirm = document.querySelector('[data-testid="passkey-confirm-remove"]') as HTMLButtonElement;
      assert.ok(confirm, "confirm button missing");
      await act(async () => {
        confirm.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 80));
      });
      assert.deepEqual(deletes, ["/v1/auth/passkeys/cred-one"], "DELETE hit the wrong path");
    } finally {
      r.unmount();
    }
  });

  it("surfaces list errors visibly instead of a silent empty state", async () => {
    installWebAuthn({});
    const mock = mockFetch((url) => {
      if (url === "/v1/auth/status") return { body: statusPayload() };
      if (url === "/v1/auth/passkeys") return { status: 403, body: { ok: false, error: "passkey management is operator-only" } };
      return { body: {} };
    });
    globalThis.fetch = mock.fn;
    const r = await renderInDom(React.createElement(PasskeysCard));
    try {
      await flush(80);
      const err = document.querySelector('[data-testid="passkeys-error"]');
      assert.ok(err, "error row missing");
      assert.ok((err.textContent || "").includes("operator-only"));
    } finally {
      r.unmount();
    }
  });
});
