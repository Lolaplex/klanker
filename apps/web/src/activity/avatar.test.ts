import "./../testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { ACTIVITY_STATES, type ActivityState } from "./types.ts";
import { activityLabel } from "./copy.ts";
import { proceduralManifest } from "./traits.ts";
import { MARK_CELLS } from "./pose.ts";
import { PersonaAvatar } from "../components/PersonaAvatar.tsx";
import { ActivityDot } from "../components/ActivityDot.tsx";

function markup(state: ActivityState, personaId = "default", personaName = "Nova"): string {
  return renderToStaticMarkup(
    React.createElement(PersonaAvatar, {
      personaId,
      personaName,
      state,
      size: 64,
      slot: "orb",
      manifest: proceduralManifest(personaId, personaName),
    }),
  );
}

describe("procedural avatar", () => {
  it("draws the cube, the mark, and one label per state", () => {
    for (const state of ACTIVITY_STATES) {
      const html = markup(state);
      assert.ok(html.includes(`data-state="${state}"`), state);
      assert.ok(html.includes('data-avatar-slot="orb"'), state);
      assert.ok(html.includes('data-renderer="procedural"'), state);
      assert.ok(html.includes('data-draw="procedural"'), state);
      assert.ok(html.includes('data-manifest-type="persona-animation/v1"'), state);
      assert.ok(html.includes('data-base="cube"'), state);
      assert.ok(html.includes(`aria-label="${activityLabel(state)}"`), state);
      assert.equal(html.split('data-face="').length - 1, 3, state);
      assert.equal(html.split('data-mark-cell="true"').length - 1, MARK_CELLS.length, state);
    }
  });

  it("varies the hue from the persona id and keeps the renderer seam", () => {
    const nova = markup("idle", "default", "Nova");
    const rex = markup("idle", "rex", "Rex");
    const novaHue = /data-hue="(\d+)"/.exec(nova)?.[1];
    const rexHue = /data-hue="(\d+)"/.exec(rex)?.[1];
    assert.ok(novaHue && rexHue);
    assert.notEqual(novaHue, rexHue);
    const sheet = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        personaId: "default",
        personaName: "Nova",
        state: "idle",
        manifest: { type: "persona-animation/v1", renderer: "sprite", sprite: { src: "later", cols: 4, rows: 4 } },
      }),
    );
    assert.ok(sheet.includes('data-renderer="sprite"'));
    assert.ok(sheet.includes('data-draw="procedural"'));
    assert.ok(sheet.includes('data-base="cube"'));
  });

  it("uses a distinct still frame for tool, stream, wait, done, error, and incompatible", () => {
    const tool = markup("tool-running");
    const stream = markup("streaming");
    const wait = markup("waiting-for-user");
    const done = markup("done");
    const error = markup("error");
    const amber = markup("incompatible");
    const offline = markup("offline");
    assert.ok(tool.includes('data-facet="true"'));
    assert.ok(tool.includes('opacity="1"'));
    assert.ok(stream.includes('data-shimmer="true"'));
    assert.ok(stream.includes('opacity="0.55"'));
    assert.ok(wait.includes("-2.40"));
    assert.ok(done.includes('opacity="0.82"'));
    assert.match(error, /hsla\(0 /);
    assert.match(amber, /hsla\(3[268] |hsla\(4[02] /);
    assert.ok(offline.includes('data-motion="static"'));
    assert.match(offline, /hsla\(0 0%/);
  });

  it("does not schedule a frame for reduced motion, offline, or an off-screen mark", async () => {
    const frames: Array<(t: number) => void> = [];
    const orig = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }) as typeof requestAnimationFrame;
    let hit = false;
    class IO {
      cb: (entries: Array<{ isIntersecting: boolean }>) => void;
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        this.cb = cb;
      }
      observe() {
        this.cb([{ isIntersecting: hit }]);
      }
      unobserve() {}
      disconnect() {}
    }
    const prevIO = globalThis.IntersectionObserver;
    Object.defineProperty(globalThis, "IntersectionObserver", { value: IO, configurable: true });
    const setReduced = (reduced: boolean) => {
      window.matchMedia = ((query: string) => ({
        matches: reduced && query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
    };
    const mount = async (state: ActivityState) => {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      await act(async () => {
        root.render(React.createElement(PersonaAvatar, { personaId: "default", personaName: "Nova", state, size: 32 }));
      });
      return {
        html: () => host.innerHTML,
        unmount: () => {
          act(() => root.unmount());
          host.remove();
        },
      };
    };

    setReduced(true);
    hit = true;
    const reduced = await mount("thinking");
    assert.equal(frames.length, 0, "reduced motion must not schedule a frame");
    assert.ok(reduced.html().includes('data-motion="static"'));
    reduced.unmount();

    setReduced(false);
    hit = false;
    const off = await mount("idle");
    assert.equal(frames.length, 0, "an off-screen idle mark must not schedule a frame");
    assert.ok(off.html().includes('data-motion="paused"'));
    off.unmount();

    hit = true;
    const grey = await mount("offline");
    assert.equal(frames.length, 0, "offline stays still even on screen");
    assert.ok(grey.html().includes('data-motion="static"'));
    grey.unmount();

    const live = await mount("thinking");
    assert.ok(frames.length > 0, "a visible thinking mark schedules a frame");
    assert.ok(live.html().includes('data-motion="live"'));
    live.unmount();

    globalThis.requestAnimationFrame = orig;
    Object.defineProperty(globalThis, "IntersectionObserver", { value: prevIO, configurable: true });
  });
});

describe("session dot", () => {
  it("uses the same sentence as the avatar and does not draw the cube", () => {
    const html = renderToStaticMarkup(React.createElement(ActivityDot, { state: "tool-running" }));
    assert.ok(html.includes('data-activity-dot="tool-running"'));
    assert.ok(html.includes(`aria-label="${activityLabel("tool-running")}"`));
    assert.ok(html.includes(`title="${activityLabel("tool-running")}"`));
    assert.equal(html.includes("<svg"), false);
  });
});
