import React, { useEffect, useRef, useState } from "react";
import { activityLabel } from "../activity/copy.ts";
import { blocksManifest, drawnRenderer, type BlockLook } from "../activity/appearance.ts";
import { QUIET_SLEEP_MS, visualFor } from "../activity/mood.ts";
import { ANIMATION_MANIFEST_TYPE, type ActivityState, type AnimationManifest } from "../activity/types.ts";
import { ActivityMark } from "./ActivityMark.tsx";
import { Klanker, type BlockHandle } from "./Klanker.tsx";

/**
 * One persona as a block, plus a small mark for the shown activity.
 *
 * The look (hue, eye size, motion seed) is chosen and saved. The name is
 * not an input. A sprite sheet or a still image keeps its manifest value.
 * A still image does not draw the block: the mark and a small motion show
 * the state. Reduced motion keeps the still pose.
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
}

function plateMotion(state: ActivityState, quiet: boolean): "bob" | "shake" | "dim" | "still" {
  if (state === "offline") return "dim";
  if (state === "error") return "shake";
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
}) {
  const [asleep, setAsleep] = useState(false);
  const handle = useRef<BlockHandle>(null);
  const visual = visualFor(state, quiet ?? (state === "idle" && asleep));
  const draw = drawnRenderer(manifest);
  const text = label || activityLabel(state);
  const ink = `hsl(${look.hue} 12% 92%)`;

  useEffect(() => {
    if (quiet !== undefined || state !== "idle") {
      setAsleep(false);
      return;
    }
    const id = window.setTimeout(() => setAsleep(true), QUIET_SLEEP_MS);
    return () => window.clearTimeout(id);
  }, [state, quiet]);

  useEffect(() => {
    if (!animate) return;
    const block = handle.current;
    if (!block) return;
    block.clear();
    if (visual.action) void block.play(visual.action);
  }, [state, visual.action, visual.mood, animate]);

  const motion = plateMotion(state, visual.mood === "sleeping");

  return (
    <span
      data-state={state}
      data-avatar-slot={slot}
      data-renderer={manifest?.renderer ?? "blocks"}
      data-draw={draw}
      data-manifest-type={manifest?.type ?? ANIMATION_MANIFEST_TYPE}
      data-mood={visual.mood}
      data-mark={visual.mark}
      data-hue={look.hue}
      data-seed={look.seed}
      data-motion={animate ? motion : "still"}
      className="inline-flex items-end gap-0.5 shrink-0"
      style={{ color: ink }}
    >
      {draw === "blocks" ? (
        <Klanker
          ref={handle}
          size={size}
          mood={visual.mood}
          seed={look.seed}
          eye={look.eye}
          animate={animate}
          entryActions={false}
          title={text}
        />
      ) : (
        <span
          role="img"
          aria-label={text}
          data-plate={draw}
          className={`inline-block rounded-md bg-current ${motion === "dim" ? "opacity-40" : ""} ${
            animate && motion === "bob" ? "motion-bob" : ""
          } ${animate && motion === "shake" ? "motion-shake" : ""}`}
          style={{ width: size, height: size }}
        />
      )}
      <ActivityMark mark={visual.mark} size={Math.max(10, Math.round(size * 0.38))} />
    </span>
  );
});

export function avatarManifest(look: BlockLook): AnimationManifest {
  return blocksManifest(look);
}
