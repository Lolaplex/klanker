import { test } from "node:test";
import assert from "node:assert/strict";

// Same bootstrap as serveState.test.ts — api.ts reads caps at import time.
(globalThis as any).window = { location: { hostname: "localhost" } };
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
(globalThis as any).document = { hidden: false, hasFocus: () => true };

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

test("PluginHost contribution views: ribbon defaults + sidebarItems", () => {
  const host = new PluginHost({} as any, "ws_1");
  const ribbon = host.ribbonEntries([WS_PLUGIN, ...BUILTIN_PLUGINS]);
  const keys = ribbon.map((r) => r.key);
  // sidebarItems entry
  assert.ok(keys.includes("ws.board:board-open"));
  // auto ribbon entries for tabs + overlays (sidebarDefault unset)
  assert.ok(keys.includes("ws.board:board"));
  assert.ok(keys.includes("ws.board:mini"));
  // builtin probe + workshop + meet tabs get auto entries too; Missions is
  // already first-class primary navigation and stays out of the inventory.
  assert.ok(keys.includes("builtin.probe:probe"));
  assert.ok(keys.includes("builtin.workshop:workshop"));
  assert.ok(!keys.includes("builtin.missions:missions"), "first-class Missions surface duplicated in ribbon inventory");
  assert.ok(keys.includes("builtin.meet:meet"));
  const open = ribbon.find((r) => r.key === "ws.board:board-open");
  assert.equal(open?.action, "tab:board");
  const auto = ribbon.find((r) => r.key === "ws.board:board");
  assert.equal(auto?.action, "tab:board");

  const tabs = host.tabs([WS_PLUGIN, ...BUILTIN_PLUGINS]);
  assert.deepEqual(tabs.map((t) => t.key).sort(), ["builtin.map:map", "builtin.meet:meet", "builtin.missions:missions", "builtin.probe:probe", "builtin.workshop:workshop", "ws.board:board"]);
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

test("builtin missions remains a native tab while sidebarDefault removes inventory duplication", () => {
  const host = new PluginHost({} as any, "ws_1");
  const missions = BUILTIN_PLUGINS.find((p) => p.manifest.id === "builtin.missions");
  assert.equal(missions?.manifest.contributions?.sidebarDefault, false);
  assert.ok(host.tabs([...BUILTIN_PLUGINS]).some((tab) => tab.key === "builtin.missions:missions"), "native Missions tab missing");
  assert.ok(!host.ribbonEntries([...BUILTIN_PLUGINS]).some((entry) => entry.key === "builtin.missions:missions"), "Missions duplicated as a ribbon entry");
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
