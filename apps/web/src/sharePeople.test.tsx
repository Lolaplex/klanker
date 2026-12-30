import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SharePeople } from "./components/workspace/SharePeople.tsx";
import { AddWorkspaceModal } from "./components/AddWorkspaceModal.tsx";
import type { KlankerInstance, SharePerson, WorkspaceRow } from "./types/klanker.ts";

const ws = { id: "alpha", label: "alpha" } as unknown as WorkspaceRow;
const inst = {
  id: "local",
  kind: "local",
  name: "shell",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;
const peoplePath = "/v1/workspaces/alpha/people";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function overview(people: SharePerson[] = []) {
  return {
    ok: true,
    me: { uid: "u_owner", name: "Owner" },
    people,
    shares: { memory: ["facts.md"], tasks: 2, repos: ["klanker"] },
    repos_from_people: [],
  };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function setInput(selector: string, value: string) {
  const input = document.querySelector(selector) as HTMLInputElement;
  assert.ok(input, `missing ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("SharePeople person-to-person sharing", () => {
  it("invites a user id through the people route and displays the returned invitation code", async () => {
    const code = "klanker-share:person-bound-code";
    const stub = stubFetch((url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (url === peoplePath && method === "GET") return jsonRes(overview());
      if (url === peoplePath && method === "POST") return jsonRes({ ok: true, code }, 201);
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(React.createElement(SharePeople, { workspace: ws }));
    try {
      await until(() => document.querySelector('[data-testid="share-what"]'), "the loaded share section");
      assert.ok(
        stub.calls.some((call) => call.url === peoplePath && (call.init?.method || "GET").toUpperCase() === "GET"),
        "people overview was not fetched"
      );
      await act(async () => {
        setInput('[data-testid="share-person-id-input"]', "u_peer");
      });
      await click((await until(() => document.querySelector('[data-testid="share-invite-submit"]'), "the invite submit"))!);
      const post = await until(
        () => stub.calls.find((call) => call.url === peoplePath && (call.init?.method || "").toUpperCase() === "POST"),
        "the people invite POST"
      );
      assert.deepEqual(JSON.parse(String(post.init?.body || "{}")), { user_id: "u_peer" });
      await until(
        () => document.querySelector('[data-testid="share-invite-code"]')?.textContent?.includes(code),
        "the returned invitation code"
      );
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("asks inline before ending a share and only then deletes that person route", async () => {
    const person: SharePerson = {
      uid: "u_bob",
      name: "Bob",
      state: "active",
      last_at: new Date().toISOString(),
      error: "",
    };
    const stub = stubFetch((url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (url === peoplePath && method === "GET") return jsonRes(overview([person]));
      if (url === `${peoplePath}/u_bob` && method === "DELETE") return jsonRes({ ok: true });
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(React.createElement(SharePeople, { workspace: ws }));
    try {
      const end = await until(() => document.querySelector('[data-testid="share-end-u_bob"]'), "the end control");
      await click(end);
      await until(() => document.querySelector('[data-testid="share-end-ask-u_bob"]'), "the inline confirmation");
      assert.equal(
        stub.calls.some((call) => (call.init?.method || "").toUpperCase() === "DELETE"),
        false,
        "DELETE fired before confirmation"
      );
      await click((await until(() => document.querySelector('[data-testid="share-end-confirm-u_bob"]'), "the confirm control"))!);
      const del = await until(
        () => stub.calls.find((call) => (call.init?.method || "").toUpperCase() === "DELETE"),
        "the share DELETE"
      );
      assert.equal(del.url, `${peoplePath}/u_bob`);
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("hides the whole section when the people route is absent", async () => {
    const stub = stubFetch((url) => {
      if (url === peoplePath) return jsonRes({ error: "missing route" }, 404);
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(React.createElement(SharePeople, { workspace: ws }));
    try {
      await until(() => stub.calls.some((call) => call.url === peoplePath), "the people probe");
      await until(() => !document.querySelector('[data-testid="share-people"]'), "the section to disappear");
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("hides a home workspace without probing the people route", async () => {
    const stub = stubFetch(() => jsonRes({ ok: true }));
    const homeWs = { ...ws, is_home: true } as WorkspaceRow;
    const r = await renderInDom(React.createElement(SharePeople, { workspace: homeWs }));
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      assert.equal(document.querySelector('[data-testid="share-people"]'), null);
      assert.equal(stub.calls.filter((call) => call.url.includes("/people")).length, 0, "people route fetched for home workspace");
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});


describe("AddWorkspaceModal share-code joining", () => {
  async function submitJoin() {
    const field = document.querySelector('input[aria-label="Invitation code"]') as HTMLInputElement;
    assert.ok(field, "invitation code input missing");
    const submit = field.closest("form")?.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    assert.ok(submit, "join submit missing");
    await click(submit);
  }

  it("joins a klanker-share code through the share join route and opens the returned workspace", async () => {
    const code = "klanker-share:person-bound-code";
    let joined = "";
    let closeCalls = 0;
    const stub = stubFetch((url, init) => {
      if (url === "/v1/share/join" && (init?.method || "").toUpperCase() === "POST") {
        return jsonRes({ ok: true, workspace: "shared-ws" });
      }
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(
      React.createElement(AddWorkspaceModal, {
        instance: inst,
        initialTab: "join",
        open: true,
        onClose: () => {
          closeCalls += 1;
        },
        onJoined: (workspace: string) => {
          joined = workspace;
        },
      })
    );
    try {
      await act(async () => {
        setInput('input[aria-label="Invitation code"]', code);
      });
      await submitJoin();
      const post = await until(() => stub.calls.find((call) => call.url === "/v1/share/join"), "the share join POST");
      assert.equal((post.init?.method || "").toUpperCase(), "POST");
      assert.deepEqual(JSON.parse(String(post.init?.body || "{}")), { code });
      await until(() => joined === "shared-ws" && closeCalls === 1, "the returned workspace to open");
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("shows the server sentence when a klanker-share code is refused", async () => {
    const sentence = "this invitation is not for this user";
    const stub = stubFetch((url) => {
      if (url === "/v1/share/join") return jsonRes({ error: sentence }, 403);
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(
      React.createElement(AddWorkspaceModal, {
        instance: inst,
        initialTab: "join",
        open: true,
        onClose: () => {},
      })
    );
    try {
      await act(async () => {
        setInput('input[aria-label="Invitation code"]', "klanker-share:refused");
      });
      await submitJoin();
      const alert = await until(() => document.querySelector('[role="alert"]'), "the refusal alert");
      assert.ok((alert.textContent || "").includes(sentence), "server sentence missing");
      assert.doesNotMatch(alert.textContent || "", /^\s*\d{3}\b/, "numeric status prefix leaked into the alert");
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});
