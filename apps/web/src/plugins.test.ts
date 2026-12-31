import { test } from "node:test";
import assert from "node:assert/strict";

// Same bootstrap as serveState.test.ts — api.ts reads caps at import time.
(globalThis as any).window = { location: { hostname: "localhost" } };
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
(globalThis as any).document = { hidden: false, hasFocus: () => true };
(globalThis as any).MutationObserver = class { observe() {} disconnect() {} };

const { validateManifest, renderKind, tierAllows } = await import("./plugins/types.ts");
const { PluginHost, PluginScope, pluginAssetUrl } = await import("./plugins/host.ts");
const { registerNativeTab, nativeTabMount } = await import("./plugins/nativeMounts.ts");
const { BUILTIN_PLUGINS, builtinPluginsForMode } = await import("./plugins/builtin.ts");
const { klankerDebugMode, loadPinnedPlugins, loadRibbonOrder, savePinnedPlugins, saveRibbonOrder } = await import("./plugins/usePlugins.ts");

const WS_PLUGIN = {
  origin: "workspace" as const,
  row: { id: "ws.board", version: "1.0.0", trust_tier: "L2", enabled: true, origin: "workspace" },
  manifest: {
    schema: "plugin/v1" as const,
    id: "ws.board",
    name: "Board",
    version: "1.0.0",
    trust_tier: "L2" as const,
    render: "iframe-mcp" as const,
    entry: "./dist/index.html",
    icon: { kind: "symbol" as const, value: "layout-grid" },
    contributions: {
      tabs: [{ id: "board", title: "Board" }],
      sidebarItems: [{ id: "board-open", tooltip: "Open board", action: "tab:board" }],
      overlays: [{ id: "mini", title: "Mini board" }],
    },
  },
};

test("validateManifest mirrors the kernel contract", () => {
  const good = validateManifest(WS_PLUGIN.manifest);
  assert.equal(good.id, "ws.board");
  assert.throws(() => validateManifest(null), /must be an object/);
  assert.throws(() => validateManifest({ id: "x" }), /missing schema/);
  assert.throws(() => validateManifest({ schema: "plugin/v1", id: "x", version: "1", trust_tier: "L9" }), /trust_tier/);
  assert.throws(() => validateManifest({ schema: "plugin/v2", id: "x", version: "1", trust_tier: "L0" }), /plugin\/v1/);
  assert.throws(() => validateManifest({ schema: "plugin/v1", id: "bad id", version: "1", trust_tier: "L0" }), /unsafe/);
});

test("renderKind derives from trust tier when render is absent", () => {
  assert.equal(renderKind(WS_PLUGIN.manifest), "iframe-mcp");
  assert.equal(renderKind({ ...WS_PLUGIN.manifest, trust_tier: "L0", render: undefined }), "css-only");
  assert.equal(renderKind({ ...WS_PLUGIN.manifest, trust_tier: "L1", render: undefined }), "shadow-wc");
});

test("tierAllows encodes the allowed-tiers table", () => {
  assert.equal(tierAllows("css-only", "theme"), true);
  assert.equal(tierAllows("css-only", "tab"), false);
  assert.equal(tierAllows("shadow-wc", "tab"), true);
  assert.equal(tierAllows("iframe-mcp", "avatar"), false);
  assert.equal(tierAllows("iframe-mcp", "overlay"), true);
});

test("pluginAssetUrl: workspace plugins go through the jailed dist mount", () => {
  const inst = { endpoint: { base_url: "http://127.0.0.1:8787" } } as any;
  const url = pluginAssetUrl(WS_PLUGIN, "./dist/index.html", inst, "ws_1");
  assert.equal(url, "http://127.0.0.1:8787/plugins/ws.board@ws_1/dist/index.html");
  const builtin = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.probe")!;
  assert.equal(pluginAssetUrl(builtin, "./index.js", inst, "ws_1"), "/builtin/builtin.probe/index.js");
});

test("pluginAssetUrl: a mounted device's plugin opens from the serving relay", () => {
  const inst = { id: "dev-1", via: "channel", endpoint: { base_url: "http://10.0.0.5:8787" } } as any;
  assert.equal(pluginAssetUrl(WS_PLUGIN, "./dist/index.html", inst, "ws_1"), "/plugins/ws.board@ws_1/dist/index.html");
});

test("a plugin whose files are missing says so instead of showing a white page", async () => {
  const before = { document: globalThis.document, fetch: globalThis.fetch, window: globalThis.window };
  let removed = false;
  const iframe = { setAttribute() {}, addEventListener() {}, style: {} as Record<string, string>, remove() { removed = true; } };
  Object.assign(globalThis as any, {
    document: { ...(globalThis as any).document, createElement: () => iframe },
    window: { ...(globalThis as any).window, addEventListener() {}, removeEventListener() {} },
    fetch: async () => ({ ok: false, status: 404 }),
  });
  try {
    const el = { appendChild() {}, dataset: {} as Record<string, string> };
    new PluginHost({} as any, "ws_1").mountSurface(WS_PLUGIN, el as any);
    assert.equal(iframe.style.visibility, "hidden");
    await waitFor(() => Boolean(el.dataset.pluginError), "the reason");
    assert.match(el.dataset.pluginError, /404/);
    assert.equal(removed, true);
  } finally {
    Object.assign(globalThis as any, before);
  }
});

test("PluginHost contribution views: ribbon defaults + sidebarItems", () => {
  const host = new PluginHost({} as any, "ws_1");
  const ribbon = host.ribbonEntries([WS_PLUGIN, ...BUILTIN_PLUGINS]);
  const keys = ribbon.map((r) => r.key);
  // sidebarItems entry
  assert.ok(keys.includes("ws.board:board-open"));
  // auto ribbon entries for tabs + overlays (sidebarDefault unset)
  assert.ok(keys.includes("ws.board:board"));
  assert.ok(keys.includes("ws.board:mini"));
  // builtin probe + workshop + meet tabs get auto entries too.
  assert.ok(keys.includes("builtin.probe:probe"));
  assert.ok(keys.includes("builtin.workshop:workshop"));
  assert.ok(keys.includes("builtin.meet:meet"));
  const open = ribbon.find((r) => r.key === "ws.board:board-open");
  assert.equal(open?.action, "tab:board");
  const auto = ribbon.find((r) => r.key === "ws.board:board");
  assert.equal(auto?.action, "tab:board");

  const tabs = host.tabs([WS_PLUGIN, ...BUILTIN_PLUGINS]);
  assert.deepEqual(tabs.map((t) => t.key).sort(), ["builtin.map:map", "builtin.meet:meet", "builtin.probe:probe", "builtin.workshop:workshop", "ws.board:board"]);
  const overlays = host.overlays([WS_PLUGIN]);
  assert.equal(overlays[0]?.title, "Mini board");
});

test("navEntries derive stable plugin routes and keep only shell-navigable actions", () => {
  const host = new PluginHost({} as any, "ws_1");
  const customOnly = {
    ...WS_PLUGIN,
    manifest: {
      ...WS_PLUGIN.manifest,
      contributions: {
        sidebarItems: [{ id: "custom", tooltip: "Custom command", action: "command:custom" }],
        sidebarDefault: false,
      },
    },
  };
  const nav = host.navEntries([WS_PLUGIN, customOnly]);
  const board = nav.find((entry) => entry.key === "ws.board:board");
  assert.equal(board?.viewId, "plugin:ws.board:board");
  assert.equal(board?.action, "tab:board");
  assert.ok(nav.some((entry) => entry.key === "ws.board:mini" && entry.action === "overlay:mini"), "navigable overlay contribution missing");
  assert.equal(nav.some((entry) => entry.key === "ws.board:custom"), false, "custom non-navigation action leaked into primary navigation registry");
});

test("builtin probe is debug-gated out of the normal registry", () => {
  assert.equal(builtinPluginsForMode(false).some((plugin) => plugin.manifest.id === "builtin.probe"), false);
  assert.equal(builtinPluginsForMode(true).some((plugin) => plugin.manifest.id === "builtin.probe"), true);
  assert.ok(builtinPluginsForMode(false).some((plugin) => plugin.manifest.id === "builtin.workshop"), "normal builtin registry lost workshop");
});

test("builtin map and meet are opt-in: disabled by default, workshop hero stays enabled", () => {
  const map = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.map")!;
  const meet = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.meet")!;
  const workshop = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.workshop")!;
  const probe = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.probe")!;
  assert.equal(map.row.enabled, false, "Workshop (builtin.map) must be opt-in");
  assert.equal(meet.row.enabled, false, "Meet must be opt-in");
  assert.equal(workshop.row.enabled, true, "Workbench hero card must stay available");
  assert.equal(probe.row.enabled, true, "probe stays enabled behind the debugMode gate");
});

async function loadWithBuiltInRows(builtIn: Array<{ id: string; enabled: boolean }>): Promise<Array<{ id: string; enabled: boolean }>> {
  const { api } = await import("./services/api.ts");
  const orig = api.abiCall;
  (api as any).abiCall = async (_inst: unknown, method: string) => {
    if (method === "plugin.list") return { plugins: [], built_in: builtIn };
    throw new Error(`unexpected abiCall ${method}`);
  };
  try {
    const host = new PluginHost({ endpoint: { base_url: "http://test.local" } } as any, "ws_1");
    const loaded = await host.load(builtinPluginsForMode(false));
    return loaded.map((p) => ({ id: p.row.id, enabled: p.row.enabled }));
  } finally {
    (api as any).abiCall = orig;
  }
}

test("PluginHost.load: fresh state adds zero user plugins beyond enabled defaults", async () => {
  const rows = await loadWithBuiltInRows([]);
  assert.equal(rows.some((r) => r.id === "builtin.map"), false, "Workshop auto-added on fresh state");
  assert.equal(rows.some((r) => r.id === "builtin.meet"), false, "Meet auto-added on fresh state");
  assert.ok(rows.some((r) => r.id === "builtin.workshop" && r.enabled), "Workbench hero missing");
});

test("PluginHost.load: server-enabled builtin.meet joins, server-disabled builtin.map stays out", async () => {
  const rows = await loadWithBuiltInRows([
    { id: "builtin.meet", enabled: true },
    { id: "builtin.map", enabled: false },
  ]);
  const meet = rows.find((r) => r.id === "builtin.meet");
  assert.ok(meet, "server-enabled builtin.meet not loaded");
  assert.equal(meet!.enabled, true);
  assert.equal(rows.some((r) => r.id === "builtin.map"), false, "server-disabled builtin.map loaded");
});

test("PluginHost.load: server-disabled builtin.meet is excluded", async () => {
  const rows = await loadWithBuiltInRows([{ id: "builtin.meet", enabled: false }]);
  assert.equal(rows.some((r) => r.id === "builtin.meet"), false, "disabled builtin.meet leaked into loaded");
});

test("ribbon opt-out: sidebarDefault false suppresses auto entries", () => {
  const host = new PluginHost({} as any, "ws_1");
  const quiet = {
    ...WS_PLUGIN,
    manifest: {
      ...WS_PLUGIN.manifest,
      contributions: { ...WS_PLUGIN.manifest.contributions, sidebarDefault: false },
    },
  };
  const keys = host.ribbonEntries([quiet]).map((r) => r.key);
  assert.deepEqual(keys, ["ws.board:board-open"]); // explicit sidebarItems stay
});

test("PluginScope runs disposers LIFO and is idempotent", () => {
  const scope = new PluginScope();
  const order: number[] = [];
  scope.add(() => order.push(1));
  scope.add(() => order.push(2));
  scope.dispose();
  scope.dispose();
  assert.deepEqual(order, [2, 1]);
  // adding after dispose runs the disposer immediately (nothing leaks)
  let ran = false;
  scope.add(() => { ran = true; });
  assert.equal(ran, true);
});

test("native mounts: registry resolves pluginId:tabId, workshop builtin is native-only", () => {
  // builtin.workshop declares no entry/element — its surface is a shell
  // factory, so the strip treats it as a tab while mountSurface is never
  // the render path (PluginTabSurface resolves the registry first).
  const ws = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.workshop")!;
  assert.ok(ws, "builtin.workshop registered");
  assert.equal(ws.manifest.entry, undefined);
  assert.deepEqual(ws.manifest.contributions?.tabs?.map((t) => t.id), ["workshop"]);
  registerNativeTab("test.native", "pane", () => null);
  assert.equal(typeof nativeTabMount("test.native:pane"), "function");
  assert.equal(nativeTabMount("test.native:other"), undefined);
});

test("ribbon order persistence round-trips through localStorage", () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: () => {},
  };
  saveRibbonOrder("inst1", "ws1", ["a:1", "b:2"]);
  assert.deepEqual(loadRibbonOrder("inst1", "ws1"), ["a:1", "b:2"]);
  assert.deepEqual(loadRibbonOrder("inst1", "ws2"), []);
});

test("pinned plugin persistence round-trips deduped contribution keys per workspace", () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: () => {},
  };
  savePinnedPlugins("inst1", "ws1", ["ws.board:board", "ws.board:board", "builtin.meet:meet"]);
  assert.deepEqual(loadPinnedPlugins("inst1", "ws1"), ["ws.board:board", "builtin.meet:meet"]);
  assert.deepEqual(loadPinnedPlugins("inst1", "ws2"), []);
  savePinnedPlugins("inst1", "ws1", []);
  assert.deepEqual(loadPinnedPlugins("inst1", "ws1"), []);
});

test("klankerDebugMode reads only the explicit klanker.debug=1 operator opt-in", () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  assert.equal(klankerDebugMode(), false);
  store.set("klanker.debug", "true");
  assert.equal(klankerDebugMode(), false);
  store.set("klanker.debug", "1");
  assert.equal(klankerDebugMode(), true);
});

// ---- iframe host: synced streaming + structured errors ----

interface FakeStream {
  push(frame: unknown): void;
  body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } };
}

function makeSseStream(): FakeStream {
  const chunks: string[] = [];
  const waiters: Array<() => void> = [];
  return {
    push(frame: unknown) {
      chunks.push(`data: ${JSON.stringify(frame)}\n\n`);
      for (const wake of waiters.splice(0)) wake();
    },
    body: {
      getReader: () => ({
        async read() {
          while (!chunks.length) await new Promise<void>((r) => waiters.push(r));
          return { done: false, value: new TextEncoder().encode(chunks.shift()!) };
        },
      }),
    },
  };
}

interface IframeHarness {
  iframe: any;
  posted: any[];
  streams: FakeStream[];
  callResponder: (body: unknown) => void;
  send(data: unknown): void;
  scope: { dispose(): void };
}

function mountIframePlugin(manifestExtra: Record<string, unknown> = {}): IframeHarness {
  const posted: any[] = [];
  const listeners: Array<(ev: any) => void> = [];
  const streams: FakeStream[] = [];
  let callBody: unknown = { ok: true, result: {} };
  const iframe: any = {
    setAttribute() {},
    className: "",
    src: "",
    style: {},
    addEventListener() {},
    remove() {},
    contentWindow: { postMessage: (m: unknown) => { posted.push(m); } },
  };
  (globalThis as any).document = {
    ...(globalThis as any).document,
    createElement: (tag: string) =>
      tag === "iframe" ? iframe : { remove() {}, dataset: {}, setAttribute() {}, rel: "", href: "" },
  };
  (globalThis as any).window = {
    ...(globalThis as any).window,
    addEventListener: (_t: string, fn: (ev: any) => void) => { listeners.push(fn); },
    removeEventListener: () => {},
  };
  (globalThis as any).fetch = async (url: unknown) => {
    const u = String(url);
    if (u.includes("/v1/abi/stream")) {
      const s = makeSseStream();
      streams.push(s);
      return { ok: true, status: 200, body: s.body };
    }
    if (u.includes("/v1/abi/call")) {
      return { ok: true, status: 200, json: async () => callBody };
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  const inst = { endpoint: { base_url: "http://test.local" } } as any;
  const plugin = {
    ...WS_PLUGIN,
    manifest: { ...WS_PLUGIN.manifest, ...manifestExtra },
  };
  const host = new PluginHost(inst, "ws_1");
  const el = { appendChild() {}, dataset: {} } as any;
  const scope = host.mountSurface(plugin, el);
  return {
    iframe,
    posted,
    streams,
    callResponder: (body: unknown) => { callBody = body; },
    send: (data: unknown) => { for (const fn of listeners) fn({ source: iframe.contentWindow, data }); },
    scope,
  };
}

async function waitFor(cond: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("iframe synced.list: prefix filtering and cross-plugin isolation", async () => {
  const h = mountIframePlugin({ needs: ["state:synced-store"] });
  h.send({ id: "l1", method: "synced.list", params: { prefix: "a" } });
  await waitFor(() => h.streams.length > 0, "ui-state stream subscription");
  h.streams[0].push({
    event: "baseline",
    topic: "ui-state",
    data: {
      ws_1: {
        "ws.board": { a1: { rev: 1, value: "x" }, a2: { rev: 2, value: "y" }, b1: { rev: 3, value: "z" } },
        "other.plugin": { a9: { rev: 9, value: "leak" } },
      },
    },
  });
  await waitFor(() => h.posted.some((m) => m.id === "l1"), "synced.list response");
  const res = h.posted.find((m) => m.id === "l1");
  assert.deepEqual(Object.keys(res.result.rows).sort(), ["a1", "a2"]);
  assert.equal(res.result.rows.a1.value, "x");
  assert.ok(!("a9" in res.result.rows), "another plugin's key leaked into synced.list rows");
  const baseline = h.posted.find((m) => m.event === "synced.baseline");
  assert.ok(baseline, "baseline never pushed into the iframe");
  assert.ok(!("a9" in baseline.rows), "another plugin's key leaked into the baseline push");
  assert.ok(!("b1" in res.result.rows), "prefix filter failed");
  h.scope.dispose();
});

test("iframe synced.delta: single-key write and batch entries push, scoped strictly", async () => {
  const h = mountIframePlugin({ needs: ["state:synced-store"] });
  h.send({ id: "l1", method: "synced.list", params: {} });
  await waitFor(() => h.streams.length > 0, "ui-state stream subscription");
  h.streams[0].push({
    event: "baseline",
    topic: "ui-state",
    data: { ws_1: { "ws.board": { k: { rev: 1, value: "v" } } } },
  });
  await waitFor(() => h.posted.some((m) => m.id === "l1"), "synced.list response");

  // Single-key local write shape.
  h.streams[0].push({
    event: "delta",
    topic: "ui-state",
    payload: { workspace_id: "ws_1", storage_class: "synced-store", scope: "ws.board", key: "k", rev: 2, value: "v2" },
  });
  await waitFor(() => h.posted.some((m) => m.event === "synced.delta"), "single-key delta push");
  const single = h.posted.find((m) => m.event === "synced.delta");
  assert.deepEqual(single.entries, [{ key: "k", rev: 2, value: "v2", deleted: false }]);

  // Batch sync entries: mixed scopes — other.plugin rows must never cross.
  h.streams[0].push({
    event: "delta",
    topic: "ui-state",
    payload: {
      workspace_id: "ws_1",
      storage_class: "synced-store",
      entries: [
        { scope: "other.plugin", key: "x", rev: 7, value: "leak" },
        { scope: "ws.board", key: "n", rev: 3, value: "new" },
        { scope: "ws.board", key: "k", rev: 4, deleted: true },
        { scope: "ws.board", rev: 5, value: "no-key" },
      ],
    },
  });
  await waitFor(
    () => h.posted.some((m) => m.event === "synced.delta" && m.entries.some((e: any) => e.key === "n")),
    "batch delta push"
  );
  const batch = h.posted.find((m) => m.event === "synced.delta" && m.entries.some((e: any) => e.key === "n"));
  assert.deepEqual(batch.entries, [
    { key: "n", rev: 3, value: "new", deleted: false },
    { key: "k", rev: 4, value: null, deleted: true },
  ]);

  // Deletion landed in the synced rows: a fresh list no longer returns k.
  h.send({ id: "l2", method: "synced.list", params: {} });
  await waitFor(() => h.posted.some((m) => m.id === "l2"), "second synced.list response");
  const res2 = h.posted.find((m) => m.id === "l2");
  assert.deepEqual(Object.keys(res2.result.rows).sort(), ["n"]);

  // Foreign workspace deltas are dropped entirely.
  const before = h.posted.length;
  h.streams[0].push({
    event: "delta",
    topic: "ui-state",
    payload: { workspace_id: "ws_other", storage_class: "synced-store", scope: "ws.board", key: "q", rev: 1, value: 1 },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.posted.length, before, "foreign-workspace delta leaked into the iframe");
  h.scope.dispose();
});

test("iframe bridge forwards structured AbiError over postMessage", async () => {
  const h = mountIframePlugin();
  h.callResponder({ ok: false, error: { code: "conflict", message: "rev conflict", details: { actual_rev: 3 } } });
  h.send({ id: "e1", method: "synced.set", params: { key: "k", value: "v", expectedRev: 1 } });
  await waitFor(() => h.posted.some((m) => m.id === "e1"), "error response");
  const res = h.posted.find((m) => m.id === "e1");
  assert.deepEqual(res.error, { code: "conflict", message: "rev conflict", details: { actual_rev: 3 } });
  assert.equal(res.result, undefined);

  // Non-AbiError stays a plain string.
  h.send({ id: "e2", method: "bogus.method", params: {} });
  await waitFor(() => h.posted.some((m) => m.id === "e2"), "unknown-method response");
  const res2 = h.posted.find((m) => m.id === "e2");
  assert.equal(typeof res2.error, "string");
  assert.match(res2.error, /unknown bridge method/);
  h.scope.dispose();
});

test("iframe synced.list without the state:synced-store need is refused", async () => {
  const h = mountIframePlugin();
  h.send({ id: "n1", method: "synced.list", params: {} });
  await waitFor(() => h.posted.some((m) => m.id === "n1"), "need refusal response");
  const res = h.posted.find((m) => m.id === "n1");
  assert.match(String(res.error), /state:synced-store/);
  assert.equal(h.streams.length, 0, "stream opened despite missing need");
  h.scope.dispose();
});

test("notes_plugin dist/app.js handles array synced.delta and lossless conflict merge", async () => {
  const fs = await import("node:fs");
  const url = await import("node:url");
  const vm = await import("node:vm");
  const source = fs.readFileSync(
    url.fileURLToPath(new URL("../../../src/klanker/notes_plugin/dist/app.js", import.meta.url)),
    "utf-8",
  );
  // Minimal DOM + postMessage host implementing the exact wire contract from host.ts.
  const rows = new Map<string, { rev: number; value: any }>();
  const msgListeners: Array<(ev: any) => void> = [];
  const makeEl = () => {
    let text = "";
    const el: any = {
      get textContent() { return text; },
      set textContent(v: string) { text = String(v ?? ""); this.children = []; },
      value: "",
      className: "",
      dataset: {} as Record<string, string>,
      children: [] as any[],
      listeners: {} as Record<string, Array<() => void>>,
      classList: {
        set: new Set<string>(),
        add(c: string) { this.set.add(c); },
        remove(c: string) { this.set.delete(c); },
        toggle(c: string, on?: boolean) { if (on) this.set.add(c); else this.set.delete(c); },
      },
      style: { props: {} as Record<string, string>, setProperty(k: string, v: string) { this.props[k] = v; } },
      appendChild(child: any) { this.children.push(child); return child; },
      addEventListener(ev: string, fn: () => void) { (this.listeners[ev] ??= []).push(fn); },
      focus() {},
    };
    return el;
  };
  const els: Record<string, any> = {
    "note-list": makeEl(),
    editor: makeEl(),
    "save-state": makeEl(),
    "last-saved": makeEl(),
    "delete-note": makeEl(),
    "new-note": makeEl(),
  };
  const body = makeEl();
  const docEl = makeEl();
  const parentWin: any = {};
  const dispatchFromParent = (data: unknown) => {
    for (const fn of msgListeners) fn({ source: parentWin, data });
  };
  parentWin.postMessage = (msg: any) => {
    const reply = (result?: unknown, error?: unknown) =>
      queueMicrotask(() => dispatchFromParent({ id: msg.id, result, error }));
    if (msg.method === "ui.context") return reply({ lang: "en", theme: "dark", colors: { "bg-main": "rgb(0, 0, 0)" } });
    if (msg.method === "synced.list") {
      const prefix = String(msg.params?.prefix ?? "");
      const out: Record<string, { rev: number; value: any }> = {};
      for (const [k, v] of rows) if (k.startsWith(prefix)) out[k] = v;
      return reply({ rows: out });
    }
    if (msg.method === "synced.get") {
      const cur = rows.get(msg.params.key);
      return reply(cur ? { value: cur.value, rev: cur.rev } : { value: null, rev: 0 });
    }
    if (msg.method === "synced.set") {
      const cur = rows.get(msg.params.key);
      const curRev = cur?.rev ?? 0;
      if (msg.params.expectedRev !== undefined && msg.params.expectedRev !== curRev) {
        return reply(undefined, { code: "conflict", message: "rev mismatch", details: { actual_rev: curRev } });
      }
      const nextRev = curRev + 1;
      rows.set(msg.params.key, { rev: nextRev, value: msg.params.value });
      return reply({ rev: nextRev });
    }
    return reply(undefined, `unknown ${msg.method}`);
  };
  const timers: Array<() => void> = [];
  const ctx: any = {
    window: { self: {}, top: {} },
    parent: parentWin,
    document: {
      documentElement: docEl,
      body,
      getElementById: (id: string) => els[id],
      createElement: () => makeEl(),
    },
    addEventListener: (_t: string, fn: (ev: any) => void) => { msgListeners.push(fn); },
    setTimeout: (fn: () => void, ms: number) => {
      if (ms === 800) { timers.push(fn); return timers.length; }
      return 0;
    },
    clearTimeout: () => {},
    crypto: { randomUUID: () => "uuid-1" },
  };
  vm.runInNewContext(source, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(docEl.style.props["--bg-main"], "rgb(0, 0, 0)", "ui.context color applied");

  // 1. Live array synced.delta from host.ts arrives while empty -> opens & shows note.
  const baseNote = { id: "shared", title: "Shared", text: "Line 1", updated_at: "2026-12-29T12:00:00Z" };
  rows.set("note:shared", { rev: 1, value: baseNote });
  dispatchFromParent({
    event: "synced.delta",
    entries: [{ key: "note:shared", rev: 1, value: baseNote, deleted: false }],
  });
  assert.equal(els.editor.value, "Line 1");
  assert.equal(els["note-list"].children.length, 1);

  // 2. Simultaneous shell + agent edit: user types (unsaved), agent writes rev 2, shell save hits conflict -> lossless merge -> rev 3.
  els.editor.value = "Line 1\nShell addition";
  for (const fn of els.editor.listeners.input ?? []) fn();
  const agentNote = { ...baseNote, text: "Line 1\nAgent addition", updated_at: "2026-12-29T12:01:00Z" };
  rows.set("note:shared", { rev: 2, value: agentNote });
  dispatchFromParent({
    event: "synced.delta",
    entries: [{ key: "note:shared", rev: 2, value: agentNote, deleted: false }],
  });
  // Dirty editor must NOT be clobbered before save runs.
  assert.equal(els.editor.value, "Line 1\nShell addition");
  // Trigger the debounced save -> expects expectedRev=1 conflict -> reload rev=2 -> lossless merge -> rev=3.
  assert.ok(timers.length > 0, "debounced save scheduled");
  timers.pop()!();
  await waitFor(() => (rows.get("note:shared")?.rev ?? 0) === 3, "lossless conflict merge save");
  const converged = rows.get("note:shared")!.value.text;
  assert.ok(converged.includes("Agent addition"), "agent edit lost");
  assert.ok(converged.includes("Shell addition"), "shell edit lost");
  assert.equal(els.editor.value, converged);
});

async function bootNotesApp(opts: {
  lang?: string;
  initialRows?: Record<string, { rev: number; value: any }>;
  deferSet?: () => { promise: Promise<void>; release: () => void } | null;
  offline?: () => boolean;
} = {}) {
  const fs = await import("node:fs");
  const url = await import("node:url");
  const vm = await import("node:vm");
  const source = fs.readFileSync(
    url.fileURLToPath(new URL("../../../src/klanker/notes_plugin/dist/app.js", import.meta.url)),
    "utf-8",
  );
  const rows = new Map<string, { rev: number; value: any }>(Object.entries(opts.initialRows ?? {}));
  const winListeners: Record<string, Array<(ev: any) => void>> = {};
  const docListeners: Record<string, Array<(ev: any) => void>> = {};
  const makeEl = () => {
    let text = "";
    const el: any = {
      get textContent() { return text; },
      set textContent(v: string) { text = String(v ?? ""); this.children = []; },
      value: "",
      title: "",
      placeholder: "",
      className: "",
      dataset: {} as Record<string, string>,
      children: [] as any[],
      listeners: {} as Record<string, Array<() => void>>,
      classList: {
        set: new Set<string>(),
        add(c: string) { this.set.add(c); },
        remove(c: string) { this.set.delete(c); },
        toggle(c: string, on?: boolean) { if (on) this.set.add(c); else this.set.delete(c); },
      },
      style: { props: {} as Record<string, string>, setProperty(k: string, v: string) { this.props[k] = v; } },
      appendChild(child: any) { this.children.push(child); return child; },
      addEventListener(ev: string, fn: () => void) { (this.listeners[ev] ??= []).push(fn); },
      focus() {},
    };
    return el;
  };
  const els: Record<string, any> = {
    "note-list": makeEl(),
    editor: makeEl(),
    "save-state": makeEl(),
    "last-saved": makeEl(),
    "delete-note": makeEl(),
    "new-note": makeEl(),
    empty: makeEl(),
    "sidebar-title": makeEl(),
  };
  const body = makeEl();
  const docEl = makeEl();
  const parentWin: any = {};
  const dispatchFromParent = (data: unknown) => {
    for (const fn of winListeners.message ?? []) fn({ source: parentWin, data });
  };
  let nextUuid = 0;
  const setCalls: any[] = [];
  parentWin.postMessage = (msg: any) => {
    const reply = (result?: unknown, error?: unknown) =>
      queueMicrotask(() => dispatchFromParent({ id: msg.id, result, error }));
    if (msg.method === "ui.context") {
      return reply({ lang: opts.lang ?? "en", theme: "dark", colors: { "bg-main": "rgb(0, 0, 0)" } });
    }
    if (msg.method === "synced.list") {
      const prefix = String(msg.params?.prefix ?? "");
      const out: Record<string, { rev: number; value: any }> = {};
      for (const [k, v] of rows) if (k.startsWith(prefix)) out[k] = v;
      return reply({ rows: out });
    }
    if (msg.method === "synced.get") {
      const cur = rows.get(msg.params.key);
      return reply(cur ? { value: cur.value, rev: cur.rev } : { value: null, rev: 0 });
    }
    if (msg.method === "synced.set") {
      setCalls.push(msg.params);
      if (opts.offline?.()) return reply(undefined, "network down");
      const run = () => {
        const cur = rows.get(msg.params.key);
        const curRev = cur?.rev ?? 0;
        if (msg.params.expectedRev !== undefined && msg.params.expectedRev !== curRev) {
          return reply(undefined, { code: "conflict", message: "rev mismatch", details: { actual_rev: curRev } });
        }
        const nextRev = curRev + 1;
        rows.set(msg.params.key, { rev: nextRev, value: msg.params.value });
        return reply({ rev: nextRev });
      };
      const gate = opts.deferSet?.();
      if (gate) { void gate.promise.then(run); return; }
      return run();
    }
    return reply(undefined, `unknown ${msg.method}`);
  };
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  const doc: any = {
    documentElement: docEl,
    body,
    visibilityState: "visible",
    getElementById: (id: string) => els[id],
    querySelector: (sel: string) => (sel === "#sidebar header h1" ? els["sidebar-title"] : null),
    createElement: () => makeEl(),
    addEventListener: (t: string, fn: (ev: any) => void) => { (docListeners[t] ??= []).push(fn); },
  };
  const ctx: any = {
    window: { self: {}, top: {} },
    parent: parentWin,
    document: doc,
    addEventListener: (t: string, fn: (ev: any) => void) => { (winListeners[t] ??= []).push(fn); },
    setTimeout: (fn: () => void, ms: number) => {
      if (ms === 800 || ms === 5000) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      }
      return 0;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    crypto: { randomUUID: () => `uuid-${++nextUuid}` },
  };
  vm.runInNewContext(source, ctx);
  await new Promise((r) => setTimeout(r, 20));
  return {
    rows,
    els,
    doc,
    timers,
    setCalls,
    winListeners,
    docListeners,
    dispatchFromParent,
    type(text: string) {
      els.editor.value = text;
      for (const fn of els.editor.listeners.input ?? []) fn();
    },
    fireDebounce() {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, fn] of entries) fn();
    },
  };
}

test("notes_plugin: typing while saveCurrent is in flight keeps new text and re-saves it (normal and merge)", async () => {
  let hold: { promise: Promise<void>; release: () => void } | null = null;
  const armHold = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => { release = r; });
    hold = { promise, release };
    return hold;
  };
  const app = await bootNotesApp({
    initialRows: {
      "note:a": { rev: 1, value: { id: "a", title: "A", text: "v1", updated_at: "2026-12-29T12:00:00Z" } },
    },
    deferSet: () => {
      const g = hold;
      hold = null;
      return g;
    },
  });

  // Case 1: normal save in flight while user keeps typing -> new tail must NOT be dropped.
  app.type("v1 first");
  const g1 = armHold();
  app.fireDebounce();
  await waitFor(() => app.setCalls.length === 1, "first synced.set in flight");
  app.type("v1 first + typed during save");
  g1.release();
  await waitFor(() => (app.rows.get("note:a")?.rev ?? 0) === 2 && app.timers.size > 0, "first save settles and schedules follow-up");
  // Fire the scheduled follow-up debounce so tail lands in rev 3.
  app.fireDebounce();
  await waitFor(() => (app.rows.get("note:a")?.rev ?? 0) === 3 && app.els["save-state"].textContent === "saved", "follow-up save persists in-flight typing");
  assert.equal(app.rows.get("note:a")!.value.text, "v1 first + typed during save");
  assert.equal(app.els.editor.value, "v1 first + typed during save");

  // Case 2: conflict merge in flight while user keeps typing -> BOTH remote, first edit, and new typing survive.
  app.rows.set("note:a", {
    rev: 4,
    value: { id: "a", title: "A", text: "v1 first + typed during save\nremote line", updated_at: "2026-12-29T12:01:00Z" },
  });
  app.type("v1 first + typed during save\nlocal A");
  const g2 = armHold();
  app.fireDebounce();
  await waitFor(() => app.setCalls.length >= 3, "conflicting save in flight");
  app.type("v1 first + typed during save\nlocal A + typed during merge");
  g2.release();
  await waitFor(() => (app.rows.get("note:a")?.rev ?? 0) >= 5 && app.timers.size > 0, "merged save settles and schedules follow-up");
  app.fireDebounce();
  await waitFor(
    () => (app.rows.get("note:a")?.value.text ?? "").includes("typed during merge"),
    "in-flight typing during merge re-saved",
  );
  const finalText = app.rows.get("note:a")!.value.text;
  assert.ok(finalText.includes("remote line"), "remote line lost");
  assert.ok(finalText.includes("typed during merge"), "in-flight edit during merge lost");
  assert.equal(app.els.editor.value, finalText);
});

test("notes_plugin: switching note or creating new note within 800ms flushes unsaved edits", async () => {
  const app = await bootNotesApp({
    initialRows: {
      "note:a": { rev: 1, value: { id: "a", title: "Alpha", text: "alpha v1", updated_at: "2026-12-29T12:02:00Z" } },
      "note:b": { rev: 1, value: { id: "b", title: "Beta", text: "beta v1", updated_at: "2026-12-29T12:01:00Z" } },
    },
  });
  assert.equal(app.els.editor.value, "alpha v1");

  // Type without firing the 800ms debounce, then immediately click Beta in sidebar.
  app.type("alpha unsaved before switch");
  const betaLi = app.els["note-list"].children[1];
  for (const fn of betaLi.listeners.click ?? []) fn();
  await waitFor(() => (app.rows.get("note:a")?.rev ?? 0) === 2 && app.els.editor.value === "beta v1", "note A flushed before switching to B");
  assert.equal(app.rows.get("note:a")!.value.text, "alpha unsaved before switch");
  assert.equal(app.els.editor.value, "beta v1");

  // Now type in Beta without firing debounce, then immediately click + (new note).
  app.type("beta unsaved before new");
  for (const fn of app.els["new-note"].listeners.click ?? []) fn();
  await waitFor(() => (app.rows.get("note:b")?.rev ?? 0) === 2, "note B flushed before creating new note");
  assert.equal(app.rows.get("note:b")!.value.text, "beta unsaved before new");
});

test("notes_plugin: text that could not be saved survives switching notes and is saved later", async () => {
  let offline = true;
  const app = await bootNotesApp({
    offline: () => offline,
    initialRows: {
      "note:a": { rev: 1, value: { id: "a", text: "alpha", updated_at: "2026-12-29T12:02:00Z" } },
      "note:b": { rev: 1, value: { id: "b", text: "beta", updated_at: "2026-12-29T12:01:00Z" } },
    },
  });
  app.type("alpha written offline");
  for (const fn of app.els["note-list"].children[1].listeners.click ?? []) fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.els.editor.value, "alpha written offline");
  offline = false;
  for (const fn of [...app.timers.values()]) fn();
  await waitFor(() => app.rows.get("note:a")!.value.text === "alpha written offline", "saved once the network is back");
});

test("notes_plugin: closing or hiding tab within 800ms flushes unsaved edits", async () => {
  const app = await bootNotesApp({
    initialRows: {
      "note:a": { rev: 1, value: { id: "a", title: "Alpha", text: "initial", updated_at: "2026-12-29T12:00:00Z" } },
    },
  });
  app.type("typed right before closing tab");
  for (const fn of app.winListeners.pagehide ?? []) fn({});
  await waitFor(() => (app.rows.get("note:a")?.rev ?? 0) === 2, "note A flushed on pagehide");
  assert.equal(app.rows.get("note:a")!.value.text, "typed right before closing tab");
});

test("notes_plugin: renders German UI strings when ui.context lang is de", async () => {
  const app = await bootNotesApp({ lang: "de" });
  assert.equal(app.els["sidebar-title"].textContent, "Notizen");
  assert.equal(app.els["delete-note"].textContent, "Löschen");
  assert.equal(app.els.empty.textContent, "Notiz auswählen oder erstellen.");
  assert.equal(app.els["new-note"].title, "Neue Notiz");
});
