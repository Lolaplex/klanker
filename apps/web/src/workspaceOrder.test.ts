import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compareWorkspaceRows,
  loadWorkspaceOrder,
  moveWorkspaceId,
  moveWorkspaceIdByOffset,
  resolveWorkspaceOrder,
  saveWorkspaceOrder,
  WORKSPACE_ORDER_STORAGE_KEY,
} from "./lib/workspaceOrder.ts";

function memoryStore() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, String(value)),
  };
}

describe("workspaceOrder", () => {
  it("sorts alphabetically by lowercase display label with numeric collation", () => {
    const rows = [
      { id: "ws_10", label: "mainpc" },
      { id: "web-engine" },
      { id: "sync-testung" },
      { id: "sync-test" },
    ];
    assert.deepEqual(resolveWorkspaceOrder(rows, null).map((w) => w.id), ["ws_10", "sync-test", "sync-testung", "web-engine"]);
    assert.deepEqual(
      resolveWorkspaceOrder([{ id: "b", label: "ws10" }, { id: "a", label: "ws2" }], null).map((w) => w.id),
      ["a", "b"],
    );
  });

  it("uses base-insensitive label comparison and id as deterministic tiebreak", () => {
    assert.ok(compareWorkspaceRows({ id: "b", label: "Alpha" }, { id: "a", label: "alpha" }) > 0);
    assert.ok(compareWorkspaceRows({ id: "a", label: "Alpha" }, { id: "b", label: "alpha" }) < 0);
  });

  it("keeps a saved custom order, prunes removed workspaces, and appends new ones alphabetically", () => {
    const rows = [
      { id: "gamma" },
      { id: "alpha" },
      { id: "beta" },
      { id: "z-new", label: "Zulu" },
      { id: "a-new", label: "Alpha new" },
    ];
    const out = resolveWorkspaceOrder(rows, ["gamma", "deleted", "alpha"]);
    assert.deepEqual(out.map((w) => w.id), ["gamma", "alpha", "a-new", "beta", "z-new"]);
  });

  it("persists, dedupes, reloads, and survives malformed localStorage data", () => {
    const store = memoryStore();
    saveWorkspaceOrder(["gamma", "alpha", "gamma", ""], store);
    assert.equal(store.data.get(WORKSPACE_ORDER_STORAGE_KEY), JSON.stringify(["gamma", "alpha"]));
    assert.deepEqual(loadWorkspaceOrder(store), ["gamma", "alpha"]);
    store.data.set(WORKSPACE_ORDER_STORAGE_KEY, "{broken");
    assert.equal(loadWorkspaceOrder(store), null);
  });

  it("moves dragged ids before or after the target edge", () => {
    assert.deepEqual(moveWorkspaceId(["a", "b", "c"], "a", "c", "bottom"), ["b", "c", "a"]);
    assert.deepEqual(moveWorkspaceId(["a", "b", "c"], "c", "a", "top"), ["c", "a", "b"]);
    assert.deepEqual(moveWorkspaceId(["a", "b"], "a", "a", "bottom"), ["a", "b"]);
  });

  it("moves keyboard-reordered ids by clamped offsets", () => {
    assert.deepEqual(moveWorkspaceIdByOffset(["a", "b", "c"], "a", 1), ["b", "a", "c"]);
    assert.deepEqual(moveWorkspaceIdByOffset(["a", "b", "c"], "c", -1), ["a", "c", "b"]);
    assert.deepEqual(moveWorkspaceIdByOffset(["a", "b", "c"], "a", -99), ["a", "b", "c"]);
  });
});
