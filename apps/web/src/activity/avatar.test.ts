import "./../testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ACTIVITY_STATES, type ActivityState } from "./types.ts";
import { BODY_PRESETS, DEFAULT_BODY, drawBody } from "./body.ts";
import { activityLabel } from "./copy.ts";
import { AVATAR_BYTE_LIMIT, blocksManifest, parseLook, parsePicture, pictureFromBytes, rollLook, stackMoves, type BlockLook } from "./appearance.ts";
import { MARK_CATALOG, visualFor } from "./mood.ts";
import { markMotion, markPaths, markPlace } from "./marks.tsx";
import { nextSpriteFrame, resolveTrack, spriteCell, spriteFrames, spriteOrigin } from "./sprite.ts";
import { PersonaAvatar } from "../components/PersonaAvatar.tsx";
import { ActivityDot } from "../components/ActivityDot.tsx";
import { MARK_CELLS } from "../klanker/geometry.ts";
import { INTRO_DURATION, INTRO_TILE_IDS, sampleIntro } from "../klanker/intro.ts";
import { BlockEngine, poseCarry, poseTransform } from "../klanker/behavior.ts";
import { LaunchOverlay, markLaunchPlayed, shouldPlayLaunch, type LaunchStore } from "../components/KlankerIntro.tsx";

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
      if (visual.mark === "none" || visual.mark === "closed") {
        assert.equal(html.includes("data-overlay"), false, state);
        if (visual.mark === "closed") {
          assert.ok(html.includes('data-eye-style="pinch"'), state);
          assert.equal(html.includes('data-layer="marks"'), false, state);
        }
      } else assert.ok(html.includes(`data-overlay="${visual.mark}"`), state);
    }
  });

  it("uses semantic inverted monochrome ink in both themes while keeping the saved hue as data", () => {
    const html = markup("idle", { seed: 3, hue: 12, eye: 1 });
    assert.ok(html.includes('data-hue="12"'));
    assert.ok(html.includes('data-seed="3"'));
    assert.ok(html.includes("color:var(--ink-primary)"));
    assert.ok(html.includes('fill="var(--bg-main)"'));
    assert.equal(html.includes("hsl("), false, "chromatic persona hue leaked into the body paint");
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

  it("allowSleep=false keeps idle awake without suppressing live states", () => {
    const idle = markup("idle", LOOK, { quiet: true, allowSleep: false });
    assert.ok(idle.includes('data-mood="idle"'));
    assert.equal(idle.includes('data-overlay="sleep"'), false);
    const thinking = markup("thinking", LOOK, { quiet: true, allowSleep: false });
    assert.ok(thinking.includes('data-mood="thinking"'));
    assert.ok(thinking.includes('data-overlay="dots"'));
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
    assert.ok(off.includes('data-mark-motion="throb"'));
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
    assert.ok(on.includes('data-row="0"'));
    const tracked = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        state: "error",
        look: LOOK,
        animate: false,
        manifest: {
          type: "persona-animation/v1",
          renderer: "sprite",
          sprite: {
            src: "sheet",
            cols: 4,
            rows: 7,
            tracks: { error: { row: 5, frames: 3, fps: 7 }, done: { row: 4, frames: 4, fps: 6 } },
          },
        },
      }),
    );
    assert.ok(tracked.includes('data-row="5"'));
    assert.ok(tracked.includes('data-frames="3"'));
    assert.ok(tracked.includes('data-fps="7"'));
    assert.equal(resolveTrack("idle", { error: { row: 5, frames: 3, fps: 7 } }, 4, 7).row, 0);
    assert.equal(spriteCell(1, 5, 4, 7).y, (5 / 6) * 100);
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

  it("places eyes on each preset and keeps a chosen body", () => {
    const width = (samples: { x: number }[]) => Math.max(...samples.map((p) => p.x)) - Math.min(...samples.map((p) => p.x));
    const square = drawBody(BODY_PRESETS.square).samples;
    const circle = drawBody(BODY_PRESETS.circle).samples;
    assert.ok(Math.abs(width(square) - width(circle)) < 0.02);
    const topSpan = (samples: { x: number; y: number }[]) => {
      const minY = Math.min(...samples.map((p) => p.y));
      const band = samples.filter((p) => p.y < minY + 0.04);
      return Math.max(...band.map((p) => p.x)) - Math.min(...band.map((p) => p.x));
    };
    assert.ok(topSpan(square) > topSpan(drawBody(BODY_PRESETS.star5).samples));
    for (const [name, body] of Object.entries(BODY_PRESETS)) {
      const html = markup("thinking", { ...LOOK, body });
      assert.ok(html.includes(`data-n="${body.n}"`), name);
      assert.ok(html.includes(`data-round="${body.round}"`), name);
      assert.ok(html.includes('data-layer="eyes"'), name);
      assert.ok(html.includes('data-eye-style="oval"'), name);
      assert.ok(html.includes('data-block="true"'), name);
      assert.ok(html.includes("A"), name);
      const place = markPlace("polygon", 48);
      assert.ok(place.y < 0, name);
      assert.ok(place.s >= 0.48, name);
    }
    const asleep = markup("idle", LOOK, { quiet: true });
    assert.ok(asleep.includes('data-eye-style="shut"'));
    const happy = markup("done");
    assert.ok(happy.includes('data-eye-style="smile"'));
    const rolled = rollLook(() => 0.42);
    assert.equal(parseLook(JSON.parse(JSON.stringify(rolled)))?.body?.n, rolled.body?.n);
    assert.equal(parseLook({ seed: 4, hue: 20, eye: 1, shape: "star" })?.body?.n, 5);
    assert.equal(parseLook({ seed: 4, hue: 20, eye: 1 })?.body?.round, DEFAULT_BODY.round);
    const manifest = blocksManifest({ seed: 4, hue: 20, eye: 1, body: BODY_PRESETS.star5 });
    assert.equal(manifest.layers?.base, "polygon");
    assert.equal(manifest.blocks?.body?.n, 5);
    assert.equal(manifest.layers?.eyes, true);
    assert.equal(manifest.layers?.marks, true);
    assert.equal(manifest.layers?.motion, true);
  });

  it("keeps a drawing for every mark, and maps the states", () => {
    for (const mark of MARK_CATALOG) {
      if (mark === "none") {
        assert.equal(markPaths(mark), "");
        assert.equal(markMotion(mark), "still");
      } else {
        assert.ok(markPaths(mark).length > 8, mark);
        assert.notEqual(markMotion(mark), "still", mark);
      }
    }
    const anger = markPaths("anger");
    assert.equal((anger.match(/Q/g) ?? []).length, 4);
    assert.equal(anger.includes("Z"), false);
    assert.equal(anger.includes("M12 3 L14.2"), false);
    const vein = markup("error");
    assert.ok(vein.includes('stroke="var(--danger)"'), "anger mark does not use the semantic danger token");
    assert.equal(vein.includes("#d23b32"), false, "hardcoded anger hue remains");
    const bodyPose = /data-body-pose="true" transform="([^"]+)"/.exec(vein)?.[1] ?? "";
    const carry = /data-mark-carry="true" transform="([^"]+)"/.exec(vein)?.[1] ?? "";
    assert.ok(bodyPose.includes("scale"), bodyPose);
    assert.equal(carry.includes("scale"), false);
    assert.match(carry, /^translate\(/);
    assert.ok(vein.includes('data-mark-motion="still"'));
    const live = renderToStaticMarkup(
      React.createElement(PersonaAvatar, { state: "error", look: LOOK, animate: true }),
    );
    assert.ok(live.includes('data-mark-motion="throb"'));
    const engine = new BlockEngine("happy", 1);
    engine.setMood("happy", 0, false);
    engine.play(["hop"]);
    engine.sample(0);
    const pose = engine.sample(0.27);
    assert.ok(Math.abs(pose.ty) > 0.01);
    assert.ok(Math.abs(pose.sy - 1) > 0.01);
    const carried = poseCarry(pose);
    const shaped = poseTransform(pose);
    assert.equal(carried.includes("scale"), false);
    assert.ok(shaped.includes("scale"));
    assert.ok(carried.includes(pose.ty.toFixed(4)));
    assert.equal(carried.includes("rotate"), false);
    assert.equal(visualFor("idle", true).mark, "sleep");
    assert.equal(visualFor("thinking").mark, "dots");
    assert.equal(visualFor("waiting-for-user").mark, "bang");
    assert.equal(visualFor("done").mark, "sparkle");
    assert.equal(visualFor("error").mark, "anger");
    assert.equal(visualFor("incompatible").mark, "sweat");
    assert.equal(visualFor("tool-running").mark, "closed");
    const squeezed = markup("tool-running");
    const left = /data-eye="l"[^>]*d="([^"]+)"/.exec(squeezed)?.[1] ?? "";
    const right = /data-eye="r"[^>]*d="([^"]+)"/.exec(squeezed)?.[1] ?? "";
    const points = (d: string) => [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((hit) => [Number(hit[1]), Number(hit[2])] as const);
    const leftPts = points(left);
    const rightPts = points(right);
    assert.equal(leftPts.length, 3);
    assert.equal(rightPts.length, 3);
    assert.ok(leftPts[1][0] > leftPts[0][0] && leftPts[1][0] > leftPts[2][0]);
    assert.ok(rightPts[1][0] < rightPts[0][0] && rightPts[1][0] < rightPts[2][0]);
    assert.ok(squeezed.includes('data-eye-style="pinch"'));
    assert.equal(squeezed.includes('data-layer="marks"'), false);
    const picture = renderToStaticMarkup(
      React.createElement(PersonaAvatar, {
        state: "tool-running",
        look: LOOK,
        animate: false,
        manifest: { type: "persona-animation/v1", renderer: "image", image: { src: "data:image/png;base64,aa" } },
      }),
    );
    assert.ok(picture.includes('data-overlay="closed"'));
    assert.ok(picture.includes('data-layer="marks"'));
    assert.equal(picture.includes("data-eye"), false);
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

  it("uses the semantic warning token for an incompatible relay", () => {
    const html = renderToStaticMarkup(React.createElement(ActivityDot, { state: "incompatible" }));
    assert.ok(html.includes("bg-warn"));
    assert.equal(html.includes("bg-amber-500"), false);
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

  it("renders the launch overlay on semantic main ink, never black-on-black light mode chrome", () => {
    const html = renderToStaticMarkup(React.createElement(LaunchOverlay, { onDone: () => {} }));
    assert.ok(html.includes("bg-main"));
    assert.ok(html.includes("text-ink-primary"));
    assert.equal(html.includes("bg-black"), false);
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

describe("server face notes", () => {
  it("an avatar-less observation never drops a picture already seen live", async () => {
    const { noteServerFace, currentFace, manifestFor } = await import("./appearance.ts");
    const ws = "merge-ws";
    const pid = "merge-persona";
    const look = { seed: 5, hue: 120, eye: 1.0 };
    const picture = { renderer: "image", mime: "image/png", data: "aGVsbG8=" };
    const withPic = noteServerFace(ws, pid, look, picture);
    assert.equal(withPic?.avatar?.renderer, "image");
    const stripped = noteServerFace(ws, pid, look, undefined);
    assert.equal(stripped?.avatar?.renderer, "image", "stripped row must not clobber");
    assert.equal(manifestFor(currentFace(ws, pid), look as never).renderer, "image");
    const swapped = noteServerFace(ws, pid, look, { renderer: "image", mime: "image/png", data: "d29ybGQ=" });
    assert.equal(swapped?.avatar?.data, "d29ybGQ=", "a real picture still replaces");
  });
});
