import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_RELAY, cmpVersion, compatOf, incompatibleRelayDetail } from "./relayCompat.ts";

test("cmpVersion orders dotted versions numerically", () => {
  assert.equal(cmpVersion("0.1.1", "0.1.1"), 0);
  assert.equal(cmpVersion("0.1.10", "0.1.9"), 1);
  assert.equal(cmpVersion("0.1", "0.1.0"), 0);
  assert.equal(cmpVersion("1.0.0", "0.9.9"), 1);
  assert.equal(cmpVersion("0.2.0", "0.2.1"), -1);
});

test("stale local maps to upgrade path", () => {
  const c = compatOf("0.0.1", true);
  assert.equal(c?.kind, "stale-local");
});

test("stale remote maps to warning", () => {
  const c = compatOf("0.0.1", false);
  assert.equal(c?.kind, "stale-remote");
});

test("current version is clean", () => {
  assert.equal(compatOf(MIN_RELAY, true), null);
  assert.equal(compatOf("9.9.9", false), null);
});

test("missing version is unknown, not a blocker", () => {
  assert.equal(compatOf(null, true)?.kind, "unknown");
  assert.equal(compatOf(undefined, false)?.kind, "unknown");
});

test("0.1.0 or a missing /v1 route is an incompatible relay", () => {
  const old = incompatibleRelayDetail("0.1.0", 404);
  assert.match(old || "", /incompatible relay 0\.1\.0/);
  assert.match(old || "", /HTTP 404/);
  assert.match(old || "", /agents-relay 0\.2/);
  const missing = incompatibleRelayDetail(null, 501);
  assert.match(missing || "", /incompatible relay unknown/);
  assert.match(missing || "", /HTTP 501/);
  assert.match(incompatibleRelayDetail("0.1.0", 200) || "", /incompatible relay 0\.1\.0/);
  assert.equal(incompatibleRelayDetail("0.2.0", 200), null);
  assert.equal(incompatibleRelayDetail("0.2.0", 401), null);
  assert.equal(incompatibleRelayDetail(null, 200), null);
  assert.equal(incompatibleRelayDetail(undefined, undefined), null);
});
