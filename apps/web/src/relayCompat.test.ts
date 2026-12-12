import { test } from "node:test";
import assert from "node:assert/strict";
import "./testing/domSetup.ts";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MIN_RELAY, cmpVersion, compatOf, incompatibleRelayDetail } from "./relayCompat.ts";
import { useRelayCompat } from "./hooks/useRelayCompat.ts";
import type { KlankerInstance } from "./types/klanker.ts";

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

// The one-shot "version unknown" hint must persist once claimed — a ref
// mutated during render made it paint for exactly one frame.
test("unknown-version hint stays attached to its instance, never re-fires", async () => {
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  try {
    const instA = {
      id: "a",
      kind: "local",
      name: "klanker-a",
      workspace: "",
      endpoint: { base_url: "http://127.0.0.1:8787" },
    } as unknown as KlankerInstance;
    const instB = { ...instA, id: "b", name: "klanker-b" } as unknown as KlankerInstance;
    const running = { [instA.id]: { state: "running" }, [instB.id]: { state: "running" } } as never;

    const Probe = ({ inst }: { inst: KlankerInstance }) => {
      const { note } = useRelayCompat({ activeInstance: inst, managedId: null, herd: running });
      return React.createElement("span", { "data-testid": "note" }, note ? note.compat.kind : "none");
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(React.createElement(Probe, { inst: instA })));
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      assert.match(host.innerHTML, /unknown/);
      // Force extra renders — the latch must not clear the note (regression:
      // it vanished on the next paint, flashing for ~1 frame).
      await act(async () => root.render(React.createElement(Probe, { inst: instA })));
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      assert.match(host.innerHTML, /unknown/);
      // A second instance never gets the hint.
      await act(async () => root.render(React.createElement(Probe, { inst: instB })));
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      assert.doesNotMatch(host.innerHTML, /unknown/);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  } finally {
    (globalThis as { fetch: unknown }).fetch = origFetch;
  }
});
