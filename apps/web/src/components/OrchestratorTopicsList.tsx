import { useMemo } from "react";
import { Archive, CheckCircle2, MessageSquare, Pencil } from "lucide-react";
import type { SessionRow } from "./KlankerList";
import { useI18n } from "../i18n";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";

export interface TopicMission {
  mission_id: string;
  title: string;
  status: string;
  primary_session?: string;
  active?: boolean;
  running_jobs?: number;
  workspace?: string;
  workspace_label?: string;
  running?: boolean;
}

export type TopicAction = "rename" | "done" | "archive";

export interface TopicActionTarget {
  mission_id: string;
  title: string;
  workspace?: string;
}

export type OnTopicAction = (action: TopicAction, topic: TopicActionTarget) => void;

function topicActionTarget(topic: TopicActionTarget): TopicActionTarget {
  return topic.workspace === undefined
    ? { mission_id: topic.mission_id, title: topic.title }
    : { mission_id: topic.mission_id, title: topic.title, workspace: topic.workspace };
}

export function topicMenuItems(
  topic: TopicActionTarget,
  t: (key: string) => string,
  onOpen: () => void,
  onTopicAction?: OnTopicAction,
): ContextMenuItem[] {
  const target = topicActionTarget(topic);
  return [
    {
      id: "topic-open",
      label: t("Open chat"),
      icon: <MessageSquare className="h-3.5 w-3.5" />,
      onSelect: onOpen,
    },
    {
      id: "topic-rename",
      label: t("Rename"),
      icon: <Pencil className="h-3.5 w-3.5" />,
      onSelect: () => onTopicAction?.("rename", target),
    },
    {
      id: "topic-done",
      label: t("Mark as done"),
      icon: <CheckCircle2 className="h-3.5 w-3.5" />,
      onSelect: () => onTopicAction?.("done", target),
    },
    { id: "topic-danger-separator", separator: true },
    {
      id: "topic-archive",
      label: t("Archive topic"),
      icon: <Archive className="h-3.5 w-3.5" />,
      danger: true,
      onSelect: () => onTopicAction?.("archive", target),
    },
  ];
}

export interface OrchestratorTopicsListProps {
  missions: TopicMission[];
  sessions?: SessionRow[];
  activeSession?: string;
  onOpenTopicMission: (missionId: string, primarySession?: string) => void;
  onSelectSession?: (row: SessionRow) => void;
  onNewChat?: () => void;
  onTopicAction?: OnTopicAction;
}

function isActiveTopic(mission: TopicMission): boolean {
  if (mission.active !== undefined) return mission.active;
  return ["active", "running", "waiting"].includes((mission.status || "").toLowerCase());
}

export function OrchestratorTopicsList({
  missions,
  activeSession,
  onOpenTopicMission,
  onTopicAction,
}: OrchestratorTopicsListProps) {
  const { t } = useI18n();
  const { openMenu } = useContextMenu();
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
                onContextMenu={(event) => {
                  if (!onTopicAction) return;
                  openMenu(
                    event,
                    topicMenuItems(
                      { mission_id: mission.mission_id, title: mission.title, workspace: mission.workspace },
                      t,
                      () => onOpenTopicMission(mission.mission_id, mission.primary_session),
                      onTopicAction,
                    ),
                  );
                }}
                className={`flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                  active
                    ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                    : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
                }`}
              >
                <span
                  data-state={mission.running || runningJobs > 0 ? "running" : status === "waiting" || status === "blocked" ? "waiting" : "idle"}
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    mission.running || runningJobs > 0
                      ? "bg-emerald-400 animate-pulse"
                      : status === "waiting" || status === "blocked"
                        ? "bg-amber-500"
                        : "bg-ink-muted"
                  }`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[11px] font-medium">{mission.title}</span>
                  {mission.workspace_label ? (
                    <span
                      data-testid={`topic-workspace-${mission.mission_id}`}
                      className="block truncate text-[9px] text-ink-dim"
                    >
                      {mission.workspace_label}
                    </span>
                  ) : null}
                </span>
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
