import assert from "node:assert/strict";
import { it } from "node:test";
import { mintSessionId } from "./chatBuckets.ts";
import { randomUuid } from "./lib/uuid.ts";

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("makes ids without crypto.randomUUID, as over plain HTTP", () => {
  assert.match(randomUuid(), V4);
  const real = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  const web = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: { getRandomValues: (a: Uint8Array) => web.getRandomValues(a) } });
  try {
    const ids = Array.from({ length: 200 }, randomUuid);
    for (const id of ids) assert.match(id, V4);
    assert.equal(new Set(ids).size, 200);
    assert.match(mintSessionId(), /^ses_[0-9a-f]{12}$/);
  } finally {
    Object.defineProperty(globalThis, "crypto", real);
  }
});
