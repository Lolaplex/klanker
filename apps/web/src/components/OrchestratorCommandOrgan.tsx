import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { t as tr, useI18n } from "../i18n";
import type { ChatMessage } from "../types/klanker";
import { topicMenuItems, type OnTopicAction } from "./OrchestratorTopicsList";
import { useContextMenu } from "./ui/ContextMenu";

/** Topic mission row shape mirrored from the orchestrator topic index
 *  (App.tsx keeps its own local copy — this export is the component-facing
 *  contract). */
export interface TopicMissionRow {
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

export interface OrchestratorCommandOrganProps {
  messages: ChatMessage[];
  topicMissions: TopicMissionRow[];
  onOpenTopicMission: (missionId: string) => void;
  onOpenRoutedSession?: (sessionId: string, missionId?: string, missionTitle?: string, workspace?: string) => void;
  onOpenAllTopics?: () => void;
  onTopicAction?: OnTopicAction;
}

const TOPICS_OPEN_KEY = "klanker.topicsOpen";

/** What was chosen last; before that open on a desktop, folded on a phone. */
function readTopicsOpen(): boolean {
  try {
    const saved = window.localStorage.getItem(TOPICS_OPEN_KEY);
    if (saved) return saved === "1";
  } catch {
    /* private mode */
  }
  return !(typeof window !== "undefined" && window.matchMedia?.("(max-width: 767px)").matches);
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
}

type TopicState = "running" | "waiting" | "idle";

function topicState(row: TopicMissionRow): TopicState {
  if (row.running || (row.running_jobs ?? 0) > 0) return "running";
  return row.status === "blocked" || row.status === "waiting" ? "waiting" : "idle";
}

function StateDot({ state }: { state: TopicState }) {
  const color = state === "running" ? "bg-emerald-400 animate-pulse" : state === "waiting" ? "bg-amber-500" : "bg-ink-muted";
  return <span data-state={state} className={`h-1.5 w-1.5 shrink-0 rounded-full ${color}`} />;
}

export function OrchestratorCommandOrgan(props: OrchestratorCommandOrganProps) {
  const { t } = useI18n();
  const { openMenu } = useContextMenu();
  const [topicsOpen, setTopicsOpen] = useState(readTopicsOpen);
  const toggleTopics = () => {
    setTopicsOpen(!topicsOpen);
    try {
      window.localStorage.setItem(TOPICS_OPEN_KEY, topicsOpen ? "0" : "1");
    } catch {
      /* private mode */
    }
  };
  const routed = props.messages.filter((m) => Boolean(m.routeCard)).slice(-3).reverse();
  const latestReply = [...props.messages]
    .reverse()
    .find((m) => m.role === "klanker" && m.content.trim().length > 0 && !m.routeCard);

  // Done and archived topics leave this list; the topics view keeps them.
  const activeTopics = props.topicMissions.filter((row) => row.active);
  const sortedTopics = activeTopics.slice(0, 6);
  const states = activeTopics.map(topicState);
  const foldedState = states.includes("waiting") ? "waiting" : states.includes("running") ? "running" : "idle";

  return (
    <div className="mx-auto w-full max-w-xl space-y-3 text-[11px]" data-testid="orchestrator-command-organ">
      <section data-testid="orchestrator-recent-dispatches" className="space-y-1.5">
        {routed.length > 0 ? (
          <>
            <div className="text-[10px] text-ink-muted uppercase tracking-wide">{tr("Recent dispatches")}</div>
            {routed.map((m) => {
              const card = m.routeCard!;
              return (
                <div
                  key={m.id}
                  className="flex items-center gap-2 rounded border border-subtle bg-surface px-2 py-1"
                >
                  <span className="shrink-0 rounded border border-subtle px-1 py-0.5 text-[10px] uppercase text-ink-secondary">
                    {card.action === "create" ? tr("Created topic") : tr("Attached topic")}
                  </span>
                  {card.workspace_label ? (
                    <span className="shrink-0 text-[10px] text-ink-dim" data-testid="route-card-workspace">{card.workspace_label}</span>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate text-ink-primary">{card.mission_title}</span>
                  <button
                    type="button"
                    className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-ink-secondary hover:border-strong hover:text-ink-primary"
                    onClick={() =>
                      props.onOpenRoutedSession?.(card.session_id, card.mission_id, card.mission_title, card.workspace)
                    }
                  >
                    {tr("Open chat")}
                  </button>
                </div>
              );
            })}
          </>
        ) : latestReply ? (
          <div
            data-testid="orchestrator-latest-reply"
            className="rounded border border-subtle bg-surface px-2 py-1"
          >
            <div className="mb-1 text-[10px] text-ink-muted uppercase tracking-wide">{tr("Latest response")}</div>
            <div className="whitespace-pre-wrap text-ink-secondary">
              {truncate(latestReply.content.trim(), 240)}
            </div>
          </div>
        ) : null}
      </section>

      <section data-testid="orchestrator-active-topics" className="space-y-1.5">
        <div className="flex items-center justify-between">
          {activeTopics.length === 0 ? (
            <div className="text-[10px] text-ink-muted uppercase tracking-wide">{tr("Active topics")}</div>
          ) : (
            <button
              type="button"
              aria-expanded={topicsOpen}
              data-testid="orchestrator-topics-toggle"
              className="flex min-w-0 items-center gap-1.5 text-[10px] text-ink-muted uppercase tracking-wide hover:text-ink-primary max-md:min-h-11"
              onClick={toggleTopics}
            >
              <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${topicsOpen ? "" : "-rotate-90"}`} />
              <span>{tr("Active topics")}</span>
              <span>{activeTopics.length}</span>
              {!topicsOpen && foldedState !== "idle" ? <StateDot state={foldedState} /> : null}
            </button>
          )}
          {topicsOpen && activeTopics.length > 6 && props.onOpenAllTopics ? (
            <button
              type="button"
              className="rounded border border-subtle px-1.5 py-0.5 text-ink-secondary hover:border-strong hover:text-ink-primary max-md:min-h-11 max-md:px-3"
              onClick={props.onOpenAllTopics}
            >
              {tr("View all topics")}
            </button>
          ) : null}
        </div>
        {activeTopics.length === 0 ? (
          <div className="text-ink-muted">
            {tr("New instructions automatically create or attach to a topic.")}
          </div>
        ) : !topicsOpen ? null : (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5 sm:grid-cols-2">
            {sortedTopics.map((row) => (
              <button
                key={row.mission_id}
                type="button"
                className="flex min-w-0 items-center gap-2 rounded border border-subtle bg-surface px-2 py-1 text-left hover:border-strong max-md:min-h-11"
                onClick={() => props.onOpenTopicMission(row.mission_id)}
                onContextMenu={(event) => {
                  if (!props.onTopicAction) return;
                  openMenu(
                    event,
                    topicMenuItems(
                      { mission_id: row.mission_id, title: row.title, workspace: row.workspace },
                      t,
                      () => props.onOpenTopicMission(row.mission_id),
                      props.onTopicAction,
                    ),
                  );
                }}
              >
                <StateDot state={topicState(row)} />
                <span className="min-w-0 flex-1 truncate text-ink-primary">{row.title}</span>
                {row.workspace_label ? (
                  <span className="shrink-0 rounded border border-subtle px-1 py-0.5 text-[10px] text-ink-muted">
                    {row.workspace_label}
                  </span>
                ) : null}
                {(row.running_jobs ?? 0) > 0 ? (
                  <span className="shrink-0 rounded border border-subtle px-1 py-0.5 text-[10px] text-ink-secondary">
                    {tr("{count} running", { count: row.running_jobs ?? 0 })}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
