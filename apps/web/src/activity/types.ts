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

/** `blocks` is the generated polygon. `sprite` and `image` are an uploaded picture. */
export type AnimationRenderer = "blocks" | "sprite" | "image";

/** What the base layer draws. Eyes exist only for a polygon. */
export type BaseKind = "polygon" | "image" | "sprite";

/**
 * Three layers, bottom to top.
 *
 * 1. Base: a polygon, a still image, or a sprite sheet.
 * 2. Eyes: only when the base is a polygon. They blink and look.
 * 3. Mood marks: drawn on the silhouette and allowed to leave the layout box.
 *
 * Motion moves the whole stack. A sprite sheet sets `motion` false when
 * its frames already animate each state. Each state can play its own row.
 */
export interface AvatarLayers {
  base: BaseKind;
  eyes: boolean;
  marks: boolean;
  motion: boolean;
}

export interface AnimationManifest {
  type: typeof ANIMATION_MANIFEST_TYPE;
  renderer: AnimationRenderer;
  layers?: AvatarLayers;
  blocks?: {
    seed: number;
    hue: number;
    eye: number;
    body?: {
      v: 1;
      n: number;
      depth: number;
      round: number;
      turn: number;
      aspect: number;
      wobble: number;
    };
  };
  /**
   * Uploaded sheet. One row is one state. `tracks` names the row,
   * the frame count, and the rate. A missing state uses row 0.
   * `motion: false` leaves shared squash and stretch off.
   */
  sprite?: {
    src: string;
    cols: number;
    rows: number;
    motion?: boolean;
    fps?: number;
    frames?: number;
    tracks?: Record<string, { row: number; frames: number; fps: number }>;
  };
  /** Uploaded still image. Marks and the stack motion show the state. */
  image?: { src: string };
}
