import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { serializePersonaRowsForStorage } from "./services/api.ts";

describe("W16F avatar storage and dead-code invariants", () => {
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

  it("uses the persona serializer in every persisted sidebar persona SWR lane", () => {
    const src = readFileSync("src/hooks/useSidebarTree.ts", "utf-8");
    const lanes = src.match(/persist: "(?:session|local)"[\s\S]{0,120}serialize: serializePersonaRowsForStorage/g) ?? [];
    assert.ok(lanes.length >= 2, "persona SWR lanes do not strip avatars before persistence");
    const app = readFileSync("src/App.tsx", "utf-8");
    assert.ok(app.includes('writeSWR(swrKey(inst0.id, ws, "personas"), rows, { persist: "session", serialize: serializePersonaRowsForStorage })'));
  });

  it("keeps Klanker dead code deleted and BlockHandle type imports on the shared module", () => {
    assert.equal(existsSync("src/components/Klanker.tsx"), false);
    for (const file of ["src/components/PolygonFace.tsx", "src/components/PersonaAvatar.tsx"]) {
      const src = readFileSync(file, "utf-8");
      assert.ok(src.includes('from "../klanker/types.ts"'), `${file} does not use the shared BlockHandle type`);
      assert.equal(src.includes('from "./Klanker'), false, `${file} still imports dead Klanker component`);
    }
  });

  it("reuses memoized drawn eyes in the animation paint loop", () => {
    const src = readFileSync("src/components/PolygonFace.tsx", "utf-8");
    assert.ok(src.includes("useMemo(() => drawBody(body), [body])"));
    assert.ok(src.includes("placedEyes(drawn.eyes, pose"));
    assert.equal(src.includes("placedEyes(drawBody(body).eyes, pose"), false);
  });

  it("disposes activity machines when their final scope unbinds", () => {
    const src = readFileSync("src/activity/registry.ts", "utf-8");
    assert.ok(src.includes("machines.get(key)?.dispose()"));
    assert.ok(src.includes("machines.delete(key)"));
    const machine = readFileSync("src/activity/machine.ts", "utf-8");
    assert.ok(machine.includes("dispose()"));
    assert.ok(machine.includes("cancel?.()"));
    assert.ok(machine.includes("listeners.clear()"));
  });
});
