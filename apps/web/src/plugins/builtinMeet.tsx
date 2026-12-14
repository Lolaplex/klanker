import { lazy, Suspense } from "react";
import type { MeetPanelProps } from "../components/meet/MeetPanel";
import { registerNativeTab } from "./nativeMounts";

const MeetPanel = lazy(() =>
  import("../components/meet/MeetPanel").then((m) => ({ default: m.MeetPanel }))
);

export const MEET_TAB_KEY = "builtin.meet:meet";

/** builtin.meet's tab surface — meeting detection, capture, and transcript
 *  as a host-native mount (same contract as builtin.workshop). The kernel's
 *  ears pack owns the verbs; this panel only invokes them. */
registerNativeTab("builtin.meet", "meet", (props) => (
  <Suspense fallback={
    <div className="flex flex-1 items-center justify-center font-mono text-xs text-ink-dim">loading meet…</div>
  }>
    <MeetPanel {...(props as unknown as MeetPanelProps)} />
  </Suspense>
));
