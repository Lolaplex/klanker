import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { checkBundleBudget, formatBudgetResult } from "../scripts/check-bundle-budget.mjs";

const testBudgets = Object.freeze({
  entryJsMaxBytes: 100,
  vendorReactMaxBytes: 100,
  entryCssMaxBytes: 100,
});

function fixtureDist(sizes: { entryJs: number; vendorReact: number; entryCss: number }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "klanker-bundle-budget-"));
  const dist = path.join(root, "dist");
  const assets = path.join(dist, "assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(path.join(assets, "index-fixture.js"), Buffer.alloc(sizes.entryJs));
  writeFileSync(path.join(assets, "vendor-react-fixture.js"), Buffer.alloc(sizes.vendorReact));
  writeFileSync(path.join(assets, "index-fixture.css"), Buffer.alloc(sizes.entryCss));
  writeFileSync(
    path.join(dist, "index.html"),
    '<script type="module" src="/assets/index-fixture.js"></script><link rel="stylesheet" href="/assets/index-fixture.css">',
  );
  return { root, dist };
}

describe("bundle budget gate", () => {
  it("passes when entry js, vendor react, and entry css fit their budgets", () => {
    const fixture = fixtureDist({ entryJs: 100, vendorReact: 99, entryCss: 80 });
    try {
      const result = checkBundleBudget(fixture.dist, testBudgets);
      assert.equal(result.ok, true);
      assert.equal(result.checks.entryJs.status, "pass");
      assert.equal(result.checks.vendorReact.status, "pass");
      assert.equal(result.checks.entryCss.status, "pass");
      assert.equal(result.checks.entryJs.file, "assets/index-fixture.js");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("fails loudly with the offending entry file and actual versus budget bytes", () => {
    const fixture = fixtureDist({ entryJs: 117, vendorReact: 99, entryCss: 80 });
    try {
      const result = checkBundleBudget(fixture.dist, testBudgets);
      assert.equal(result.ok, false);
      assert.equal(result.checks.entryJs.status, "exceeded");
      assert.equal(
        result.checks.entryJs.message,
        "assets/index-fixture.js: entry js 117 bytes > 100 bytes budget (over by 17 bytes)",
      );
      const rendered = formatBudgetResult(result);
      assert.ok(rendered.includes("assets/index-fixture.js"));
      assert.ok(rendered.includes("117 bytes > 100 bytes budget"));
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("fails if legacy KaTeX .ttf or .woff fonts creep back into dist/assets", () => {
    const fixture = fixtureDist({ entryJs: 90, vendorReact: 90, entryCss: 80 });
    try {
      writeFileSync(path.join(fixture.dist, "assets", "KaTeX_Main-Regular-abc.ttf"), Buffer.alloc(10));
      const result = checkBundleBudget(fixture.dist, testBudgets);
      assert.equal(result.ok, false);
      assert.equal(result.checks.legacyKatexFonts.status, "exceeded");
      assert.ok(formatBudgetResult(result).includes("KaTeX_Main-Regular-abc.ttf"));
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
