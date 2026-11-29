import React, { createContext, useContext } from "react";
import type { PendingApproval } from "../types/klanker.ts";
import type { LinkKind } from "./types.ts";

/** Facts the shell already has. Views under the provider read them. */
export interface ActivityEnv {
  link: LinkKind;
  /** Keys from `activityKey` for sessions with a live turn. */
  liveKeys: ReadonlySet<string>;
  /** Stream status text, keyed `workspace::session`. */
  notices: Readonly<Record<string, string | null | undefined>>;
  approvals: readonly PendingApproval[];
}

const EMPTY: ActivityEnv = {
  link: "unknown",
  liveKeys: new Set<string>(),
  notices: {},
  approvals: [],
};

const ActivityContext = createContext<ActivityEnv>(EMPTY);

export const ActivityProvider: React.FC<{ value: ActivityEnv; children: React.ReactNode }> = ({ value, children }) => (
  <ActivityContext.Provider value={value}>{children}</ActivityContext.Provider>
);

export function useActivityEnv(): ActivityEnv {
  return useContext(ActivityContext);
}
