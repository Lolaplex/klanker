import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { PluginGalleryPanel } from "./components/PluginGalleryPanel.tsx";
import { Workshop } from "./components/workshop/Workshop.tsx";
import { createBridge } from "./plugins/bridge.ts";
import { BUILTIN_PLUGINS } from "./plugins/builtin.ts";
import { PluginHost } from "./plugins/host.ts";
import { PluginTabSurface } from "./plugins/mounts.tsx";
import { registerNativeTab } from "./plugins/nativeMounts.ts";
import { keepUnchanged } from "./plugins/usePlugins.ts";
import type { LoadedPlugin } from "./plugins/types.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = { id: "local", kind: "local", name: "klanker", workspace: "", endpoint: { base_url: "http://127.0.0.1:8787" } } as unknown as KlankerInstance;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Call = { verb: string; params: Record<string, unknown>; plugin_id?: string };

function server(permissions?: unknown, offered = false, extra: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  let enabled = false;
  let installed = !offered;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)) as Call;
    calls.push(call);
    if (call.verb === "plugin.enable") enabled = true;
    if (call.verb === "plugin.disable") enabled = false;
    if (call.verb === "plugin.install") installed = true;
    const result = call.verb === "plugin.list"
      ? { plugins: installed ? [{ id: "demo", version: "1", trust_tier: "L2", enabled, icon: "mail", ...extra }] : [], available: installed ? [] : [{ id: "demo", name: "Demo", version: "1", icon: "mail" }] }
      : call.verb === "plugin.get" ? { plugin: {}, manifest: {}, permissions } : {};
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const demoEntry = { key: "demo:main", pluginId: "demo", contributionId: "main", label: "Demo", action: "tab:main" };

function gallery(entries: (typeof demoEntry)[] = []) {
  return <PluginGalleryPanel entries={entries} order={[]} plugins={[]} onAction={() => {}} inst={inst} workspaceId="w" />;
}

async function mount(element: ReactElement = gallery()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { root.render(element); });
  await settle();
  const el = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  return {
    el,
    host,
    click: async (id: string) => { await act(async () => el(id)?.click()); await settle(); },
    done: () => { act(() => root.unmount()); host.remove(); },
  };
}

test("a plugin that runs a program starts only after the person agreed to exactly that", async () => {
  const calls = server({ runs: "/opt/demo serve", secrets: ["DEMO_KEY"], digest: "abc" });
  const page = await mount();
  await page.click("plugin-add-demo");
  assert.ok(!calls.some((c) => c.verb === "plugin.enable"));
  const text = page.el("plugin-permissions")?.textContent ?? "";
  assert.ok(text.includes("/opt/demo serve") && text.includes("DEMO_KEY"));
  await page.click("plugin-allow");
  assert.deepEqual(calls.find((c) => c.verb === "plugin.enable")?.params, { plugin_id: "demo", accept: "abc" });
  assert.equal(page.el("plugin-add-demo"), null);
  assert.equal(page.el("plugin-permissions"), null);
  await page.click("plugin-remove-demo");
  await page.click("plugin-remove-keep");
  assert.ok(page.el("plugin-add-demo"));
  page.done();
});

test("a plugin without a program is switched on at once", async () => {
  const calls = server();
  const page = await mount();
  await page.click("plugin-add-demo");
  assert.deepEqual(calls.find((c) => c.verb === "plugin.enable")?.params, { plugin_id: "demo" });
  page.done();
});

test("every call from a plugin window names its plugin", async () => {
  const calls = server();
  const bridge = createBridge({ inst, workspaceId: "w", pluginId: "demo" });
  await bridge.state.get("dev:x");
  await bridge.synced.set("a", 1);
  await bridge.jobs.call("x", {});
  await bridge.capability.invoke("demo.sum", {});
  assert.deepEqual(calls.map((c) => c.plugin_id), ["demo", "demo", "demo", "demo"]);
});

test("a plugin that stored nothing yet reads an empty value", async () => {
  let code = "not_found";
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, error: { code, message: "x" } }), { status: 404 })) as typeof fetch;
  const bridge = createBridge({ inst, workspaceId: "w", pluginId: "demo" });
  assert.deepEqual(await bridge.state.get("dev:x"), { value: null, rev: 0 });
  code = "forbidden";
  await assert.rejects(bridge.state.get("dev:x"));
});

test("an open plugin window stays when the list is read again", () => {
  const plugin = (version: string): LoadedPlugin => ({
    row: { id: "demo", version, trust_tier: "L2", enabled: true },
    manifest: { schema: "plugin/v1", id: "demo", version, trust_tier: "L2" },
    origin: "workspace",
  });
  const before = [plugin("1")];
  assert.equal(keepUnchanged(before, [plugin("1")])[0], before[0]);
  assert.notEqual(keepUnchanged(before, [plugin("2")])[0], before[0]);
  assert.deepEqual(keepUnchanged(before, []), []);
});

test("a plugin from a package is added and then asks what it may do", async () => {
  const calls = server({ runs: "demo mcp", secrets: [], digest: "abc" }, true);
  const page = await mount();
  await page.click("plugin-add-demo");
  assert.deepEqual(calls.find((c) => c.verb === "plugin.install")?.params, { package: "demo" });
  assert.ok(page.el("plugin-permissions"));
  assert.ok(!calls.some((c) => c.verb === "plugin.enable"));
  page.done();
});

test("every plugin is listed once, with its icon, whether it is on or not", async () => {
  for (const offered of [true, false]) {
    server(undefined, offered);
    const page = await mount();
    assert.equal(page.host.querySelectorAll('[data-testid="plugin-add-demo"]').length, 1);
    assert.ok(page.host.querySelector(".lucide-mail"));
    page.done();
  }
  server(undefined, false, { enabled: true });
  const two = [demoEntry, { ...demoEntry, key: "demo:second", contributionId: "second" }];
  const page = await mount(gallery(two));
  assert.equal(page.host.querySelectorAll('[data-testid="plugin-remove-demo"]').length, 1);
  assert.equal(page.el("plugin-row-demo"), null);
  page.done();
});

test("removing asks first, and deletes data only when told to", async () => {
  for (const [packaged, data, verb, params] of [
    [true, false, "plugin.uninstall", { plugin_id: "demo" }],
    [true, true, "plugin.uninstall", { plugin_id: "demo", data: true }],
    [false, false, "plugin.disable", { plugin_id: "demo" }],
    [false, true, "plugin.uninstall", { plugin_id: "demo", data: true }],
  ] as const) {
    const calls = server(undefined, false, { enabled: true, packaged });
    const page = await mount(gallery([demoEntry]));
    await page.click("plugin-remove-demo");
    assert.ok(!calls.some((c) => c.verb === "plugin.uninstall" || c.verb === "plugin.disable"));
    assert.match(page.el("plugin-remove-question")?.textContent ?? "", /cannot be undone/);
    await page.click(data ? "plugin-remove-data" : "plugin-remove-keep");
    assert.deepEqual(calls.filter((c) => c.verb === "plugin.uninstall" || c.verb === "plugin.disable").map((c) => [c.verb, c.params]), [[verb, params]]);
    page.done();
  }
});

test("Klanker's own apps are removed and added like the others", async () => {
  const calls: Call[] = [];
  let on = true;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)) as Call;
    calls.push(call);
    if (call.verb === "plugin.uninstall") on = false;
    if (call.verb === "plugin.install") on = true;
    return new Response(JSON.stringify({ ok: true, result: call.verb === "plugin.list" ? { plugins: [], available: [], built_in: [{ id: "builtin.meet", name: "Meet", icon: "mic", enabled: on }] } : {} }), { status: 200 });
  }) as typeof fetch;
  const meet = BUILTIN_PLUGINS.find((p) => p.row.id === "builtin.meet")!;
  const host = new PluginHost(inst, "w");
  assert.equal((await host.load([meet])).length, 1);
  const page = await mount();
  await page.click("plugin-remove-builtin.meet");
  assert.equal(page.el("plugin-remove-data"), null);
  await page.click("plugin-remove-keep");
  assert.deepEqual(await host.load([meet]), []);
  await page.click("plugin-add-builtin.meet");
  assert.deepEqual(calls.filter((c) => c.verb !== "plugin.list").map((c) => [c.verb, c.params]), [
    ["plugin.uninstall", { plugin_id: "builtin.meet" }], ["plugin.install", { package: "builtin.meet" }],
  ]);
  page.done();
});

test("only a plugin that came with a package becomes a part of the app", async () => {
  registerNativeTab("demo", "main", () => <p data-testid="native-demo" />);
  server();
  for (const packaged of [true, false]) {
    const plugin: LoadedPlugin = {
      row: { id: "demo", version: "1", trust_tier: "L2", enabled: true, packaged },
      manifest: { schema: "plugin/v1", id: "demo", version: "1", trust_tier: "L2", entry: "./dist/index.html" },
      origin: "workspace",
    };
    const page = await mount(<PluginTabSurface host={new PluginHost(inst, "w")} plugin={plugin} tabKey="demo:main" />);
    assert.equal(Boolean(page.el("native-demo")), packaged);
    assert.equal(page.host.querySelector("iframe")?.getAttribute("sandbox") ?? null, packaged ? null : "allow-scripts");
    page.done();
  }
});

test("in a shared workspace a person adds their plugin for all, or takes one", async () => {
  const calls = server();
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const res = await answer(url, init);
    if ((JSON.parse(String(init?.body)) as Call).verb !== "plugin.list") return res;
    const body = await res.json() as { result: object };
    return new Response(JSON.stringify({ ...body, result: { ...body.result, mine: [{ id: "water", name: "Water", version: "1", trust_tier: "L2", enabled: true }], theirs: ["demo"] } }), { status: 200 });
  }) as typeof fetch;
  const page = await mount();
  await page.click("plugin-share-water");
  await page.click("plugin-take-demo");
  assert.deepEqual(calls.filter((c) => c.verb === "plugin.share").map((c) => c.params), [{ plugin_id: "water", to: "workspace" }, { plugin_id: "demo", to: "user" }]);
  page.done();
});

test("changed files of a running plugin are agreed to again", async () => {
  const calls = server({ runs: "demo", secrets: [], digest: "new" }, false, { enabled: true, changed: true });
  const page = await mount(gallery([demoEntry]));
  await page.click("plugin-update-demo");
  await page.click("plugin-allow");
  assert.deepEqual(calls.find((c) => c.verb === "plugin.enable")?.params, { plugin_id: "demo", accept: "new" });
  assert.ok(!calls.some((c) => c.verb === "plugin.install" || c.verb === "plugin.disable"));
  page.done();
});

test("the workshop hands the wish over and lists only what the person built", async () => {
  for (const packaged of [true, false]) {
    server(undefined, false, { packaged });
    const built: string[] = [];
    const page = await mount(<Workshop inst={inst} workspaceId="w" entries={[]} onOpen={() => {}} onBuild={(text) => built.push(text)} />);
    assert.equal(Boolean(page.el("workshop-plugin-demo")), !packaged);
    const field = page.host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, "a water counter");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.click("workshop-build");
    assert.equal(built.length, 1);
    assert.ok(built[0].includes("a water counter"));
    page.done();
  }
});
