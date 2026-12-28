import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PlannedList } from "./components/PlannedList.tsx";
import { readWhen, whenFields } from "./lib/planned.ts";
import { dialogs } from "./services/dialogs.ts";
import type { KlankerInstance, PlannedRow } from "./types/klanker.ts";

const row = (part: Partial<PlannedRow>): PlannedRow => ({
  name: "brief", type: "routine", text: "write the briefing", scope: "user", workspace: "", workspace_label: "",
  at: "", cron: "0 6 * * *", timezone: "Europe/Berlin", watch: "", paused: false, next_run: "", runs_on: "", last_run: null, ...part,
});

describe("time controls", () => {
  it("show and write back the same rule", () => {
    for (const cron of ["0 6 * * *", "30 7 * * 1-5", "5 18 * * 3", "0 9 15 * *", "*/10 8-18 * * 1,3"]) {
      assert.deepEqual(whenFields(readWhen({ at: "", cron })), { cron });
    }
    const at = "2027-03-01T08:30:00.000Z";
    assert.deepEqual(whenFields(readWhen({ at, cron: "" })), { at });
  });

  it("do not pretend to know a rule they cannot show", () => {
    for (const cron of ["0 6 31 * *", "0 6 1 * 1", "0 6 * 3 *", "0,30 6 * * *"]) assert.equal(readWhen({ at: "", cron }).repeat, "other");
  });
});

describe("planned list", () => {
  const originalFetch = globalThis.fetch;
  const originalConfirm = dialogs.confirm;
  let unmount = () => {};
  afterEach(() => {
    unmount();
    globalThis.fetch = originalFetch;
    dialogs.confirm = originalConfirm;
  });

  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });

  async function show(id: string, rows: PlannedRow[], workspace = "") {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, planned: rows }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const inst = { id, kind: "local", name: "k", workspace: "", endpoint: { base_url: "http://127.0.0.1:8787" } } as unknown as KlankerInstance;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<PlannedList instance={inst} workspace={workspace} />));
    await settle();
    unmount = () => { act(() => root.unmount()); host.remove(); };
    const press = async (label: string) => {
      await act(async () => (host.querySelector(`[aria-label="${label}"]`) as HTMLElement).click());
      await settle();
    };
    const type = (selector: string, value: string) => act(async () => {
      const el = host.querySelector(selector) as HTMLInputElement;
      const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const submit = async () => {
      await act(async () => { host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
      await settle();
    };
    return { host, sent, press, type, submit };
  }

  it("sends only what was changed", async () => {
    const view = await show("planned-edit", [row({})]);
    await view.press("Edit");
    await view.type('input[type="time"]', "07:15");
    await view.submit();
    assert.equal(view.sent.length, 1);
    assert.ok(view.sent[0].url.endsWith("/v1/klanker/planned/brief"));
    assert.deepEqual(view.sent[0].body, { action: "change", fields: { cron: "15 7 * * *" }, scope: "user", workspace: "" });
  });

  it("deletes only after a yes", async () => {
    const view = await show("planned-delete", [row({})]);
    dialogs.confirm = async () => false;
    await view.press("Delete");
    assert.equal(view.sent.length, 0);
    dialogs.confirm = async () => true;
    await view.press("Delete");
    assert.equal(view.sent[0].body.action, "remove");
  });

  it("shows only the entries of a workspace when it is given", async () => {
    const view = await show("planned-ws", [row({}), row({ name: "b", scope: "workspace", workspace: "alpha", text: "only here" })], "alpha");
    assert.equal(view.host.querySelectorAll('[data-testid="planned-row"]').length, 1);
    assert.ok(view.host.textContent?.includes("only here"));
  });
});
