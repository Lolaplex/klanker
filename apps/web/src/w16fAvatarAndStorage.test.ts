import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { serializePersonaRowsForStorage } from "./services/api.ts";

describe("W16F avatar storage", () => {
  it("strips large inline persona avatars only from the sessionStorage serialization", () => {
    const huge = `data:image/png;base64,${"a".repeat(9 * 1024)}`;
    const rows = [
      { id: "default", avatar: { mime: "image/png", data: huge } },
      { id: "small", avatar: { mime: "text/plain", data: "short" } },
    ];
    const stored = serializePersonaRowsForStorage(rows);
    assert.equal(stored[0].avatar, undefined);
    assert.equal(rows[0].avatar?.data, huge, "in-memory row was mutated");
    assert.equal(stored[1].avatar?.data, "short");
  });
});
