import React, { useEffect, useRef, useState } from "react";
import { activityLabel } from "../activity/copy.ts";
import { blocksManifest, drawnRenderer, polygonShape, stackMoves, type BlockLook } from "../activity/appearance.ts";
import { QUIET_SLEEP_MS, visualFor, type OverlayMark } from "../activity/mood.ts";
import { MarkGlyph, markPlace } from "../activity/marks.tsx";
import { ANIMATION_MANIFEST_TYPE, type ActivityState, type AnimationManifest } from "../activity/types.ts";
import { PolygonFace } from "./PolygonFace.tsx";
import type { BlockHandle } from "./Klanker.tsx";

/**
 * One persona in a 1:1 box.
 *
 * The base is a polygon, a still image, or a sprite sheet. Eyes sit on a
 * polygon only. The mood mark is drawn on the silhouette, with a halo in
 * the background colour. The mark is not cut out of the square. The box
 * does not grow.
 *
 * Motion moves the whole stack. A sprite sheet can set `motion: false`
 * when its frames already animate the state. The look is chosen and saved.
 * The name is not an input.
 */

export interface PersonaAvatarProps {
  state: ActivityState;
  look: BlockLook;
  size?: number;
  slot?: "orb" | "header" | "thinking";
  manifest?: AnimationManifest;
  label?: string;
  /** Force the long-idle sleep pose. The live view uses a timer. */
  quiet?: boolean;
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
  animate = true,
  mark: markOverride,
}) {
  const [asleep, setAsleep] = useState(false);
  const handle = useRef<BlockHandle>(null);
  const visual = visualFor(state, quiet ?? (state === "idle" && asleep));
  const mark = markOverride ?? visual.mark;
  const draw = drawnRenderer(manifest);
  const shape = polygonShape(look, manifest);
  const text = label || activityLabel(state);
  const ink = `hsl(${look.hue} 12% 92%)`;
  const moves = stackMoves(manifest);
  const place = markPlace(draw === "blocks" ? shape : draw, size);

  useEffect(() => {
    if (quiet !== undefined || state !== "idle") {
      setAsleep(false);
      return;
    }
    const id = window.setTimeout(() => setAsleep(true), QUIET_SLEEP_MS);
    return () => window.clearTimeout(id);
  }, [state, quiet]);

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
      data-shape={draw === "blocks" ? shape : undefined}
      data-motion={!moves ? "off" : animate ? motion : "still"}
      {...(mark !== "none" ? { "data-overlay": mark } : {})}
      className="relative inline-block shrink-0 overflow-hidden"
      style={{ width: size, height: size, color: ink }}
    >
      <span
        data-stack="true"
        className={`block h-full w-full ${motionClass}`}
        style={{ position: "relative", opacity: motion === "dim" && draw !== "blocks" ? 0.4 : 1 }}
      >
        {draw === "blocks" ? (
          <PolygonFace
            ref={handle}
            shape={shape}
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
            {picture ? (
              <span
                data-layer="base"
                data-plate={draw}
                className="block h-full w-full bg-current"
                style={
                  draw === "sprite"
                    ? {
                        backgroundImage: `url("${picture}")`,
                        backgroundSize: `${(manifest?.sprite?.cols || 1) * 100}% ${(manifest?.sprite?.rows || 1) * 100}%`,
                        backgroundPosition: "0 0",
                        backgroundRepeat: "no-repeat",
                      }
                    : {
                        backgroundImage: `url("${picture}")`,
                        backgroundSize: "cover",
                        backgroundPosition: "center",
                        backgroundRepeat: "no-repeat",
                      }
                }
              />
            ) : (
              <span data-layer="base" data-plate={draw} className="block h-full w-full bg-current" />
            )}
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
                <MarkGlyph mark={mark} />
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
