import { lazy, Suspense } from "react";
import type { KlankerInstance } from "../types/klanker";
import { registerNativeTab } from "./nativeMounts";

const MissionControlPanel = lazy(() => import("../components/MissionControlPanel"));

export const MISSIONS_TAB_KEY = "builtin.missions:missions";

type MissionProps = {
  instance: KlankerInstance;
  workspace: string;
  onOpenInbox?: (workspace: string) => void;
};

/** Host-native Mission Control tab. The panel stays behind React.lazy so the
 *  entry bundle only carries this registration shim. */
registerNativeTab("builtin.missions", "missions", (props) => (
  <Suspense fallback={
    <div className="flex flex-1 items-center justify-center font-mono text-xs text-ink-dim">loading mission control…</div>
  }>
    <MissionControlPanel {...(props as unknown as MissionProps)} />
  </Suspense>
));
