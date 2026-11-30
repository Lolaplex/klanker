import "./../testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ACTIVITY_STATES, POLYGON_SHAPES, type ActivityState } from "./types.ts";
import { activityLabel } from "./copy.ts";
import { AVATAR_BYTE_LIMIT, blocksManifest, parseLook, parsePicture, pictureFromBytes, rollLook, stackMoves, type BlockLook } from "./appearance.ts";
import { MARK_CATALOG, visualFor } from "./mood.ts";
import { markPaths, markPlace } from "./marks.tsx";
import { nextSpriteFrame, spriteFrames, spriteOrigin } from "./sprite.ts";
import { PersonaAvatar } from "../components/PersonaAvatar.tsx";
import { ActivityDot } from "../components/ActivityDot.tsx";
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

  it("draws base, then eyes, then a mark that leaves the box", () => {
    const plates = [
      { draw: "blocks", base: "polygon", manifest: blocksManifest(LOOK) },
      {
        draw: "image",
        base: "image",
        manifest: { type: "persona-animation/v1" as const, renderer: "image" as const, image: { src: "data:image/png;base64,aa" } },
      },
      {
        draw: "sprite",
        base: "sprite",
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
        const name = `${plate.draw} ${size}`;
        assert.ok(open.includes('data-avatar-box="true"'), name);
        assert.ok(open.includes(`data-base="${plate.base}"`), name);
        assert.ok(open.includes('data-overlay="dots"'), name);
        assert.equal(open.includes("mask-image"), false, name);
        assert.equal(html.includes("data-mark-mask"), false, name);
        assert.equal(html.includes("clip-path"), false, name);
        assert.match(open, new RegExp(`width:${size}px`), name);
        assert.match(open, new RegExp(`height:${size}px`), name);
        assert.equal(open.includes("overflow-hidden"), false, name);
        assert.ok(open.includes("overflow-visible"), name);
        const baseAt = html.indexOf('data-layer="base"');
        const eyesAt = html.indexOf('data-layer="eyes"');
        const marksAt = html.indexOf('data-layer="marks"');
        assert.ok(baseAt >= 0 && marksAt > baseAt, name);
        if (plate.draw === "blocks") assert.ok(eyesAt > baseAt && marksAt > eyesAt, name);
        else assert.equal(eyesAt, -1, name);
        const x = Number(/data-mark-x="([^"]+)"/.exec(html)?.[1]);
        const y = Number(/data-mark-y="([^"]+)"/.exec(html)?.[1]);
        const s = Number(/data-mark-size="([^"]+)"/.exec(html)?.[1]);
        assert.ok(y < 0, name);
        assert.ok(x + s > 1, name);
        assert.ok(s >= 0.48, name);
        assert.ok(html.includes(`data-draw="${plate.draw}"`), name);
        if (plate.draw !== "blocks") {
          assert.ok(html.includes('data-inset="true"'), name);
          assert.ok(html.includes("background-color:transparent"), name);
          assert.equal(html.includes("bg-current"), false, name);
        }
      }
    }
    const dot = renderToStaticMarkup(React.createElement(ActivityDot, { state: "thinking" }));
    assert.equal(dot.includes("data-overlay"), false);
    assert.equal(dot.includes("mask-image"), false);
    assert.ok(dot.includes("h-1.5"));
    assert.ok(dot.includes("w-1.5"));
  });

  it("turns stack motion off when a sprite sheet says so", () => {
    const off = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        state: "error",
        look: LOOK,
        animate: true,
        manifest: {
          type: "persona-animation/v1",
          renderer: "sprite",
          sprite: { src: "sheet", cols: 4, rows: 1, motion: false },
          layers: { base: "sprite", eyes: false, marks: true, motion: false },
        },
      }),
    );
    assert.ok(off.includes('data-motion="off"'));
    assert.equal(off.includes("motion-shake"), false);
    assert.equal(off.includes("motion-bob"), false);
    assert.equal(off.includes("motion-hop"), false);
    assert.equal(off.includes('data-layer="eyes"'), false);
    assert.ok(off.includes('data-overlay="anger"'));
    const on = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        state: "error",
        look: LOOK,
        animate: true,
        manifest: { type: "persona-animation/v1", renderer: "sprite", sprite: { src: "sheet", cols: 4, rows: 1 } },
      }),
    );
    assert.ok(on.includes("motion-shake"));
    assert.ok(on.includes('data-fps="8"'));
    assert.ok(on.includes('data-frames="4"'));
    assert.ok(on.includes('data-frame="0"'));
    assert.equal(spriteFrames(4, 1), 4);
    assert.equal(spriteFrames(4, 1, 3), 3);
    assert.ok(Math.abs(spriteOrigin(1, 4, 1).x - 100 / 3) < 0.001);
    assert.equal(spriteOrigin(0, 4, 1).x, 0);
    assert.equal(nextSpriteFrame(3, 4), 0);
    const played = parsePicture({
      renderer: "sprite",
      mime: "image/png",
      data: "aa",
      cols: 4,
      rows: 1,
      motion: false,
      fps: 6,
      frames: 4,
    });
    assert.equal(played?.motion, false);
    assert.equal(played?.fps, 6);
    assert.equal(played?.frames, 4);
    assert.equal(
      stackMoves({ type: "persona-animation/v1", renderer: "sprite", sprite: { src: "sheet", cols: 4, rows: 1, motion: false } }),
      false,
    );
    assert.equal(stackMoves(blocksManifest(LOOK)), true);
  });

  it("places eyes on each polygon and keeps a chosen shape", () => {
    for (const shape of POLYGON_SHAPES) {
      const html = markup("thinking", { ...LOOK, shape });
      assert.ok(html.includes(`data-shape="${shape}"`), shape);
      assert.ok(html.includes('data-layer="eyes"'), shape);
      assert.ok(html.includes('data-eye-style="oval"'), shape);
      assert.ok(html.includes('data-block="true"'), shape);
      assert.ok(html.includes('data-base="polygon"'), shape);
      assert.ok(html.includes("A"), shape);
      const place = markPlace(shape, 48);
      assert.ok(place.y < 0, shape);
      assert.ok(place.s >= 0.48, shape);
    }
    const asleep = markup("idle", LOOK, { quiet: true });
    assert.ok(asleep.includes('data-eye-style="shut"'));
    const happy = markup("done");
    assert.ok(happy.includes('data-eye-style="smile"'));
    const rolled = rollLook(() => 0.42);
    assert.ok(POLYGON_SHAPES.includes(rolled.shape ?? "square"));
    assert.equal(parseLook(JSON.parse(JSON.stringify(rolled)))?.shape, rolled.shape);
    assert.equal(parseLook({ seed: 4, hue: 20, eye: 1 })?.shape, "square");
    const manifest = blocksManifest({ seed: 4, hue: 20, eye: 1, shape: "star" });
    assert.equal(manifest.layers?.base, "polygon");
    assert.equal(manifest.layers?.shape, "star");
    assert.equal(manifest.layers?.eyes, true);
    assert.equal(manifest.layers?.marks, true);
    assert.equal(manifest.layers?.motion, true);
  });

  it("keeps a drawing for every mark, and maps the states", () => {
    for (const mark of MARK_CATALOG) {
      if (mark === "none") assert.equal(markPaths(mark), "");
      else assert.ok(markPaths(mark).length > 8, mark);
    }
    assert.equal(visualFor("idle", true).mark, "sleep");
    assert.equal(visualFor("thinking").mark, "dots");
    assert.equal(visualFor("waiting-for-user").mark, "bang");
    assert.equal(visualFor("done").mark, "sparkle");
    assert.equal(visualFor("error").mark, "anger");
    assert.equal(visualFor("incompatible").mark, "sweat");
    assert.equal(visualFor("tool-running").mark, "none");
    assert.equal(visualFor("streaming").mark, "none");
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
