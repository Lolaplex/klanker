import { t as tr, useI18n } from "../i18n";
import type { ChatMessage } from "../types/klanker";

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
}

export interface OrchestratorCommandOrganProps {
  messages: ChatMessage[];
  topicMissions: TopicMissionRow[];
  workspaceLabel?: string;
  onOpenTopicMission: (missionId: string) => void;
  onOpenRoutedSession?: (sessionId: string, missionId?: string, missionTitle?: string) => void;
  onOpenAllTopics?: () => void;
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
}

export function OrchestratorCommandOrgan(props: OrchestratorCommandOrganProps) {
  useI18n();
  const routed = props.messages.filter((m) => Boolean(m.routeCard)).slice(-3).reverse();
  const latestReply = [...props.messages]
    .reverse()
    .find((m) => m.role === "klanker" && m.content.trim().length > 0 && !m.routeCard);

  const sortedTopics = [...props.topicMissions]
    .sort((a, b) => Number(b.active) - Number(a.active))
    .slice(0, 6);

  return (
    <div className="w-full space-y-4 font-mono text-xs" data-testid="orchestrator-command-organ">
      <section data-testid="orchestrator-recent-dispatches" className="space-y-1.5">
        {routed.length > 0 ? (
          <>
            <div className="text-ink-muted uppercase tracking-wide">{tr("Recent dispatches")}</div>
            {routed.map((m) => {
              const card = m.routeCard!;
              return (
                <div
                  key={m.id}
                  className="flex items-center gap-2 rounded border border-subtle bg-surface px-2 py-1.5"
                >
                  <span className="shrink-0 rounded border border-subtle px-1 py-0.5 text-[10px] uppercase text-ink-secondary">
                    {card.action === "create" ? tr("Created topic") : tr("Attached topic")}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ink-primary">{card.mission_title}</span>
                  <button
                    type="button"
                    className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-ink-secondary hover:border-strong hover:text-ink-primary"
                    onClick={() =>
                      props.onOpenRoutedSession?.(card.session_id, card.mission_id, card.mission_title)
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
            className="rounded border border-subtle bg-surface px-2 py-1.5"
          >
            <div className="mb-1 text-ink-muted uppercase tracking-wide">{tr("Latest response")}</div>
            <div className="whitespace-pre-wrap text-ink-secondary">
              {truncate(latestReply.content.trim(), 240)}
            </div>
          </div>
        ) : null}
      </section>

      <section data-testid="orchestrator-active-topics" className="space-y-1.5">
        <div className="flex items-center justify-between">
          <div className="text-ink-muted uppercase tracking-wide">{tr("Active topics")}</div>
          {props.topicMissions.length > 6 && props.onOpenAllTopics ? (
            <button
              type="button"
              className="rounded border border-subtle px-1.5 py-0.5 text-ink-secondary hover:border-strong hover:text-ink-primary"
              onClick={props.onOpenAllTopics}
            >
              {tr("View all topics")}
            </button>
          ) : null}
        </div>
        {props.topicMissions.length === 0 ? (
          <div className="text-ink-muted">
            {tr("New instructions automatically create or attach to a topic.")}
          </div>
        ) : (
          <div className="grid gap-1.5 sm:grid-cols-2">
            {sortedTopics.map((row) => (
              <button
                key={row.mission_id}
                type="button"
                className="flex items-center gap-2 rounded border border-subtle bg-surface px-2 py-1.5 text-left hover:border-strong"
                onClick={() => props.onOpenTopicMission(row.mission_id)}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    row.active
                      ? row.status === "blocked" || row.status === "waiting"
                        ? "bg-amber-400"
                        : "bg-emerald-400"
                      : "bg-ink-muted"
                  }`}
                />
                <span className="min-w-0 flex-1 truncate text-ink-primary">{row.title}</span>
                {props.workspaceLabel ? (
                  <span className="shrink-0 rounded border border-subtle px-1 py-0.5 text-[10px] text-ink-muted">
                    {props.workspaceLabel}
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
