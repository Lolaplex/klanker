import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AgentAppsSection } from "./components/AgentAppsSection.tsx";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = { id: "local", kind: "local", name: "k", workspace: "", endpoint: { base_url: "http://127.0.0.1:8787" } } as unknown as KlankerInstance;
const app = (id: string, connected: boolean) => ({ id, name: id, connected, tools: connected ? ["agents-memory"] : [], error: "" });

async function show(handler: (init?: RequestInit) => Response) {
  document.body.innerHTML = "";
  const sent: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return handler(init);
  }) as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<AgentAppsSection instance={inst} />));
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  const switches = () => [...host.querySelectorAll<HTMLElement>('[role="switch"]')];
  const states = () => switches().map((s) => s.getAttribute("aria-checked"));
  const press = async (i: number) => {
    await act(async () => switches()[i].click());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
  };
  return { host, sent, states, press, close: () => act(async () => root.unmount()) };
}
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

it("switches one app, and all apps at once", async () => {
  const view = await show((init) => {
    if (!init?.body) return json({ apps: [app("cursor", false), app("zed", true)] });
    const { app: id, connected } = JSON.parse(String(init.body));
    return json({ apps: (id === "all" ? ["cursor", "zed"] : [id]).map((a: string) => app(a, connected)) });
  });
  assert.deepEqual(view.states(), ["false", "false", "true"]);
  await view.press(1);
  assert.deepEqual(view.states(), ["true", "true", "true"]);
  await view.press(0);
  assert.deepEqual(view.states(), ["false", "false", "false"]);
  assert.deepEqual(view.sent, [{ app: "cursor", connected: true }, { app: "all", connected: false }]);
  await view.close();
});

it("shows a failed change and keeps the switch as it was", async () => {
  const view = await show((init) => (init?.body ? new Response("no", { status: 500 }) : json({ apps: [app("cursor", false)] })));
  await view.press(1);
  assert.deepEqual(view.states(), ["false", "false"]);
  assert.ok(view.host.querySelector('[role="alert"]')?.textContent);
  await view.close();
});

it("stays hidden on a server without the feature", async () => {
  const view = await show(() => new Response("", { status: 404 }));
  assert.equal(view.host.textContent, "");
  await view.close();
});
