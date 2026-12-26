import { useMemo } from "react";
import type { SessionRow } from "./KlankerList";
import { useI18n } from "../i18n";

export interface TopicMission {
  mission_id: string;
  title: string;
  status: string;
  primary_session?: string;
  active?: boolean;
  running_jobs?: number;
}

export interface OrchestratorTopicsListProps {
  missions: TopicMission[];
  sessions?: SessionRow[];
  activeSession?: string;
  onOpenTopicMission: (missionId: string, primarySession?: string) => void;
  onSelectSession?: (row: SessionRow) => void;
  onNewChat?: () => void;
}

function isActiveTopic(mission: TopicMission): boolean {
  if (mission.active !== undefined) return mission.active;
  return ["active", "running", "waiting"].includes((mission.status || "").toLowerCase());
}

export function OrchestratorTopicsList({
  missions,
  activeSession,
  onOpenTopicMission,
}: OrchestratorTopicsListProps) {
  const { t } = useI18n();
  const topics = useMemo(() => missions.filter(isActiveTopic), [missions]);

  return (
    <div className="flex min-h-0 flex-col py-0.5" data-testid="orchestrator-topics-list">
      {topics.length === 0 ? (
        <p className="px-2 py-1 text-[10px] text-ink-dim" data-testid="topics-empty">{t("No active topics yet")}</p>
      ) : (
        <div className="flex flex-col gap-0.5">
          {topics.map((mission) => {
            const active = Boolean(mission.primary_session && mission.primary_session === activeSession);
            const status = (mission.status || "").toLowerCase();
            const runningJobs = mission.running_jobs ?? 0;
            return (
              <button
                key={mission.mission_id}
                type="button"
                data-testid={`topic-mission-${mission.mission_id}`}
                title={mission.title}
                aria-current={active ? "page" : undefined}
                onClick={() => onOpenTopicMission(mission.mission_id, mission.primary_session)}
                className={`flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                  active
                    ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                    : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
                }`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${status === "waiting" || status === "blocked" ? "bg-amber-500" : "bg-accent"} ${runningJobs > 0 ? "animate-pulse" : ""}`} />
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{mission.title}</span>
                {runningJobs > 0 ? (
                  <span
                    data-testid={`topic-running-jobs-${mission.mission_id}`}
                    className="rounded-full border border-subtle bg-surface px-1.5 text-[9px] font-mono text-ink-dim"
                  >
                    {mission.running_jobs}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
