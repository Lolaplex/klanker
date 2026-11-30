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

/** Soft polygon outlines. `square` is the rounded block. */
export type PolygonShape = "circle" | "triangle" | "star" | "square" | "pill" | "blob";

export const POLYGON_SHAPES = ["circle", "triangle", "star", "square", "pill", "blob"] as const satisfies readonly PolygonShape[];

/**
 * Three layers, bottom to top.
 *
 * 1. Base: a polygon, a still image, or a sprite sheet.
 * 2. Eyes: only when the base is a polygon. They blink and look.
 * 3. Mood marks: drawn on the silhouette and allowed to leave the layout box.
 *
 * Motion moves the whole stack. A sprite sheet sets `motion` false when
 * its frames already animate each state.
 */
export interface AvatarLayers {
  base: BaseKind;
  shape?: PolygonShape;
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
    shape?: PolygonShape;
  };
  /**
   * Uploaded sheet. Cells play in order at `fps`.
   * `motion: false` leaves shared squash and stretch off.
   */
  sprite?: { src: string; cols: number; rows: number; motion?: boolean; fps?: number; frames?: number };
  /** Uploaded still image. Marks and the stack motion show the state. */
  image?: { src: string };
}
