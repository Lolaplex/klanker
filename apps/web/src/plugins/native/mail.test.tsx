import "../../testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import MailPanel from "./MailPanel.tsx";
import type { PluginBridge } from "../bridge.ts";

type Params = Record<string, unknown>;
type Handler = (capabilityId: string, params: Params) => unknown | Promise<unknown>;
type Call = { capabilityId: string; params: Params };

function fakeBridge(handler: Handler): { bridge: PluginBridge; calls: Call[] } {
  const calls: Call[] = [];
  const bridge = {
    capability: {
      invoke: async (capabilityId: string, params: Params) => {
        calls.push({ capabilityId, params });
        const value = await handler(capabilityId, params);
        return { output: { content: [{ text: JSON.stringify(value ?? {}) }] } };
      },
    },
  } as unknown as PluginBridge;
  return { bridge, calls };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function mount(bridge: PluginBridge) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MailPanel bridge={bridge} workspaceId="w" pluginId="mail" />);
  });
  await settle();
  return {
    host,
    done: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function click(element: Element | null) {
  assert.ok(element, "expected an element to click");
  await act(async () => {
    (element as HTMLElement).click();
  });
  await settle();
}

async function input(inputElement: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    assert.ok(setter);
    setter.call(inputElement, value);
    inputElement.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("the connect form sends the mailbox and server parameters", async () => {
  const { bridge, calls } = fakeBridge((capabilityId) => {
    if (capabilityId === "mail.window.connected") return { connected: false };
    if (capabilityId === "mail.window.connect") return {};
    if (capabilityId === "mail.window.drafts") return [];
    if (capabilityId === "mail.window.inbox") return [];
    throw new Error(`unexpected ${capabilityId}`);
  });
  const page = await mount(bridge);
  const form = page.host.querySelector<HTMLFormElement>("form");
  assert.ok(form);
  for (const [name, value] of [
    ["address", "me@example.org"],
    ["password", "app-secret"],
    ["imap", "imap.example.org"],
    ["smtp", "smtp.example.org"],
    ["user", "me"],
  ] as const) {
    const field = form.elements.namedItem(name);
    assert.ok(field instanceof window.HTMLInputElement, `missing ${name}`);
    await input(field, value);
  }
  await submit(form);
  assert.deepEqual(calls.find((call) => call.capabilityId === "mail.window.connect")?.params, {
    address: "me@example.org",
    password: "app-secret",
    imap: "imap.example.org",
    smtp: "smtp.example.org",
    user: "me",
  });
  assert.equal(page.host.querySelector('input[name="password"]'), null);
  page.done();
});

test("a draft is sent only after the confirmation press", async () => {
  const sent: Params[] = [];
  const draft = {
    id: "d1",
    subject: "Draft subject",
    to: "person@example.org",
    from: "me@example.org",
    date: new Date().toISOString(),
    text: "exact outgoing text",
    attachments: [],
  };
  const { bridge } = fakeBridge((capabilityId, params) => {
    if (capabilityId === "mail.window.connected") return { connected: true, address: "me@example.org" };
    if (capabilityId === "mail.window.drafts") return [draft];
    if (capabilityId === "mail.window.inbox") return [];
    if (capabilityId === "mail.window.send") {
      sent.push(params);
      return { to: ["person@example.org"], refused: [] };
    }
    throw new Error(`unexpected ${capabilityId}`);
  });
  const page = await mount(bridge);
  await click(page.host.querySelector('[data-testid="mail-draft-send-d1"]'));
  assert.equal(sent.length, 0);
  await click(page.host.querySelector('[data-testid="mail-draft-send-d1"]'));
  assert.deepEqual(sent, [{ draft_id: "d1" }]);
  page.done();
});

test("a late answer of an older search does not replace the newer result", async () => {
  const older = deferred<unknown[]>();
  const newer = deferred<unknown[]>();
  const { bridge } = fakeBridge((capabilityId, params) => {
    if (capabilityId === "mail.window.connected") return { connected: true, address: "me@example.org" };
    if (capabilityId === "mail.window.drafts") return [];
    if (capabilityId === "mail.window.inbox") {
      if (params.search === "older") return older.promise;
      if (params.search === "newer") return newer.promise;
      return [];
    }
    throw new Error(`unexpected ${capabilityId}`);
  });
  const page = await mount(bridge);
  const field = page.host.querySelector<HTMLInputElement>('input[type="search"]');
  const form = page.host.querySelector<HTMLFormElement>('form[role="search"]');
  assert.ok(field);
  assert.ok(form);

  await input(field, "older");
  await submit(form);
  await input(field, "newer");
  await submit(form);

  newer.resolve([{ id: "new", from: "new@example.org", subject: "Newer result", date: new Date().toISOString(), unread: false }]);
  await settle();
  assert.ok(page.host.textContent?.includes("Newer result"));
  assert.ok(!page.host.textContent?.includes("Older result"));

  older.resolve([{ id: "old", from: "old@example.org", subject: "Older result", date: new Date().toISOString(), unread: false }]);
  await settle();
  assert.ok(page.host.textContent?.includes("Newer result"));
  assert.ok(!page.host.textContent?.includes("Older result"));
  page.done();
});

test("markup inside a mail is shown as text", async () => {
  const mail = { id: "m1", from: "Writer <writer@example.org>", subject: "HTML", date: new Date().toISOString(), unread: true };
  const { bridge } = fakeBridge((capabilityId) => {
    if (capabilityId === "mail.window.connected") return { connected: true, address: "me@example.org" };
    if (capabilityId === "mail.window.drafts") return [];
    if (capabilityId === "mail.window.inbox") return [mail];
    if (capabilityId === "mail.window.read") {
      return { from: mail.from, to: "me@example.org", text: "<b>bold</b>\nplain next line", attachments: [] };
    }
    throw new Error(`unexpected ${capabilityId}`);
  });
  const page = await mount(bridge);
  await click(page.host.querySelector('[data-testid="mail-inbox-row-m1"]'));
  const content = page.host.querySelector('[data-testid="mail-read-m1"]');
  assert.ok(content);
  assert.ok(content.textContent?.includes("<b>bold</b>"));
  assert.equal(content.querySelector("b"), null);
  page.done();
});

test("search runs on Enter and again when the field is emptied", async () => {
  const searches: string[] = [];
  const { bridge } = fakeBridge((capabilityId, params) => {
    if (capabilityId === "mail.window.connected") return { connected: true, address: "me@example.org" };
    if (capabilityId === "mail.window.drafts") return [];
    if (capabilityId === "mail.window.inbox") {
      searches.push(String(params.search));
      return [];
    }
    throw new Error(`unexpected ${capabilityId}`);
  });
  const page = await mount(bridge);
  const field = page.host.querySelector<HTMLInputElement>('input[type="search"]');
  assert.ok(field);
  await input(field, "abc");
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.deepEqual(searches, ["", "abc"]);
  await input(field, "");
  await settle();
  assert.deepEqual(searches, ["", "abc", ""]);
  page.done();
});

test("a failed mail text is tried again when the row is reopened", async () => {
  let reads = 0;
  const mail = { id: "m1", from: "writer@example.org", subject: "Retry", date: new Date().toISOString(), unread: false };
  const { bridge } = fakeBridge((capabilityId) => {
    if (capabilityId === "mail.window.connected") return { connected: true, address: "me@example.org" };
    if (capabilityId === "mail.window.drafts") return [];
    if (capabilityId === "mail.window.inbox") return [mail];
    if (capabilityId === "mail.window.read") {
      reads += 1;
      if (reads === 1) throw new Error("cannot reach the mail server");
      return { from: mail.from, to: "me@example.org", text: "loaded after retry", attachments: [] };
    }
    throw new Error(`unexpected ${capabilityId}`);
  });
  const page = await mount(bridge);
  const row = () => page.host.querySelector('[data-testid="mail-inbox-row-m1"]');
  await click(row());
  assert.ok(page.host.textContent?.includes("Cannot reach the mail server. Check the servers."));
  await click(row());
  await click(row());
  assert.equal(reads, 2);
  assert.ok(page.host.textContent?.includes("loaded after retry"));
  page.done();
});
