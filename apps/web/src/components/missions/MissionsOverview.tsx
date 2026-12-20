import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Lock, RefreshCw } from "lucide-react";
import type { KlankerInstance } from "../../types/klanker";
import { listMissions, type Mission } from "../../services/missions";
import { listMissionJobs } from "../../services/missionControl";
import { swrKey, useSWR } from "../../services/swrCache";
import { clipText, groupMissions, missionStatusClass, missionTimeText } from "./missionFormat";
import { MissionDetail } from "./MissionDetail";

const MissionControlPanel = React.lazy(() => import("../MissionControlPanel"));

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
};

const STATUS_FILTERS = ["all", "active", "waiting", "blocked", "done", "archived"] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

function MissionRow({ mission, onOpen }: { mission: Mission; onOpen: (id: string) => void }) {
  const meta = mission.meta;
  const taskCount = mission.links.filter((l) => (l.kind || "").toLowerCase() === "task").length;
  const ws = mission.workspace || meta.workspace_id || "";
  return (
    <button
      type="button"
      onClick={() => onOpen(mission.mission_id)}
      data-mission-row={mission.mission_id}
      data-mission-status={meta.status}
      className="flex w-full min-w-0 flex-col gap-1 rounded-md border border-subtle bg-surface-raised px-2 py-1.5 text-left hover:bg-elevated"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary" title={meta.title}>
          {clipText(meta.title || mission.mission_id, 90)}
        </span>
        {taskCount > 0 && <span className="shrink-0 text-[10px] text-ink-dim">{taskCount} task{taskCount === 1 ? "" : "s"}</span>}
        {ws && <span className="shrink-0 truncate rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim">{ws}</span>}
        {(meta.title_locked || meta.status_locked) && <Lock className="h-3 w-3 shrink-0 text-ink-dim" aria-label="locked" />}
        <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${missionStatusClass(meta.status)}`}>
          {meta.status || "unknown"}
        </span>
      </span>
      {(mission.summary.next_action || mission.participants.length > 0) && (
        <span className="flex min-w-0 items-center gap-1.5 text-[10px] text-ink-dim">
          {mission.summary.next_action && <span className="min-w-0 flex-1 truncate">next: {mission.summary.next_action}</span>}
          {mission.participants.slice(0, 4).map((p) => (
            <span key={p} className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">{p}</span>
          ))}
        </span>
      )}
    </button>
  );
}

function MissionSection({
  label,
  missions,
  empty,
  onOpen,
}: {
  label: string;
  missions: Mission[];
  empty: string;
  onOpen: (id: string) => void;
}) {
  return (
    <section className="flex flex-col gap-1.5" aria-label={label}>
      <div className="text-[10px] uppercase tracking-wider text-ink-dim">{label}</div>
      {missions.length === 0 ? (
        <div className="rounded-md border border-subtle bg-surface-raised px-3 py-3 text-center text-[11px] text-ink-dim">{empty}</div>
      ) : (
        <div className="flex flex-col gap-1">
          {missions.map((mission) => (
            <MissionRow key={mission.mission_id} mission={mission} onOpen={onOpen} />
          ))}
        </div>
      )}
    </section>
  );
}

/** Curated missions overview (klanker MISSION-3): Active/Blocked plus
 *  Recent/Done lanes over the host-wide mission projection, with unlinked
 *  workspace jobs surfaced as task-like rows. Lazy-mounted behind the
 *  builtin missions tab so the entry bundle never pays for it. */
export function MissionsOverview({
  instance,
  workspace,
  onOpenInbox,
  onEditSpecialist,
  onNewSpecialist,
  focusMissionId = null,
  onMissionFocusConsumed,
}: Props) {
  const [tab, setTab] = useState<"missions" | "jobs">("missions");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [workspaceFilter, setWorkspaceFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!focusMissionId) return;
    setTab("missions");
    setSelected(focusMissionId);
    onMissionFocusConsumed?.();
  }, [focusMissionId, onMissionFocusConsumed]);

  const missionsKey = swrKey(instance.id, workspace, "missions");
  const jobsKey = swrKey(instance.id, workspace, "mission-jobs");
  const missionsSwr = useSWR(missionsKey, () => listMissions(instance), { ttlMs: 15_000, persist: "session" });
  const jobsSwr = useSWR(jobsKey, () => listMissionJobs(instance, workspace), {
    ttlMs: 15_000,
    persist: "session",
    enabled: !!workspace,
  });

  const missions = useMemo(() => missionsSwr.data || [], [missionsSwr.data]);
  const workspaceChoices = useMemo(() => {
    const out = new Set<string>();
    if (workspace) out.add(workspace);
    for (const mission of missions) {
      const ws = mission.workspace || mission.meta.workspace_id || "";
      if (ws) out.add(ws);
    }
    return [...out].sort((a, b) => a.localeCompare(b));
  }, [missions, workspace]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return missions.filter((mission) => {
      if (statusFilter !== "all" && (mission.meta.status || "").toLowerCase() !== statusFilter) return false;
      const ws = mission.workspace || mission.meta.workspace_id || "";
      if (workspaceFilter !== "all" && ws !== workspaceFilter) return false;
      if (!q) return true;
      const haystack = [
        mission.meta.title,
        mission.meta.goal,
        mission.summary.next_action,
        ws,
        ...mission.participants,
        ...mission.summary.decisions,
        ...mission.summary.outcomes,
        ...mission.summary.open_questions,
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [missions, statusFilter, workspaceFilter, query]);
  const groups = useMemo(() => groupMissions(filtered), [filtered]);

  // Jobs not referenced by any mission task link surface as unlinked
  // task-like rows — they are operator-visible work without a curated home.
  const unlinkedJobs = useMemo(() => {
    const linked = new Set<string>();
    for (const mission of missions) {
      for (const link of mission.links) {
        if ((link.kind || "").toLowerCase() === "task") linked.add(link.ref);
      }
    }
    return (jobsSwr.data || []).filter((job) => !linked.has(job.id) && ["queued", "running"].includes((job.status || "").toLowerCase()));
  }, [missions, jobsSwr.data]);

  const refresh = useCallback(async () => {
    setNote("");
    try {
      await Promise.all([missionsSwr.refresh(), jobsSwr.refresh()]);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [missionsSwr.refresh, jobsSwr.refresh]);

  const error = note || missionsSwr.error || (jobsSwr.error && workspace ? jobsSwr.error : "");

  if (tab === "jobs") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <TabBar tab={tab} setTab={setTab} />
        <React.Suspense fallback={<div className="p-3 font-mono text-[11px] text-ink-dim">loading jobs & swarm…</div>}>
          <MissionControlPanel
            instance={instance}
            workspace={workspace}
            onOpenInbox={onOpenInbox}
            onEditSpecialist={onEditSpecialist}
            onNewSpecialist={onNewSpecialist}
          />
        </React.Suspense>
      </div>
    );
  }

  if (selected) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <TabBar tab={tab} setTab={setTab} />
        <MissionDetail
          instance={instance}
          workspace={workspace}
          missionId={selected}
          onBack={() => setSelected(null)}
          onChanged={() => void missionsSwr.refresh().catch(() => {})}
          onOpenJobs={() => setTab("jobs")}
        />
      </div>
    );
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-surface p-3 font-mono text-xs" aria-label="Missions overview">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-[0.2em] text-ink-dim">missions</div>
          <div className="truncate text-[12px] text-ink-primary">{workspaceFilter === "all" ? "all workspaces" : workspaceFilter}</div>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          aria-label="Refresh missions"
          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-strong text-ink-muted hover:text-ink-primary"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      <TabBar tab={tab} setTab={setTab} />

      <div className="flex min-w-0 items-center gap-1.5">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="search missions…"
          aria-label="Search missions"
          data-testid="mission-search"
          className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-2 py-1 text-[11px] text-ink-primary"
        />
        <select
          value={workspaceFilter}
          onChange={(e) => setWorkspaceFilter(e.target.value)}
          aria-label="Workspace filter"
          data-testid="mission-workspace-filter"
          className="shrink-0 rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary"
        >
          <option value="all">all workspaces</option>
          {workspaceChoices.map((ws) => (
            <option key={ws} value={ws}>{ws}</option>
          ))}
        </select>
      </div>

      <div className="flex items-center gap-1" role="group" aria-label="Status filter">
        {STATUS_FILTERS.map((key) => (
          <button
            key={key}
            type="button"
            data-status-filter={key}
            aria-pressed={statusFilter === key}
            onClick={() => setStatusFilter(key)}
            className={`rounded-md px-2 py-0.5 text-[10px] capitalize transition-colors ${statusFilter === key ? "bg-elevated text-ink-primary" : "text-ink-dim hover:text-ink-primary"}`}
          >
            {key}
          </button>
        ))}
      </div>

      {error && <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500" role="alert">{error}</div>}
      {missionsSwr.isLoading && <div className="text-[11px] text-ink-dim">loading missions…</div>}

      <MissionSection label="active missions" missions={groups.active} empty="no active missions." onOpen={setSelected} />
      {groups.blocked.length > 0 && (
        <MissionSection label="blocked / waiting" missions={groups.blocked} empty="" onOpen={setSelected} />
      )}
      <MissionSection label="recent / done" missions={groups.done} empty="no completed missions yet." onOpen={setSelected} />

      {unlinkedJobs.length > 0 && (workspaceFilter === "all" || workspaceFilter === workspace) && (
        <section className="flex flex-col gap-1.5" aria-label="Unlinked active jobs">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">unlinked active jobs</div>
          <div className="flex flex-col gap-1">
            {unlinkedJobs.map((job) => (
              <div key={job.id} data-unlinked-job={job.id} className="flex min-w-0 items-center gap-2 rounded-md border border-dashed border-subtle bg-surface-raised px-2 py-1.5">
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary">{clipText(job.prompt || job.goal || job.id, 80)}</span>
                <span className="shrink-0 text-[10px] uppercase text-ink-dim">{job.status}</span>
                <span className="shrink-0 text-[10px] text-ink-dim">{missionTimeText(job.updated_at || job.created_at)}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </section>
  );
}

function TabBar({ tab, setTab }: { tab: "missions" | "jobs"; setTab: (t: "missions" | "jobs") => void }) {
  return (
    <div className="flex items-center gap-1 border-b border-subtle px-3 pb-1 pt-2 font-mono text-xs" role="tablist" aria-label="Mission surface sections" data-testid="missions-surface-tabs">
      {(["missions", "jobs"] as const).map((key) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={tab === key}
          data-missions-tab={key}
          onClick={() => setTab(key)}
          className={`rounded-md px-2.5 py-1 text-[11px] capitalize transition-colors ${tab === key ? "bg-elevated text-ink-primary" : "text-ink-dim hover:text-ink-primary"}`}
        >
          {key === "jobs" ? "jobs & swarm" : key}
        </button>
      ))}
    </div>
  );
}

export default MissionsOverview;
