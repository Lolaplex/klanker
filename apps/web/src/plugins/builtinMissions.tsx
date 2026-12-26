import { lazy, Suspense } from "react";
import type { KlankerInstance } from "../types/klanker";
import { registerNativeTab } from "./nativeMounts";

const MissionsOverview = lazy(() => import("../components/missions/MissionsOverview"));

export const MISSIONS_TAB_KEY = "builtin.missions:missions";

type MissionProps = {
  instance: KlankerInstance;
  workspace: string;
  onOpenInbox?: (workspace: string) => void;
  onEditSpecialist?: (id: string) => void;
  onNewSpecialist?: () => void;
  focusMissionId?: string | null;
  onMissionFocusConsumed?: () => void;
  sessions?: import("../components/KlankerList").SessionRow[];
  onOpenSession?: (sessionId: string, missionId?: string, missionTitle?: string) => void;
  onOpenTopicChat?: (missionId: string, primarySession?: string) => void;
};

/** Host-native curated Missions tab (MISSION-3). The overview stays behind
 *  React.lazy so the entry bundle only carries this registration shim; the
 *  legacy Mission Control jobs/swarm surface lives on as its inner tab. */
registerNativeTab("builtin.missions", "missions", (props) => (
  <Suspense fallback={
    <div className="flex flex-1 items-center justify-center font-mono text-xs text-ink-dim">loading topics…</div>
  }>
    <MissionsOverview {...(props as unknown as MissionProps)} />
  </Suspense>
));
