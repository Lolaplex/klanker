import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import { readLaunchView } from "./startView.ts";

it("a link to a chat wins over the start page", () => {
  localStorage.clear();
  assert.equal(readLaunchView(""), "overview");
  assert.equal(readLaunchView("?workspace=w1&persona=nora&session=s1"), "last-chat");
});
