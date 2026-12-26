import { useMemo, useState } from "react";
import { MessageSquare, Plus } from "lucide-react";
import type { SessionRow } from "./KlankerList";
import { useI18n } from "../i18n";

export interface TopicMission {
  mission_id: string;
  title: string;
  status: string;
  primary_session?: string;
  active?: boolean;
}

export interface OrchestratorTopicsListProps {
  missions: TopicMission[];
  sessions: SessionRow[];
  activeSession?: string;
  onOpenTopicMission: (missionId: string, primarySession?: string) => void;
  onSelectSession: (row: SessionRow) => void;
  onNewChat?: () => void;
}

function sessionMs(row: SessionRow): number {
  const ts = Date.parse(row.last_active || row.created_at || "");
  return Number.isFinite(ts) ? ts : 0;
}

function isActiveTopic(mission: TopicMission): boolean {
  if (mission.active !== undefined) return mission.active;
  return ["active", "running", "waiting"].includes((mission.status || "").toLowerCase());
}

export function OrchestratorTopicsList({
  missions,
  sessions,
  activeSession,
  onOpenTopicMission,
  onSelectSession,
  onNewChat,
}: OrchestratorTopicsListProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"topics" | "chats">("topics");

  const topics = useMemo(() => missions.filter(isActiveTopic), [missions]);
  const chatRows = useMemo(
    () => sessions
      .filter((row) => row.session && !row.session.startsWith("routine:") && !row.chatId.startsWith("routine:"))
      .slice()
      .sort((a, b) => sessionMs(b) - sessionMs(a)),
    [sessions],
  );

  const tabButton = (id: "topics" | "chats", label: string) => (
    <button
      key={id}
      type="button"
      aria-pressed={tab === id}
      data-testid={`topics-tab-${id}`}
      onClick={() => setTab(id)}
      className={`rounded px-1.5 py-0.5 transition-colors ${tab === id ? "bg-elevated text-ink-primary" : "text-ink-dim hover:text-ink-primary"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-col pt-1" data-testid="orchestrator-topics-list">
      <div className="flex shrink-0 items-center gap-1 px-1 pb-1.5">
        <span className="min-w-0 truncate text-[9px] font-medium uppercase tracking-wider text-ink-dim">{t("Orchestrator")}</span>
        <div className="ml-auto grid shrink-0 grid-cols-2 rounded-md border border-subtle bg-surface p-0.5 text-[9px]" role="group" aria-label={t("Topics")}>
          {tabButton("topics", t("Topics"))}
          {tabButton("chats", t("All chats"))}
        </div>
        {onNewChat ? (
          <button
            type="button"
            aria-label={t("New chat")}
            title={t("New chat")}
            data-testid="topics-new-chat-btn"
            onClick={onNewChat}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-subtle bg-surface text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary"
          >
            <Plus className="h-3 w-3" />
          </button>
        ) : null}
      </div>

      {tab === "topics" ? (
        topics.length === 0 ? (
          <p className="px-2 py-2 text-[10px] text-ink-dim" data-testid="topics-empty">{t("No active topics yet")}</p>
        ) : (
          <div className="flex flex-col gap-px pb-1">
            {topics.map((mission) => {
              const active = Boolean(mission.primary_session && mission.primary_session === activeSession);
              const status = (mission.status || "").toLowerCase();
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
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${status === "waiting" || status === "blocked" ? "bg-amber-500" : "bg-accent"}`} />
                  <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{mission.title}</span>
                </button>
              );
            })}
          </div>
        )
      ) : (
        <div className="flex flex-col gap-px pb-1" data-testid="topics-all-chats">
          {chatRows.map((row) => {
            const key = row.session || row.chatId;
            const active = key === activeSession || row.chatId === activeSession;
            return (
              <button
                key={key}
                type="button"
                data-testid={`topic-chat-${key}`}
                title={row.label || row.session}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectSession(row)}
                className={`flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                  active
                    ? "bg-surface-active text-ink-primary ring-1 ring-inset ring-subtle"
                    : "text-ink-dim hover:bg-surface-hover hover:text-ink-primary"
                }`}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-[11px]">{row.label || row.session}</span>
                {row.pending ? <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-label="pending" /> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
