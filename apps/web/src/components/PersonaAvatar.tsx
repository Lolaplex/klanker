import React, { useEffect, useRef, useState } from "react";
import { activityLabel } from "../activity/copy.ts";
import { blocksManifest, drawnRenderer, resolveBody, stackMoves, type BlockLook } from "../activity/appearance.ts";
import { QUIET_SLEEP_MS, visualFor, type OverlayMark } from "../activity/mood.ts";
import { MarkGlyph, markPlace } from "../activity/marks.tsx";
import { prefersReducedMotion } from "../klanker/ticker.ts";
import { ANIMATION_MANIFEST_TYPE, type ActivityState, type AnimationManifest } from "../activity/types.ts";
import { PolygonFace } from "./PolygonFace.tsx";
import { PicturePlate } from "./PicturePlate.tsx";
import type { BlockHandle } from "../klanker/types.ts";

/**
 * One persona in a 1:1 box.
 *
 * The base is a polygon, a still image, or a sprite sheet. Eyes sit on a
 * polygon only. Asleep uses a flat arc. Happy uses an upward arc. A
 * squeezed shut turns the left eye into `>` and the right eye into `<`.
 * A picture keeps that pose as a mark above the body. The body box stays 1:1.
 *
 * A hop, a bob, or a shake moves the mark with the body. The mark does not
 * take the squash. Each mark plays its own loop. A sprite sheet can set
 * `motion: false` when its frames already animate the state. The mark loop
 * still plays. The look is chosen and saved.
 * The name is not an input.
 */

export interface PersonaAvatarProps {
  state: ActivityState;
  look: BlockLook;
  size?: number;
  slot?: "orb" | "header" | "thinking" | "sidebar";
  manifest?: AnimationManifest;
  label?: string;
  /** Force the long-idle sleep pose. The live view uses a timer. */
  quiet?: boolean;
  allowSleep?: boolean;
  animate?: boolean;
  /** Draw this mark instead of the one the state maps to. The gallery uses it. */
  mark?: OverlayMark;
}

function plateMotion(state: ActivityState, quiet: boolean): "bob" | "shake" | "hop" | "dim" | "still" {
  if (state === "offline") return "dim";
  if (state === "error") return "shake";
  if (state === "done") return "hop";
  if (state === "idle" && quiet) return "still";
  if (state === "connecting") return "still";
  return "bob";
}

export const PersonaAvatar: React.FC<PersonaAvatarProps> = React.memo(function PersonaAvatar({
  state,
  look,
  size = 64,
  slot,
  manifest,
  label,
  quiet,
  allowSleep = true,
  animate = true,
  mark: markOverride,
}) {
  const [asleep, setAsleep] = useState(false);
  const handle = useRef<BlockHandle>(null);
  const visual = visualFor(state, allowSleep && (quiet ?? (state === "idle" && asleep)));
  const mark = markOverride ?? visual.mark;
  const draw = drawnRenderer(manifest);
  const eyesCarry = draw === "blocks" && mark === "closed";
  const body = resolveBody(look, manifest);
  const text = label || activityLabel(state);
  const ink = "var(--ink-primary)";
  const moves = stackMoves(manifest);
  const place = markPlace(draw === "blocks" ? "polygon" : draw, size);
  const cue = state === "idle" && visual.mood === "sleeping" ? "asleep" : state;

  useEffect(() => {
    if (!allowSleep || quiet !== undefined || state !== "idle") {
      setAsleep(false);
      return;
    }
    const id = window.setTimeout(() => setAsleep(true), QUIET_SLEEP_MS);
    return () => window.clearTimeout(id);
  }, [state, quiet, allowSleep]);

  useEffect(() => {
    if (!animate || !moves) return;
    const block = handle.current;
    if (!block) return;
    block.clear();
    if (visual.action) void block.play(visual.action);
  }, [state, visual.action, visual.mood, animate, moves]);

  const motion = plateMotion(state, visual.mood === "sleeping");
  const motionClass =
    moves && animate && draw !== "blocks"
      ? motion === "bob"
        ? "motion-bob"
        : motion === "shake"
          ? "motion-shake"
          : motion === "hop"
            ? "motion-hop"
            : ""
      : "";
  const picture = draw === "image" ? manifest?.image?.src : draw === "sprite" ? manifest?.sprite?.src : "";

  return (
    <span
      role="img"
      aria-label={text}
      data-state={state}
      data-avatar-slot={slot}
      data-avatar-box="true"
      data-renderer={manifest?.renderer ?? "blocks"}
      data-draw={draw}
      data-base={draw === "blocks" ? "polygon" : draw}
      data-manifest-type={manifest?.type ?? ANIMATION_MANIFEST_TYPE}
      data-mood={visual.mood}
      data-mark={mark}
      data-hue={look.hue}
      data-seed={look.seed}
      data-n={draw === "blocks" ? body.n : undefined}
      data-round={draw === "blocks" ? body.round : undefined}
      data-motion={!moves ? "off" : animate ? motion : "still"}
      {...(!eyesCarry && mark !== "none" ? { "data-overlay": mark } : {})}
      className="relative inline-block shrink-0 overflow-visible"
      style={{ width: size, height: size, color: ink, overflow: "visible" }}
    >
      <span
        data-stack="true"
        className={`block h-full w-full ${motionClass}`}
        style={{ position: "relative", overflow: "visible", opacity: motion === "dim" && draw !== "blocks" ? 0.4 : 1 }}
      >
        {draw === "blocks" ? (
          <PolygonFace
            ref={handle}
            body={body}
            size={size}
            mood={visual.mood}
            seed={look.seed}
            eye={look.eye}
            animate={animate && moves}
            entryActions={false}
            mark={mark}
            place={place}
          />
        ) : (
          <>
            <span data-clip="true" className="absolute inset-0 block overflow-hidden">
              <PicturePlate
                kind={draw}
                src={picture || ""}
                cols={manifest?.sprite?.cols}
                rows={manifest?.sprite?.rows}
                frames={manifest?.sprite?.frames}
                fps={manifest?.sprite?.fps}
                tracks={manifest?.sprite?.tracks}
                cue={cue}
                animate={animate}
              />
            </span>
            {mark !== "none" ? (
              <svg
                data-layer="marks"
                data-mark-x={place.x.toFixed(3)}
                data-mark-y={place.y.toFixed(3)}
                data-mark-size={place.s.toFixed(3)}
                viewBox="0 0 24 24"
                aria-hidden="true"
                style={{
                  position: "absolute",
                  left: place.x * size,
                  top: place.y * size,
                  width: place.s * size,
                  height: place.s * size,
                  overflow: "visible",
                }}
              >
                <MarkGlyph mark={mark} animate={animate && !prefersReducedMotion()} />
              </svg>
            ) : null}
          </>
        )}
      </span>
    </span>
  );
});

export function avatarManifest(look: BlockLook): AnimationManifest {
  return blocksManifest(look);
}
