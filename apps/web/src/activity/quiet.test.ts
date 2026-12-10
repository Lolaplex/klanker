import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { idleQuiet, resetIdleQuietForTests } from "./quiet.ts";
import { QUIET_SLEEP_MS } from "./mood.ts";
import { activityKey, resetActivityForTests } from "./registry.ts";
import { ActivityProvider, type ActivityEnv } from "./context.tsx";
import { PersonaActivityAvatar } from "../components/PersonaActivityAvatar.tsx";

const ENV: ActivityEnv = { link: "online", liveKeys: new Set(), notices: {}, approvals: [] };
const KEY = activityKey("alpha", "nova", "s1");

function Avatar() {
  return React.createElement(
    ActivityProvider,
    { value: ENV },
    React.createElement(PersonaActivityAvatar, {
      workspace: "alpha",
      personaId: "nova",
      personaName: "Nova",
      session: "s1",
      size: 32,
      slot: "sidebar",
    }),
  );
}

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(Avatar));
  });
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

afterEach(() => {
  resetActivityForTests();
  resetIdleQuietForTests();
});

describe("idleQuiet", () => {
  it("stays awake inside the quiet window, sleeps past it, resets on busy", () => {
    const t0 = 1_000_000;
    assert.deepEqual(idleQuiet(KEY, true, t0), { quiet: false, waitMs: QUIET_SLEEP_MS });
    assert.equal(idleQuiet(KEY, true, t0 + QUIET_SLEEP_MS - 1).quiet, false);
    assert.equal(idleQuiet(KEY, true, t0 + QUIET_SLEEP_MS).quiet, true);
    idleQuiet(KEY, false, t0 + QUIET_SLEEP_MS + 1);
    assert.equal(idleQuiet(KEY, true, t0 + QUIET_SLEEP_MS + 2).quiet, false);
  });
});

describe("PersonaActivityAvatar quiet clock", () => {
  it("remount joins the machine's sleep instead of restarting the bob", async () => {
    // A session that has been idle past the quiet window renders asleep on a
    // fresh mount — the row bobbed awake for 45s per remount before.
    idleQuiet(KEY, true, Date.now() - QUIET_SLEEP_MS - 1_000);
    const first = await mount();
    try {
      assert.ok(first.host.innerHTML.includes('data-mood="sleeping"'));
      assert.ok(first.host.innerHTML.includes('data-mark="sleep"'));
    } finally {
      first.unmount();
    }
    const second = await mount();
    try {
      assert.ok(second.host.innerHTML.includes('data-mood="sleeping"'));
      assert.ok(second.host.innerHTML.includes('data-mark="sleep"'));
      assert.equal(second.host.innerHTML.includes("motion-bob"), false);
    } finally {
      second.unmount();
    }
  });

  it("starts awake inside the quiet window", async () => {
    const view = await mount();
    try {
      assert.ok(view.host.innerHTML.includes('data-mood="idle"'));
      assert.equal(view.host.innerHTML.includes('data-mark="sleep"'), false);
    } finally {
      view.unmount();
    }
  });
});
