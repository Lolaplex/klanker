import type { ActivityState } from "./types.ts";

/**
 * Short labels for the avatar and the session dot.
 * ASD-STE100: one sentence, active voice, the same noun each time.
 */
export function activityLabel(state: ActivityState): string {
  switch (state) {
    case "idle":
      return "The persona is idle.";
    case "connecting":
      return "The persona is connecting.";
    case "thinking":
      return "The persona is thinking.";
    case "tool-running":
      return "The persona runs a tool.";
    case "streaming":
      return "The persona writes a reply.";
    case "waiting-for-user":
      return "The persona waits for you.";
    case "done":
      return "The persona is done.";
    case "error":
      return "The persona has an error.";
    case "offline":
      return "The persona is offline.";
    case "incompatible":
      return "The relay is not compatible.";
  }
}
