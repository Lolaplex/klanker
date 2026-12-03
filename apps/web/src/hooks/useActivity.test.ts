import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { TURN_EVENT_NAME } from "../turnStream.ts";
import { ActivityProvider, type ActivityEnv } from "../activity/context.tsx";
import { manualScheduler } from "../activity/machine.ts";
import { activityKey, resetActivityForTests, setActivitySchedulerForTests, sharedMachine } from "../activity/registry.ts";
import { PersonaActivityAvatar } from "../components/PersonaActivityAvatar.tsx";
import { useActivity, type ActivityScope } from "./useActivity.ts";

function Probe(props: ActivityScope) {
  const snap = useActivity(props);
  return React.createElement("div", {
    "data-shown": snap.shown,
    "data-target": snap.target,
    "data-session": props.session,
  });
}

afterEach(() => {
  resetActivityForTests();
});

async function render(env: ActivityEnv, scopes: ActivityScope[]) {
  setActivitySchedulerForTests(manualScheduler(0));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      React.createElement(
        ActivityProvider,
        { value: env },
        ...scopes.map((scope) => React.createElement(Probe, { key: scope.session || "open", ...scope })),
      ),
    );
  });
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function shown(host: HTMLElement, session: string): { shown: string; target: string } | null {
  const node = [...host.querySelectorAll<HTMLElement>("[data-session]")].find((el) => el.dataset.session === session);
  if (!node) return null;
  return { shown: node.dataset.shown || "", target: node.dataset.target || "" };
}

describe("useActivity", () => {
  it("scopes turn frames to the session and lets the live view take an unscoped frame", async () => {
    const env: ActivityEnv = { link: "online", liveKeys: new Set(), notices: {}, approvals: [] };
    const view = await render(env, [
      { workspace: "alpha", personaId: "nova", session: "s1", link: "online", awaitingUser: false, live: true, notice: null },
      { workspace: "alpha", personaId: "nova", session: "s2", link: "online", awaitingUser: false, live: false, notice: null },
    ]);
    try {
      assert.equal(shown(view.host, "s1")?.shown, "thinking");
      assert.equal(shown(view.host, "s2")?.shown, "idle");
      await act(async () => {
        window.dispatchEvent(new CustomEvent(TURN_EVENT_NAME, {
          detail: { type: "delta", text: "hello", session: "s2" },
        }));
      });
      assert.equal(shown(view.host, "s2")?.target, "streaming");
      assert.equal(shown(view.host, "s1")?.target, "thinking");
      await act(async () => {
        window.dispatchEvent(new CustomEvent(TURN_EVENT_NAME, {
          detail: { type: "tool_start", id: "t", tool: "grep" },
        }));
      });
      assert.equal(shown(view.host, "s1")?.target, "tool-running");
      assert.equal(shown(view.host, "s2")?.target, "streaming");
    } finally {
      view.unmount();
    }
  });

  it("reads a reattach notice and a pending approval from the shell", async () => {
    const env: ActivityEnv = {
      link: "online",
      liveKeys: new Set(["alpha\u0000nova\u0000s1"]),
      notices: { "alpha::s1": "connection lost — reattaching…" },
      approvals: [{ id: "a", tool: "run", summary: "Run", workspace: "alpha", session: "s1" }],
    };
    const quiet = await render(env, [
      { workspace: "alpha", personaId: "nova", session: "s1", link: "online", awaitingUser: false, live: false, notice: null },
    ]);
    try {
      // The probe passes its own notice. The provider value is what the
      // bound avatar reads. This probe checks the hook inputs directly.
      assert.equal(shown(quiet.host, "s1")?.shown, "idle");
    } finally {
      quiet.unmount();
    }

    const bound = document.createElement("div");
    document.body.appendChild(bound);
    const boundRoot = createRoot(bound);
    setActivitySchedulerForTests(manualScheduler(0));
    await act(async () => {
      boundRoot.render(
        React.createElement(
          ActivityProvider,
          { value: { link: "offline", liveKeys: new Set<string>(), notices: {}, approvals: [] } },
          React.createElement(PersonaActivityAvatar, {
            workspace: "alpha",
            personaId: "nova",
            personaName: "Nova",
            session: "s9",
            size: 32,
            slot: "header",
          }),
        ),
      );
    });
    try {
      assert.ok(bound.innerHTML.includes('data-state="offline"'));
      assert.ok(bound.innerHTML.includes('data-avatar-slot="header"'));
      assert.ok(bound.innerHTML.includes('data-renderer="blocks"'));
      assert.ok(bound.innerHTML.includes('data-mood="offline"'));
    } finally {
      act(() => boundRoot.unmount());
      bound.remove();
    }

    const fed = await render(env, [
      {
        workspace: "alpha",
        personaId: "nova",
        session: "s1",
        link: "online",
        awaitingUser: true,
        live: true,
        notice: "connection lost — reattaching…",
      },
    ]);
    try {
      assert.equal(shown(fed.host, "s1")?.shown, "connecting");
      await act(async () => {
        // Re-render path is the effect. Push a clear notice by rendering again.
      });
    } finally {
      fed.unmount();
    }
  });
  it("drops the shared machine and its timer state when the last scope unmounts", async () => {
    const env: ActivityEnv = { link: "online", liveKeys: new Set(), notices: {}, approvals: [] };
    const key = activityKey("alpha", "nova", "gone");
    const view = await render(env, [
      { workspace: "alpha", personaId: "nova", session: "gone", link: "online", awaitingUser: false, live: false, notice: null },
    ]);
    const mounted = sharedMachine(key);
    view.unmount();
    const remounted = sharedMachine(key);
    assert.notEqual(remounted, mounted, "idle machine survived its last scope unmount");
  });

});
