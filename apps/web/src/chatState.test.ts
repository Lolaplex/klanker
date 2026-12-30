import assert from "node:assert/strict";
import test from "node:test";

import { chatState, waitingKeys, workspaceState } from "./chatState.ts";
import type { NeedsYouItem } from "./services/needsYouApi.ts";

test("chatState priority is needs_you, working, done, idle", () => {
  assert.equal(chatState({ waiting: true, working: true, unread: true }), "needs_you");
  assert.equal(chatState({ waiting: false, working: true, unread: true }), "working");
  assert.equal(chatState({ waiting: false, working: false, unread: true }), "done");
  assert.equal(chatState({ waiting: false, working: false, unread: false }), "idle");
});

test("workspaceState picks the most urgent row state", () => {
  assert.equal(workspaceState(["idle", "done", "working"]), "working");
  assert.equal(workspaceState(["done", "needs_you", "working"]), "needs_you");
  assert.equal(workspaceState(["idle", "done"]), "done");
  assert.equal(workspaceState([]), "idle");
});

test("waitingKeys keys open items with a session as ws::session", () => {
  const items = [
    { id: "a", type: "question", title: "a", status: "open", workspace: "alpha", session: "s1" },
    { id: "b", type: "question", title: "b", status: "resolved", workspace: "alpha", session: "s2" },
    { id: "c", type: "question", title: "c", status: "open", workspace: "beta" },
  ] as NeedsYouItem[];
  assert.deepEqual([...waitingKeys(items)].sort(), ["alpha::s1"]);
});
