import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleAssignee } from "./components/AssigneeBadge.tsx";

test("shared-task assignee shows another person and hides the own user", () => {
  const own = { id: "u_me", display_name: "Felix" };
  assert.equal(visibleAssignee("Mara", own), "Mara");
  assert.equal(visibleAssignee("u_peer-1", own), "u_peer-1");
  assert.equal(visibleAssignee("Felix", own), "");
  assert.equal(visibleAssignee("u_me", own), "");
});

test("shared-task assignee stays hidden while the own profile is unknown", () => {
  assert.equal(visibleAssignee("Mara", null), "");
  assert.equal(visibleAssignee("", { id: "u_me" }), "");
});
