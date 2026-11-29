import "./../testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ACTIVITY_STATES, type ActivityState } from "./types.ts";
import { activityLabel } from "./copy.ts";
import { AVATAR_BYTE_LIMIT, blocksManifest, pictureFromBytes, type BlockLook } from "./appearance.ts";
import { visualFor } from "./mood.ts";
import { PersonaAvatar } from "../components/PersonaAvatar.tsx";
import { ActivityDot } from "../components/ActivityDot.tsx";
import { MARK_FRAME, markMaskImage, markMaskSvg } from "./markMask.ts";
import { MARK_CELLS } from "../klanker/geometry.ts";
import { INTRO_DURATION, INTRO_TILE_IDS, sampleIntro } from "../klanker/intro.ts";
import { BlockEngine } from "../klanker/behavior.ts";
import { markLaunchPlayed, shouldPlayLaunch, type LaunchStore } from "../components/KlankerIntro.tsx";

const LOOK: BlockLook = { seed: 7, hue: 200, eye: 1.05 };

function markup(state: ActivityState, look: BlockLook = LOOK, extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    React.createElement(PersonaAvatar, {
      state,
      look,
      size: 64,
      slot: "orb",
      manifest: blocksManifest(look),
      animate: false,
      ...extra,
    }),
  );
}

describe("block avatar", () => {
  it("draws one block and one label per state", () => {
    for (const state of ACTIVITY_STATES) {
      const html = markup(state);
      const visual = visualFor(state, false);
      assert.ok(html.includes(`data-state="${state}"`), state);
      assert.ok(html.includes('data-avatar-slot="orb"'), state);
      assert.ok(html.includes('data-renderer="blocks"'), state);
      assert.ok(html.includes('data-draw="blocks"'), state);
      assert.ok(html.includes('data-manifest-type="persona-animation/v1"'), state);
      assert.ok(html.includes(`data-mood="${visual.mood}"`), state);
      assert.ok(html.includes(`aria-label="${activityLabel(state)}"`), state);
      assert.ok(html.includes('data-block="true"'), state);
      if (visual.mark === "none") assert.equal(html.includes("data-overlay"), false, state);
      else assert.ok(html.includes(`data-overlay="${visual.mark}"`), state);
    }
  });

  it("uses the saved hue, and a rename is not an input", () => {
    const html = markup("idle", { seed: 3, hue: 12, eye: 1 });
    assert.ok(html.includes('data-hue="12"'));
    assert.ok(html.includes('data-seed="3"'));
    assert.ok(html.includes("hsl(12"));
  });

  it("keeps a sprite or an image on the seam and does not draw the block for an image", () => {
    const image = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        state: "error",
        look: LOOK,
        animate: true,
        manifest: { type: "persona-animation/v1", renderer: "image", image: { src: "" } },
      }),
    );
    assert.ok(image.includes('data-renderer="image"'));
    assert.ok(image.includes('data-draw="image"'));
    assert.ok(image.includes('data-plate="image"'));
    assert.equal(image.includes('data-block="true"'), false);
    assert.ok(image.includes('data-overlay="anger"'));
    assert.ok(image.includes("motion-shake"));
    const sheet = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        state: "idle",
        look: LOOK,
        animate: false,
        manifest: { type: "persona-animation/v1", renderer: "sprite", sprite: { src: "later", cols: 4, rows: 4 } },
      }),
    );
    assert.ok(sheet.includes('data-renderer="sprite"'));
    assert.ok(sheet.includes('data-draw="sprite"'));
    assert.equal(sheet.includes('data-block="true"'), false);
  });

  it("sleeps after a long quiet idle and shows the sleep mark", () => {
    const html = markup("idle", LOOK, { quiet: true });
    assert.ok(html.includes('data-mood="sleeping"'));
    assert.ok(html.includes('data-overlay="sleep"'));
  });

  it("cuts the mark out of the square for every renderer", () => {
    assert.ok(MARK_FRAME.x >= 0 && MARK_FRAME.y >= 0);
    assert.ok(MARK_FRAME.x + MARK_FRAME.size <= 1);
    assert.ok(MARK_FRAME.y + MARK_FRAME.size <= 1);
    assert.ok(MARK_FRAME.x >= 0.35 && MARK_FRAME.y < 0.25, "the cutout sits in the top-right");
    const svg = markMaskSvg("dots");
    assert.ok(svg && svg.includes('fill-rule="evenodd"'));
    assert.equal(markMaskImage("none"), null);
    const plates = [
      { draw: "blocks", manifest: blocksManifest(LOOK) },
      {
        draw: "image",
        manifest: { type: "persona-animation/v1" as const, renderer: "image" as const, image: { src: "data:image/png;base64,aa" } },
      },
      {
        draw: "sprite",
        manifest: {
          type: "persona-animation/v1" as const,
          renderer: "sprite" as const,
          sprite: { src: "sheet", cols: 2, rows: 2 },
        },
      },
    ];
    for (const size of [14, 16, 28, 48, 96]) {
      for (const plate of plates) {
        const html = markup("thinking", LOOK, { size, quiet: false, manifest: plate.manifest });
        const open = html.slice(0, html.indexOf(">"));
        assert.ok(open.includes('data-avatar-box="true"'), `${plate.draw} ${size}`);
        assert.ok(open.includes('data-mark-mask="dots"'), `${plate.draw} ${size}`);
        assert.ok(open.includes('data-overlay="dots"'), `${plate.draw} ${size}`);
        assert.ok(open.includes("mask-image:url("), `${plate.draw} ${size}`);
        assert.match(open, new RegExp(`width:${size}px`), `${plate.draw} ${size}`);
        assert.match(open, new RegExp(`height:${size}px`), `${plate.draw} ${size}`);
        assert.ok(open.includes("overflow-hidden"), `${plate.draw} ${size}`);
        assert.equal(html.includes('class="pointer-events-none absolute"'), false, `${plate.draw} ${size}`);
        assert.ok(html.includes(`data-draw="${plate.draw}"`), `${plate.draw} ${size}`);
      }
    }
    const dot = renderToStaticMarkup(React.createElement(ActivityDot, { state: "thinking" }));
    assert.equal(dot.includes("data-overlay"), false);
    assert.equal(dot.includes("mask-image"), false);
    assert.ok(dot.includes("h-1.5"));
    assert.ok(dot.includes("w-1.5"));
  });

  it("rejects a file that is not a small image", () => {
    const png = Uint8Array.from(atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    ), (c) => c.charCodeAt(0));
    const picture = pictureFromBytes(png, "image/png", "image");
    assert.equal(picture.renderer, "image");
    assert.throws(() => pictureFromBytes(png, "text/plain", "image"), /PNG, JPEG, WebP, or GIF/);
    const huge = new Uint8Array(AVATAR_BYTE_LIMIT + 1);
    huge.set(png);
    assert.throws(() => pictureFromBytes(huge, "image/png", "image"), /512 KB/);
  });

  it("plays surprise once for a wait, and shake for an error", () => {
    const wait = visualFor("waiting-for-user");
    const error = visualFor("error");
    assert.equal(wait.action, "surprise");
    assert.equal(error.action, "shake");
    const engine = new BlockEngine("idle", 1);
    engine.setMood("alert", 0, false);
    assert.equal(engine.busy, false);
    engine.play(["shake"]);
    assert.equal(engine.busy, true);
  });
});

describe("session dot", () => {
  it("uses the same sentence as the avatar and does not draw the block", () => {
    const html = renderToStaticMarkup(React.createElement(ActivityDot, { state: "thinking" }));
    assert.ok(html.includes('data-activity-dot="thinking"'));
    assert.ok(html.includes(`aria-label="${activityLabel("thinking")}"`));
    assert.equal(html.includes("data-block"), false);
  });
});

describe("launch timeline", () => {
  it("starts as one solid block and ends as the full mark", () => {
    const start = sampleIntro(0);
    assert.equal(start.tiles.length, 1);
    assert.equal(start.tiles[0].id, "0,0");
    const end = sampleIntro(INTRO_DURATION);
    assert.equal(end.tiles.length, INTRO_TILE_IDS.length);
    assert.equal(MARK_CELLS.length, 10);
    const engine = new BlockEngine("sleeping", 1);
    engine.setMood("idle", 0);
    assert.equal(engine.mood, "idle");
    assert.equal(engine.busy, true);
  });

  it("plays once, then stays off on a later start", () => {
    const saved = new Map<string, string>();
    const store: LaunchStore = {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => {
        saved.set(key, value);
      },
    };
    assert.equal(shouldPlayLaunch(store), true);
    markLaunchPlayed(store);
    assert.equal(shouldPlayLaunch(store), false);
    assert.equal(shouldPlayLaunch(null), false);
  });
});
