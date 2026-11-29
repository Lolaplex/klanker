/**
 * Shown activity for one persona session.
 *
 * The names are the states the shell can draw. They are not stored on the
 * server. A later card can replace the drawing. The manifest type stays.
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

/** `procedural` is the only renderer this build draws. The other values
 *  are the seam for a sprite sheet or an uploaded clip. */
export type AnimationRenderer = "procedural" | "sprite" | "upload";

export interface AnimationManifest {
  type: typeof ANIMATION_MANIFEST_TYPE;
  renderer: AnimationRenderer;
  procedural?: {
    base: "cube";
    personaId?: string;
    personaName?: string;
  };
  /** Unused in this build. A later card reads a sheet from here. */
  sprite?: { src: string; cols: number; rows: number };
  /** Unused in this build. A later card reads an uploaded clip from here. */
  upload?: { id: string };
}

export interface PersonaTraits {
  /** 0..359. Stable for one id and name. */
  hue: number;
  /** Radians per second of the base spin. States scale it. */
  spin: number;
  /** 0..1. 0 is a sharp cube. 1 is a soft cube. */
  softness: number;
  /** 0..1. How far the idle motion moves. */
  wobble: number;
  /** 0..1. Which face leads, and where a tool facet starts. */
  facet: number;
}
