import type { ActivityState } from "./types.ts";

/**
 * Short labels for the avatar and the session dot.
 * ASD-STE100: one sentence, active voice, the same noun each time.
 */
export function activityLabel(state: ActivityState): string {
  switch (state) {
    case "idle":
      return "Klanker is idle.";
    case "connecting":
      return "Klanker is connecting.";
    case "thinking":
      return "Klanker is thinking.";
    case "tool-running":
      return "Klanker is running a tool.";
    case "streaming":
      return "Klanker is writing a reply.";
    case "waiting-for-user":
      return "Klanker is waiting for you.";
    case "done":
      return "Klanker is done.";
    case "error":
      return "Klanker encountered an error.";
    case "offline":
      return "Klanker is offline.";
    case "incompatible":
      return "The relay is not compatible.";
  }
}
