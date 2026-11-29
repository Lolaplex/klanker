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

/** `blocks` is the generated renderer. `sprite` and `image` are an uploaded picture. */
export type AnimationRenderer = "blocks" | "sprite" | "image";

export interface AnimationManifest {
  type: typeof ANIMATION_MANIFEST_TYPE;
  renderer: AnimationRenderer;
  blocks?: {
    seed: number;
    hue: number;
    eye: number;
  };
  /** Uploaded sheet. The first cell fills the box. The mark shows the state. */
  sprite?: { src: string; cols: number; rows: number };
  /** Uploaded still image. The mark and a small motion show the state. */
  image?: { src: string };
}
