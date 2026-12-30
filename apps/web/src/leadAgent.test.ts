import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settleAgent } from "./leadAgent.ts";

const rows = [{ id: "helper" }, { id: "reviewer" }];

describe("the agent that stays selected", () => {
  it("keeps the lead of the workspace even when the list does not name it", () => {
    assert.equal(settleAgent(rows, "default", "default"), "default");
    assert.equal(settleAgent(rows, "boss", "boss"), "boss");
  });

  it("keeps an agent that is listed", () => {
    assert.equal(settleAgent(rows, "reviewer", "default"), "reviewer");
  });

  it("goes to the lead when the selected agent is gone, never to the first in the list", () => {
    assert.equal(settleAgent(rows, "deleted", "default"), "default");
  });

  it("changes nothing while the list is unknown", () => {
    assert.equal(settleAgent(undefined, "helper2", "default"), "helper2");
    assert.equal(settleAgent([], "helper2", "default"), "helper2");
  });
});
