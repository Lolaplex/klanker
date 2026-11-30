import type { ActionName, Mood } from "../klanker/behavior.ts";
import type { ActivityState } from "./types.ts";

/** How long an idle persona stays awake before the block sleeps. */
export const QUIET_SLEEP_MS = 45_000;

/** Every mark the avatar can draw. The activity map uses a subset. */
export const MARK_CATALOG = [
  "none",
  "joy",
  "sparkle",
  "hearts",
  "dollar",
  "flame",
  "closed",
  "anger",
  "steam",
  "shock",
  "sweat",
  "panic",
  "blush",
  "attention",
  "bulb",
  "scribble",
  "gloom",
  "ghost",
  "sleep",
  "question",
  "bang",
  "dots",
] as const;

export type OverlayMark = (typeof MARK_CATALOG)[number];

export interface ActivityVisual {
  mood: Mood;
  mark: OverlayMark;
  /** Played once when the shown state becomes this value. */
  action: ActionName | null;
}

/**
 * Map a shown activity onto a block mood, one overlay mark, and one action.
 *
 * There is no talking mood. A stream is listening. A long idle sleep is
 * decided by the caller (`quiet`).
 */
export function visualFor(state: ActivityState, quiet = false): ActivityVisual {
  switch (state) {
    case "idle":
      return quiet
        ? { mood: "sleeping", mark: "sleep", action: null }
        : { mood: "idle", mark: "none", action: null };
    case "connecting":
      return { mood: "sleeping", mark: "none", action: "wake" };
    case "thinking":
      return { mood: "thinking", mark: "dots", action: null };
    case "tool-running":
      return { mood: "working", mark: "closed", action: null };
    case "streaming":
      return { mood: "listening", mark: "none", action: null };
    case "waiting-for-user":
      return { mood: "alert", mark: "bang", action: "surprise" };
    case "done":
      return { mood: "happy", mark: "sparkle", action: "hop" };
    case "error":
      return { mood: "alert", mark: "anger", action: "shake" };
    case "offline":
      return { mood: "offline", mark: "none", action: null };
    case "incompatible":
      return { mood: "alert", mark: "sweat", action: null };
  }
}
