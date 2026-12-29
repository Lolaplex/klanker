import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { permissionModes } from "./acpModes.ts";
import { TURN_MODES, readTurnMode } from "./services/turnMode.ts";

describe("permission levels", () => {
  it("shows three levels, for Klanker's own turns and for an agent that has them", () => {
    assert.deepEqual(permissionModes(TURN_MODES), ["ask", "auto", "bypass"]);
    assert.deepEqual(permissionModes(["accept-edits", "smart", "ask", "plan", "bypass"]), ["accept-edits", "smart", "bypass"]);
    assert.deepEqual(permissionModes(["default", "acceptEdits", "plan", "bypassPermissions"]), ["default", "bypassPermissions"]);
  });

  it("keeps the list of an agent whose modes say nothing about permissions", () => {
    assert.deepEqual(permissionModes(["code", "architect"]), ["code", "architect"]);
  });

  it("reads a stored plan mode as smart, never as allow all", () => {
    const stored = { getItem: () => "plan" } as unknown as Storage;
    assert.equal(readTurnMode(stored), "auto");
  });
});
