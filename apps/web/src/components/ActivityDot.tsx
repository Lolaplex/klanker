import React from "react";
import { activityLabel } from "../activity/copy.ts";
import type { ActivityState } from "../activity/types.ts";

const DOT: Record<ActivityState, string> = {
  idle: "bg-ink-dim",
  connecting: "bg-ink-secondary",
  thinking: "bg-ink-primary",
  "tool-running": "bg-accent",
  streaming: "bg-ink-primary",
  "waiting-for-user": "bg-accent",
  done: "bg-success",
  error: "bg-danger",
  offline: "bg-ink-dim",
  incompatible: "bg-amber-500",
};

/** Small status mark for a session row. It does not draw the cube. */
export const ActivityDot: React.FC<{ state: ActivityState }> = ({ state }) => {
  const label = activityLabel(state);
  return (
    <span
      data-activity-dot={state}
      role="img"
      aria-label={label}
      title={label}
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${DOT[state]} ${state === "offline" ? "opacity-50" : ""}`}
    />
  );
};
