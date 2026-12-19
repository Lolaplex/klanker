/** Progress animation state machine (klanker#177).
 *
 *  Pure finite state machine for the desktop/web shell progress animation.
 *  No React, no timers, no side effects — the shell feeds events in and
 *  renders whatever `frameSpecFor` returns. See docs/PROGRESS_ANIMATION.md.
 */

export type ProgressState =
  | "idle"
  | "connecting"
  | "thinking"
  | "tool-running"
  | "streaming"
  | "waiting-approval"
  | "error"
  | "done";

export type ProgressEvent =
  | "connect"
  | "connected"
  | "turn-start"
  | "tool-start"
  | "tool-end"
  | "delta"
  | "approval-requested"
  | "approval-resolved"
  | "fail"
  | "finish"
  | "reset";

/** Valid transition table — the machine is intentionally strict: events
 *  that make no sense in a state are dropped (same state returned), so the
 *  animation can never end up in a contradictory visual. */
const TABLE: Record<ProgressState, Partial<Record<ProgressEvent, ProgressState>>> = {
  idle: {
    connect: "connecting",
    "turn-start": "thinking",
  },
  connecting: {
    connected: "idle",
    "turn-start": "thinking",
    fail: "error",
    reset: "idle",
  },
  thinking: {
    "tool-start": "tool-running",
    delta: "streaming",
    "approval-requested": "waiting-approval",
    fail: "error",
    finish: "done",
    reset: "idle",
  },
  "tool-running": {
    "tool-end": "thinking",
    delta: "streaming",
    "approval-requested": "waiting-approval",
    fail: "error",
    finish: "done",
    reset: "idle",
  },
  streaming: {
    "tool-start": "tool-running",
    "approval-requested": "waiting-approval",
    fail: "error",
    finish: "done",
    reset: "idle",
  },
  "waiting-approval": {
    "approval-resolved": "thinking",
    fail: "error",
    finish: "done",
    reset: "idle",
  },
  error: {
    reset: "idle",
    "turn-start": "thinking",
    connect: "connecting",
  },
  done: {
    reset: "idle",
    "turn-start": "thinking",
    connect: "connecting",
  },
};

export function transitionProgress(state: ProgressState, event: ProgressEvent): ProgressState {
  return TABLE[state][event] ?? state;
}

/** Reduce a stream of events — pure convenience for tests and shells. */
export function reduceProgress(events: ProgressEvent[], initial: ProgressState = "idle"): ProgressState {
  return events.reduce(transitionProgress, initial);
}

export interface FrameSpec {
  /** Sprite sheet or Lottie layer name. */
  sprite: string;
  /** Frame range inside the sprite/Lottie segment. */
  frames: [number, number];
  /** Loop mode: busy states loop, terminal states play once and hold. */
  loop: boolean;
  /** Playback speed multiplier. */
  speed: number;
}

/** Sprite/Lottie frame spec per state — the visual contract the avatar
 *  renderer consumes. Frames are indices into the shared progress sprite
 *  sheet (48x48 cells, row per state). */
export function frameSpecFor(state: ProgressState): FrameSpec {
  switch (state) {
    case "idle":
      return { sprite: "progress/idle", frames: [0, 1], loop: true, speed: 0.5 };
    case "connecting":
      return { sprite: "progress/connecting", frames: [0, 11], loop: true, speed: 1.0 };
    case "thinking":
      return { sprite: "progress/thinking", frames: [0, 15], loop: true, speed: 1.0 };
    case "tool-running":
      return { sprite: "progress/tool-running", frames: [0, 11], loop: true, speed: 1.4 };
    case "streaming":
      return { sprite: "progress/streaming", frames: [0, 7], loop: true, speed: 1.2 };
    case "waiting-approval":
      return { sprite: "progress/waiting-approval", frames: [0, 5], loop: true, speed: 0.6 };
    case "error":
      return { sprite: "progress/error", frames: [0, 5], loop: false, speed: 1.0 };
    case "done":
      return { sprite: "progress/done", frames: [0, 7], loop: false, speed: 1.0 };
  }
}

/** Every state has a frame spec — exhaustive by construction. */
export const PROGRESS_STATES: readonly ProgressState[] = [
  "idle", "connecting", "thinking", "tool-running",
  "streaming", "waiting-approval", "error", "done",
];
