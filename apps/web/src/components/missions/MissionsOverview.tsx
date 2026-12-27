import { useCallback, useEffect, useMemo, useState } from "react";
import { CircleSlash, Lock, MessageSquare, RefreshCw, ArrowRight } from "lucide-react";
import type { KlankerInstance } from "../../types/klanker";
import { listMissions, missionSessionIds, type Mission } from "../../services/missions";
import { cancelMissionJob, listMissionJobs, type MissionJob } from "../../services/missionControl";
import { listA2AThreads } from "../../services/a2aApi";
import { swrKey, useSWR } from "../../hooks/useSWR";
import { clipText, groupMissions, missionStatusClass } from "./missionFormat";
import { MissionDetail } from "./MissionDetail";
import { SurfaceShell, SurfaceSection, surfaceBtnClass, surfaceInputClass } from "../SurfaceShell";
import { t as tr, useI18n } from "../../i18n";
import type { SessionRow } from "../KlankerList";

type Props = {
  instance: KlankerInstance;
  workspace: string;
  onOpenInbox?: (workspace: string) => void;
  onEditSpecialist?: (id: string) => void;
  onNewSpecialist?: () => void;
  /** Shell-requested one-click mission target (delegation chips). Consumed
   *  once so later tab switches do not keep forcing the same detail open. */
  focusMissionId?: string | null;
  onMissionFocusConsumed?: () => void;
  workspaceLabel?: string;
  workspaceLabelOf?: (workspaceId: string) => string;
  sessions?: SessionRow[];
  onOpenSession?: (sessionId: string, missionId?: string, missionTitle?: string, workspace?: string, specialist?: string) => void;
  onOpenTopicChat?: (missionId: string, primarySession?: string) => void;
};

const STATUS_FILTERS = ["all", "active", "waiting", "blocked", "done", "archived"] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

function cleanLabel(value: string | undefined): string {
  return (value || "").trim();
}

function resolveWorkspaceLabel(
  workspaceId: string,
  activeWorkspace: string,
  activeLabel: string | undefined,
  labelOf: ((workspaceId: string) => string) | undefined
): string {
  const id = cleanLabel(workspaceId);
  if (!id) return "";
  const active = id === activeWorkspace ? cleanLabel(activeLabel) : "";
  const mapped = cleanLabel(labelOf?.(id));
  return active || mapped || id;
}

function activeJob(job: MissionJob): boolean {
  return ["queued", "running"].includes((job.status || "").toLowerCase());
}

function missionTaskRefs(mission: Mission): Set<string> {
  return new Set(
    mission.links
      .filter((link) => (link.kind || "").toLowerCase() === "task")
      .map((link) => link.ref)
      .filter(Boolean)
  );
}

function sessionLabelFor(
  sessionId: string,
  missionTitle: string,
  primarySession: string | undefined,
  sessions: SessionRow[] | undefined
): string {
  const row = sessions?.find((s) => s.session === sessionId || s.chatId === sessionId);
  if (row?.label) return row.label;
  if (sessionId === primarySession) return missionTitle || clipText(sessionId, 28);
  return clipText(sessionId, 28);
}

function MissionRow({
  mission,
  onOpen,
  labelForWorkspace,
  sessions,
  onOpenSession,
  onOpenTopicChat,
  topicJobs,
  cancelJob,
  busyJob,
}: {
  mission: Mission;
  onOpen: (id: string) => void;
  labelForWorkspace: (workspaceId: string) => string;
  sessions?: SessionRow[];
  onOpenSession?: (sessionId: string, missionId?: string, missionTitle?: string, workspace?: string, specialist?: string) => void;
  onOpenTopicChat?: (missionId: string, primarySession?: string) => void;
  topicJobs: MissionJob[];
  cancelJob: (job: MissionJob) => void;
  busyJob: string;
}) {
  const meta = mission.meta;
  const taskCount = mission.links.filter((l) => (l.kind || "").toLowerCase() === "task").length;
  const ws = mission.workspace || meta.workspace_id || "";
  const wsLabel = ws ? labelForWorkspace(ws) : "";
  const sessionIds = missionSessionIds(mission);
  const canOpenChat = !!(onOpenTopicChat || onOpenSession);
  const openPrimaryChat = () => {
    if (onOpenTopicChat) onOpenTopicChat(mission.mission_id, mission.primary_session);
    else onOpenSession?.(mission.primary_session || "", mission.mission_id, meta.title);
  };
  const openSession = (sid: string) => {
    if (onOpenSession) onOpenSession(sid, mission.mission_id, meta.title);
    else onOpenTopicChat?.(mission.mission_id, sid);
  };
  return (
    <article className="rounded-xl border border-subtle bg-surface/70 p-3 flex flex-col gap-2.5 transition-colors hover:border-strong">
      <div className="flex min-w-0 items-start gap-2">
        <button
          type="button"
          onClick={() => onOpen(mission.mission_id)}
          data-mission-row={mission.mission_id}
          data-mission-status={meta.status}
          className="flex min-w-0 flex-1 flex-col gap-1 text-left"
        >
          <span className="flex min-w-0 items-center gap-2 max-md:flex-wrap">
            <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary max-md:line-clamp-2 max-md:basis-full max-md:whitespace-normal max-md:text-[13px]" title={meta.title}>
              {clipText(meta.title || mission.mission_id, 90)}
            </span>
            {taskCount > 0 && <span className="shrink-0 text-[10px] text-ink-dim">{taskCount} {tr(taskCount === 1 ? "task" : "tasks")}</span>}
            {ws && (
              <span className="shrink-0 truncate rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-dim" title={ws} data-workspace-id={ws}>
                {wsLabel}
              </span>
            )}
            {(meta.title_locked || meta.status_locked) && <Lock className="h-3 w-3 shrink-0 text-ink-dim" aria-label={tr("locked")} />}
            <span className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${missionStatusClass(meta.status)}`}>
              {tr(meta.status || "unknown")}
            </span>
          </span>
          {(mission.summary.next_action || mission.participants.length > 0) && (
            <span className="flex min-w-0 items-center gap-1.5 text-[10px] text-ink-dim">
              {mission.summary.next_action && <span className="min-w-0 flex-1 truncate">{tr("next:")} {mission.summary.next_action}</span>}
              {mission.participants.slice(0, 4).map((p) => (
                <span key={p} className="shrink-0 rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">{p}</span>
              ))}
            </span>
          )}
        </button>
        {canOpenChat && (
          <button
            type="button"
            onClick={openPrimaryChat}
            data-testid={`topic-open-chat-${mission.mission_id}`}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] max-md:h-11 max-md:px-3 text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary"
          >
            <MessageSquare className="h-3 w-3" /> {tr("Open chat")}
          </button>
        )}
      </div>

      {sessionIds.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-subtle/60 pt-2" data-testid={`topic-chats-${mission.mission_id}`}>
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Chats")}</div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {sessionIds.map((sid) => (
              <button
                key={sid}
                type="button"
                onClick={() => openSession(sid)}
                data-testid={`topic-session-${sid}`}
                className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-subtle bg-surface px-2 py-1 text-[10px] max-md:min-h-10 max-md:px-3 max-md:text-[12px] text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary"
                title={sid}
              >
                <MessageSquare className="h-3 w-3 shrink-0 text-ink-dim" />
                <span className="truncate">{sessionLabelFor(sid, meta.title, mission.primary_session, sessions)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {topicJobs.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-subtle/60 pt-2" data-testid={`topic-processes-${mission.mission_id}`}>
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Active processes")}</div>
          <div className="flex flex-col gap-1">
            {topicJobs.map((job) => (
              <div key={job.id} data-topic-job={job.id} className="flex min-w-0 items-center gap-2 rounded-md bg-surface/60 px-2 py-1.5">
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary" title={job.prompt || job.goal || job.id}>
                  {clipText(job.prompt || job.goal || job.id, 72)}
                </span>
                <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">
                  {tr(job.status || "unknown")}
                </span>
                <button
                  type="button"
                  onClick={() => cancelJob(job)}
                  disabled={!!busyJob}
                  aria-label={tr("Cancel job {id}", { id: job.id })}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-red-500 px-1.5 text-[10px] text-red-500 hover:bg-elevated disabled:opacity-50"
                >
                  <CircleSlash className="h-3 w-3" /> {tr("cancel")}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </article>
  );
}

function MissionSection({
  label,
  missions,
  empty,
  onOpen,
  labelForWorkspace,
  sessions,
  onOpenSession,
  onOpenTopicChat,
  topicJobsByMission,
  cancelJob,
  busyJob,
}: {
  label: string;
  missions: Mission[];
  empty: string;
  onOpen: (id: string) => void;
  labelForWorkspace: (workspaceId: string) => string;
  sessions?: SessionRow[];
  onOpenSession?: (sessionId: string, missionId?: string, missionTitle?: string, workspace?: string, specialist?: string) => void;
  onOpenTopicChat?: (missionId: string, primarySession?: string) => void;
  topicJobsByMission: Map<string, MissionJob[]>;
  cancelJob: (job: MissionJob) => void;
  busyJob: string;
}) {
  return (
    <SurfaceSection label={label} count={missions.length}>
      {missions.length === 0 ? (
        <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-3 text-center text-[11px] text-ink-dim">{empty}</div>
      ) : (
        <div className="flex flex-col gap-3">
          {missions.map((mission) => (
            <MissionRow
              key={mission.mission_id}
              mission={mission}
              onOpen={onOpen}
              labelForWorkspace={labelForWorkspace}
              sessions={sessions}
              onOpenSession={onOpenSession}
              onOpenTopicChat={onOpenTopicChat}
              topicJobs={topicJobsByMission.get(mission.mission_id) || []}
              cancelJob={cancelJob}
              busyJob={busyJob}
            />
          ))}
        </div>
      )}
    </SurfaceSection>
  );
}

/** Curated missions overview: active workspace first, one explicit
 *  cross-workspace toggle, and live work inline instead of nested tabs. */
export function MissionsOverview({
  instance,
  workspace,
  onOpenInbox,
  focusMissionId = null,
  onMissionFocusConsumed,
  workspaceLabel,
  workspaceLabelOf,
  sessions,
  onOpenSession,
  onOpenTopicChat,
}: Props) {
  useI18n();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [allWorkspaces, setAllWorkspaces] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busyJob, setBusyJob] = useState("");

  useEffect(() => {
    if (!focusMissionId) return;
    setSelected(focusMissionId);
    onMissionFocusConsumed?.();
  }, [focusMissionId, onMissionFocusConsumed]);

  const missionsKey = swrKey(instance.id, workspace, "missions");
  const jobsKey = swrKey(instance.id, workspace, "mission-jobs");
  const a2aKey = swrKey(instance.id, workspace, "a2a-threads");
  const missionsSwr = useSWR(missionsKey, () => listMissions(instance), { ttlMs: 15_000, persist: "session" });
  const jobsSwr = useSWR(jobsKey, () => listMissionJobs(instance, workspace), {
    ttlMs: 15_000,
    persist: "session",
    enabled: !!workspace,
  });
  const a2aSwr = useSWR(a2aKey, () => listA2AThreads(instance, workspace), {
    ttlMs: 15_000,
    persist: "session",
    enabled: !!workspace,
  });

  const missions = useMemo(() => missionsSwr.data || [], [missionsSwr.data]);
  const labelForWorkspace = useCallback(
    (workspaceId: string) => resolveWorkspaceLabel(workspaceId, workspace, workspaceLabel, workspaceLabelOf),
    [workspace, workspaceLabel, workspaceLabelOf]
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return missions.filter((mission) => {
      if (statusFilter !== "all" && (mission.meta.status || "").toLowerCase() !== statusFilter) return false;
      const ws = mission.workspace || mission.meta.workspace_id || "";
      if (!allWorkspaces && workspace && ws !== workspace) return false;
      if (!q) return true;
      const haystack = [
        mission.meta.title,
        mission.meta.goal,
        mission.summary.next_action,
        ws,
        labelForWorkspace(ws),
        ...mission.participants,
        ...mission.summary.decisions,
        ...mission.summary.outcomes,
        ...mission.summary.open_questions,
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [missions, statusFilter, allWorkspaces, workspace, query, labelForWorkspace]);
  const groups = useMemo(() => groupMissions(filtered), [filtered]);

  const jobs = useMemo(() => jobsSwr.data || [], [jobsSwr.data]);
  const liveJobs = useMemo(() => jobs.filter(activeJob), [jobs]);
  const topicJobsByMission = useMemo(() => {
    const map = new Map<string, MissionJob[]>();
    for (const mission of filtered) {
      const taskRefs = missionTaskRefs(mission);
      map.set(mission.mission_id, liveJobs.filter((job) => job.mission_id === mission.mission_id || taskRefs.has(job.id)));
    }
    return map;
  }, [filtered, liveJobs]);
  const topicJobIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rows of topicJobsByMission.values()) rows.forEach((job) => ids.add(job.id));
    return ids;
  }, [topicJobsByMission]);
  const unattachedLiveJobs = useMemo(() => liveJobs.filter((job) => !topicJobIds.has(job.id)), [liveJobs, topicJobIds]);
  const threads = useMemo(() => a2aSwr.data?.threads || [], [a2aSwr.data]);
  const pendingThreads = useMemo(
    () => threads.filter((thread) => !["done", "failed", "dead_letter", "cancelled"].includes((thread.status || "").toLowerCase())),
    [threads]
  );

  const refresh = useCallback(async () => {
    setNote("");
    try {
      await Promise.all([missionsSwr.refresh(), jobsSwr.refresh(), a2aSwr.refresh()]);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [missionsSwr.refresh, jobsSwr.refresh, a2aSwr.refresh]);

  const cancelJob = useCallback(async (job: MissionJob) => {
    if (busyJob) return;
    setBusyJob(job.id);
    setNote("");
    try {
      await cancelMissionJob(instance, workspace, job.id);
      await jobsSwr.refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyJob("");
    }
  }, [busyJob, instance, workspace, jobsSwr.refresh]);

  const error = note || missionsSwr.error || (jobsSwr.error && workspace ? jobsSwr.error : "") || (a2aSwr.error && workspace ? a2aSwr.error : "");

  if (selected) {
    return (
      <MissionDetail
        instance={instance}
        workspace={workspace}
        missionId={selected}
        onBack={() => setSelected(null)}
        onChanged={() => void missionsSwr.refresh().catch(() => {})}
        workspaceLabel={workspaceLabel}
        workspaceLabelOf={workspaceLabelOf}
        sessions={sessions}
        onOpenSession={onOpenSession}
        onOpenTopicChat={onOpenTopicChat}
      />
    );
  }

  return (
    <SurfaceShell
      title={tr("Topics")}
      subtitle={allWorkspaces ? tr("all workspaces") : labelForWorkspace(workspace)}
      ariaLabel={tr("Topics overview")}
      actions={
        <button type="button" onClick={() => void refresh()} aria-label={tr("Refresh topics")} className={surfaceBtnClass}>
          <RefreshCw className="h-3.5 w-3.5" /> {tr("Refresh")}
        </button>
      }
      toolbar={
        <>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr("Search topics…")}
            aria-label={tr("Search topics")}
            data-testid="mission-search"
            className={surfaceInputClass}
          />
          <button
            type="button"
            aria-pressed={allWorkspaces}
            data-testid="mission-all-workspaces"
            onClick={() => setAllWorkspaces((v) => !v)}
            className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] max-md:min-h-10 max-md:px-2.5 uppercase tracking-wider transition-colors ${
              allWorkspaces
                ? "border-strong bg-hover text-ink-primary"
                : "border-subtle text-ink-dim hover:border-strong hover:text-ink-primary"
            }`}
          >
            {tr("All workspaces")}
          </button>
          <span className="flex items-center gap-1 no-scrollbar max-md:-mx-5 max-md:w-[calc(100%+2.5rem)] max-md:overflow-x-auto max-md:px-5" role="group" aria-label={tr("Status filter")}>
            {STATUS_FILTERS.map((key) => (
              <button
                key={key}
                type="button"
                data-status-filter={key}
                aria-pressed={statusFilter === key}
                onClick={() => setStatusFilter(key)}
                className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] max-md:min-h-10 max-md:px-2.5 uppercase tracking-wider transition-colors ${
                  statusFilter === key
                    ? "border-strong bg-hover text-ink-primary"
                    : "border-subtle text-ink-dim hover:border-strong hover:text-ink-primary"
                }`}
              >
                {tr(key)}
              </button>
            ))}
          </span>
        </>
      }
    >
      {error && <div className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500" role="alert">{error}</div>}
      {missionsSwr.isLoading && <div className="text-[11px] text-ink-dim">{tr("loading topics…")}</div>}

      {(unattachedLiveJobs.length > 0 || pendingThreads.length > 0) && (
        <SurfaceSection label={tr("Live Activity")} count={unattachedLiveJobs.length + pendingThreads.length} ariaLabel={tr("Live activity")}>
          <div className="flex flex-col gap-1.5" data-testid="missions-live-activity">
            {unattachedLiveJobs.map((job) => (
              <div key={`live-job-${job.id}`} data-live-job={job.id} className="flex min-w-0 items-center gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary">{clipText(job.prompt || job.goal || job.id, 80)}</span>
                <span className="shrink-0 text-[10px] uppercase text-ink-dim">{tr(job.status || "unknown")}</span>
                <button
                  type="button"
                  onClick={() => void cancelJob(job)}
                  disabled={!!busyJob}
                  aria-label={tr("Cancel job {id}", { id: job.id })}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-red-500 px-1.5 text-[10px] text-red-500 hover:bg-elevated disabled:opacity-50"
                >
                  <CircleSlash className="h-3 w-3" /> {tr("cancel")}
                </button>
              </div>
            ))}
            {pendingThreads.map((thread) => (
              <div key={`live-thread-${thread.conversation_id}`} data-live-thread={thread.conversation_id} className="flex min-w-0 items-center gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary">{thread.subject || thread.conversation_id}</span>
                <span className="shrink-0 text-[10px] uppercase text-ink-dim">{tr(thread.status || "unknown")}</span>
                <button
                  type="button"
                  onClick={() => onOpenInbox?.(workspace)}
                  aria-label={tr("Open inbox for thread {id}", { id: thread.conversation_id })}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-subtle px-1.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary"
                >
                  {tr("open inbox")} <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        </SurfaceSection>
      )}

      <MissionSection
        label={tr("Active & Needs You")}
        missions={[...groups.active, ...groups.blocked]}
        empty={tr("No active topics yet.")}
        onOpen={setSelected}
        labelForWorkspace={labelForWorkspace}
        sessions={sessions}
        onOpenSession={onOpenSession}
        onOpenTopicChat={onOpenTopicChat}
        topicJobsByMission={topicJobsByMission}
        cancelJob={(job) => void cancelJob(job)}
        busyJob={busyJob}
      />
      <MissionSection
        label={tr("Standing & Recurring")}
        missions={groups.standing}
        empty={tr("No standing or recurring topics.")}
        onOpen={setSelected}
        labelForWorkspace={labelForWorkspace}
        sessions={sessions}
        onOpenSession={onOpenSession}
        onOpenTopicChat={onOpenTopicChat}
        topicJobsByMission={topicJobsByMission}
        cancelJob={(job) => void cancelJob(job)}
        busyJob={busyJob}
      />
      <MissionSection
        label={tr("Completed / Archived")}
        missions={groups.done}
        empty={tr("No completed topics yet.")}
        onOpen={setSelected}
        labelForWorkspace={labelForWorkspace}
        sessions={sessions}
        onOpenSession={onOpenSession}
        onOpenTopicChat={onOpenTopicChat}
        topicJobsByMission={topicJobsByMission}
        cancelJob={(job) => void cancelJob(job)}
        busyJob={busyJob}
      />

    </SurfaceShell>
  );
}

export default MissionsOverview;
