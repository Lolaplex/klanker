/**
 * Shown activity for one persona session.
 *
 * The names are the states the shell can draw. They are not stored on the
 * server. The manifest type stays so a later card can swap the drawing.
 */

export const ACTIVITY_STATES = [
  "idle",
  "connecting",
  "thinking",
  "tool-running",
  "streaming",
  "waiting-for-user",
  "done",
  "error",
  "offline",
  "incompatible",
] as const;

export type ActivityState = (typeof ACTIVITY_STATES)[number];

/** How the host link looks to this client. */
export type LinkKind = "unknown" | "connecting" | "online" | "offline" | "incompatible";

export const ANIMATION_MANIFEST_TYPE = "persona-animation/v1" as const;

/** `blocks` is the renderer this build draws. `sprite` and `image` are the
 *  seam for a later sheet or a single still picture. */
export type AnimationRenderer = "blocks" | "sprite" | "image";

export interface AnimationManifest {
  type: typeof ANIMATION_MANIFEST_TYPE;
  renderer: AnimationRenderer;
  blocks?: {
    seed: number;
    hue: number;
    eye: number;
  };
  /** Unused in this build. A later card reads a sheet from here. */
  sprite?: { src: string; cols: number; rows: number };
  /** Unused in this build. A later card reads one still image from here.
   *  State then shows as the overlay mark plus a small motion. */
  image?: { src: string };
}
