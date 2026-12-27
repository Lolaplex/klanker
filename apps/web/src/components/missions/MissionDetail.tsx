import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, CircleSlash, ExternalLink, Eye, Lock, LockOpen, MessageSquare, MoreHorizontal } from "lucide-react";
import type { ArtifactRef, KlankerInstance } from "../../types/klanker";
import {
  dismissMission,
  getMission,
  listMissions,
  mergeMission,
  moveMissionLink,
  patchMission,
  splitMission,
  missionSessionIds,
  type MissionLink,
  type MissionMilestone,
} from "../../services/missions";
import { invalidateSWRDomain, swrKey, useSWR } from "../../services/swrCache";
import { dialogs } from "../../services/dialogs";
import { api, fetchArtifact } from "../../services/api";
import { cancelMissionJob, listMissionJobs, type MissionJob } from "../../services/missionControl";
import { clipText, groupLinks, missionStatusClass, missionTimeText, transcriptEvidenceSnippet } from "./missionFormat";
import { JobTimeline } from "./JobTimeline";
import { TopicField, type FieldNode } from "../TopicField";
import { jobNode, jobSessionOf } from "../../services/jobRows";
import { SurfaceShell, surfaceBtnClass, surfaceIconBtnClass } from "../SurfaceShell";
import { t as tr, useI18n } from "../../i18n";
import type { SessionRow } from "../KlankerList";

const MISSION_STATUSES = ["active", "waiting", "blocked", "done", "archived"] as const;

type Props = {
  instance: KlankerInstance;
  workspace: string;
  missionId: string;
  onBack: () => void;
  onChanged?: () => void;
  /** Escape hatch into the legacy jobs/swarm operator surface. */
  onOpenJobs?: () => void;
  /** Outer surface tabs injected by the missions overview. */
  toolbar?: ReactNode;
  workspaceLabel?: string;
  workspaceLabelOf?: (workspaceId: string) => string;
  sessions?: SessionRow[];
  onOpenSession?: (sessionId: string, missionId?: string, missionTitle?: string, workspace?: string, specialist?: string) => void;
  onOpenTopicChat?: (missionId: string, primarySession?: string) => void;
};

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

function BriefList({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr(label)}</div>
      <ul className="flex flex-col gap-0.5 pl-3">
        {items.map((item, idx) => (
          <li key={idx} className="list-disc text-[11px] text-ink-secondary">{item}</li>
        ))}
      </ul>
    </div>
  );
}

function artifactWireRef(workspace: string, ref: string): ArtifactRef {
  const id = ref.trim();
  return {
    id,
    name: id.split(/[\\/]/).pop() || id,
    url: `/v1/workspaces/${encodeURIComponent(workspace)}/artifacts/${encodeURIComponent(id)}`,
  };
}

async function openMissionArtifact(instance: KlankerInstance, workspace: string, ref: string): Promise<void> {
  const clean = ref.trim();
  if (!clean) throw new Error("artifact ref is empty");
  if (/^https?:\/\//i.test(clean)) {
    window.open(clean, "_blank", "noopener");
    return;
  }
  const wireRef = artifactWireRef(workspace, clean);
  const res = await fetchArtifact(instance, wireRef);
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  window.open(objectUrl, "_blank", "noopener");
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

function evidenceKindFor(ref: string, taskRefs: Set<string>, artifactRefs: Set<string>): "task" | "artifact" | "thread" {
  if (taskRefs.has(ref)) return "task";
  if (artifactRefs.has(ref)) return "artifact";
  return "thread";
}

function EvidenceSnippet({
  instance,
  workspace,
  reference,
  kind,
  job,
}: {
  instance: KlankerInstance;
  workspace: string;
  reference: string;
  kind: "task" | "artifact" | "thread";
  job?: MissionJob;
}) {
  const evidenceKey = swrKey(instance.id, workspace, `missions:evidence:${kind}:${reference}`);
  const evidenceSwr = useSWR(evidenceKey, async () => {
    if (kind === "task") {
      if (!job) throw new Error(`task evidence unavailable: ${reference}`);
      return [
        `status: ${job.status || "unknown"}`,
        job.prompt ? `prompt: ${job.prompt}` : "",
        job.summary || job.result ? `result: ${job.summary || String(job.result || "")}` : "",
      ].filter(Boolean).join("\n");
    }
    if (kind === "artifact") {
      return `artifact evidence: ${reference}\nOpen the artifact from Tasks & artifacts below.`;
    }
    const transcript = await api.exportSession(instance, workspace, reference, "md");
    if (!transcript) throw new Error(`trace evidence unavailable: ${reference}`);
    return transcriptEvidenceSnippet(transcript);
  }, { ttlMs: 60_000, persist: "session" });

  return (
    <div className="flex flex-col gap-0.5" data-evidence-snippet={reference}>
      <div className="truncate text-[10px] uppercase tracking-wider text-ink-dim" title={reference}>
        {kind} {tr("evidence:")} {reference}
      </div>
      {evidenceSwr.isLoading ? (
        <div className="text-[10px] text-ink-dim">{tr("loading evidence…")}</div>
      ) : evidenceSwr.error ? (
        <div className="text-[10px] text-red-500" role="alert">{evidenceSwr.error}</div>
      ) : (
        <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded border border-subtle bg-surface px-1.5 py-1 text-[10px] text-ink-secondary">{evidenceSwr.data || ""}</pre>
      )}
    </div>
  );
}

function MilestoneRow({
  milestone,
  evidenceLinks,
  instance,
  workspace,
  jobsById,
  taskRefs,
  artifactRefs,
}: {
  milestone: MissionMilestone;
  evidenceLinks: MissionLink[];
  instance: KlankerInstance;
  workspace: string;
  jobsById: Map<string, MissionJob>;
  taskRefs: Set<string>;
  artifactRefs: Set<string>;
}) {
  const [open, setOpen] = useState(false);
  const refs = useMemo(() => {
    const out: string[] = [];
    for (const ref of [milestone.evidence_ref || "", ...evidenceLinks.map((l) => l.ref)]) {
      if (ref && !out.includes(ref)) out.push(ref);
    }
    return out;
  }, [milestone.evidence_ref, evidenceLinks]);
  const hasEvidence = refs.length > 0;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-subtle bg-surface-raised px-2 py-1.5" data-milestone={milestone.id}>
      <div className="flex min-w-0 items-center gap-2">
        {hasEvidence ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={tr("Evidence for milestone {id}", { id: milestone.id })}
            data-evidence-toggle={milestone.id}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-dim hover:text-ink-primary"
          >
            {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
        ) : (
          <span className="inline-block h-5 w-5 shrink-0" />
        )}
        <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">{milestone.kind}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-primary" title={milestone.text}>{clipText(milestone.text, 120)}</span>
        <span className="shrink-0 text-[10px] text-ink-dim">{missionTimeText(milestone.ts)}</span>
      </div>
      {open && hasEvidence && (
        <div className="ml-7 flex flex-col gap-1 border-l border-subtle pl-2" data-evidence-panel={milestone.id}>
          {refs.map((ref) => {
            const kind = evidenceKindFor(ref, taskRefs, artifactRefs);
            return (
              <EvidenceSnippet
                key={ref}
                instance={instance}
                workspace={workspace}
                reference={ref}
                kind={kind}
                job={jobsById.get(ref)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function LinkRow({
  link,
  selectable,
  selected,
  onToggle,
  onMove,
  moving,
  job,
  onOpenArtifact,
  onInspectJob,
  onCancelJob,
  cancelling,
}: {
  link: MissionLink;
  selectable: boolean;
  selected: boolean;
  onToggle: (id: string) => void;
  onMove: (link: MissionLink) => void;
  moving: boolean;
  job?: MissionJob;
  onOpenArtifact?: (link: MissionLink) => void;
  onInspectJob?: (job: MissionJob) => void;
  onCancelJob?: (job: MissionJob) => void;
  cancelling?: boolean;
}) {
  const kind = (link.kind || "").toLowerCase();
  const activeJob = job && ["queued", "running", "waiting"].includes((job.status || "").toLowerCase());
  const label = kind === "task" && job ? (job.prompt || job.goal || job.id) : link.ref;
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface-raised px-2 py-1" data-link={link.id} data-link-kind={link.kind}>
      {selectable && (
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggle(link.id)}
          aria-label={tr("Select link {id}", { id: link.id })}
          className="h-3 w-3 shrink-0 accent-current"
        />
      )}
      <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary" title={label}>{clipText(label, 100)}</span>
      <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-dim">{link.kind}</span>
      {job && (
        <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted" data-job-status={job.status}>
          {job.status}
        </span>
      )}
      {kind === "artifact" && onOpenArtifact && (
        <button
          type="button"
          onClick={() => onOpenArtifact(link)}
          aria-label={tr("Open artifact {ref}", { ref: link.ref })}
          data-open-artifact={link.id}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
        >
          <ExternalLink className="h-3 w-3" />
        </button>
      )}
      {job && onInspectJob && (
        <button
          type="button"
          onClick={() => onInspectJob(job)}
          aria-label={tr("Inspect job {id}", { id: job.id })}
          data-inspect-job={job.id}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
        >
          <Eye className="h-3 w-3" />
        </button>
      )}
      {job && activeJob && onCancelJob && (
        <button
          type="button"
          onClick={() => onCancelJob(job)}
          disabled={cancelling}
          aria-label={tr("Cancel job {id}", { id: job.id })}
          data-cancel-job={job.id}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-red-500 hover:text-red-400 disabled:opacity-50"
        >
          <CircleSlash className="h-3 w-3" />
        </button>
      )}
      <button
        type="button"
        onClick={() => onMove(link)}
        disabled={moving}
        aria-label={tr("Move link {id}", { id: link.id })}
        className="shrink-0 rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
      >
        {tr("move")}
      </button>
    </div>
  );
}

/** Mission detail: executive brief, curated timeline with collapsible
 *  evidence drilldown, grouped tasks/artifacts, participants and the ···
 *  manual-correction menu (merge/split/move-link/lock/dismiss). */
export function MissionDetail({ instance, workspace, missionId, onBack, onChanged, onOpenJobs, toolbar, workspaceLabel, workspaceLabelOf, sessions, onOpenSession, onOpenTopicChat }: Props) {
  useI18n();
  const detailKey = swrKey(instance.id, workspace, `missions:detail:${missionId}`);
  const missionsKey = swrKey(instance.id, workspace, "missions");
  const swr = useSWR(detailKey, () => getMission(instance, missionId), { ttlMs: 15_000, persist: "session" });
  const listSwr = useSWR(missionsKey, () => listMissions(instance), {
    ttlMs: 15_000,
    persist: "session",
  });

  const mission = swr.data;
  const missionWorkspace = mission?.workspace || mission?.meta.workspace_id || workspace;
  const missionWorkspaceLabel = resolveWorkspaceLabel(missionWorkspace, workspace, workspaceLabel, workspaceLabelOf);
  const jobsKey = swrKey(instance.id, missionWorkspace, `missions:detail:jobs:${missionId}`);
  const jobsSwr = useSWR(jobsKey, () => listMissionJobs(instance, missionWorkspace), {
    ttlMs: 4_000,
    refreshIntervalMs: 4_000,
    persist: "session",
    enabled: !!missionWorkspace,
  });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyJob, setBusyJob] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [mode, setMode] = useState<"" | "merge" | "split" | "move">("");
  const [mergeTarget, setMergeTarget] = useState("");
  const [splitTitle, setSplitTitle] = useState("");
  const [moveTarget, setMoveTarget] = useState("");
  const [moveLinkSel, setMoveLinkSel] = useState<MissionLink | null>(null);
  const [selectedLinks, setSelectedLinks] = useState<string[]>([]);
  const [editTitle, setEditTitle] = useState<string | null>(null);
  const [editGoal, setEditGoal] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const links = useMemo(() => groupLinks(mission?.links || []), [mission]);
  const jobsById = useMemo(() => new Map((jobsSwr.data || []).map((job) => [job.id, job])), [jobsSwr.data]);
  const taskRefs = useMemo(
    () => new Set((mission?.links || []).filter((l) => (l.kind || "").toLowerCase() === "task").map((l) => l.ref)),
    [mission]
  );
  const artifactRefs = useMemo(
    () => new Set((mission?.links || []).filter((l) => (l.kind || "").toLowerCase() === "artifact").map((l) => l.ref)),
    [mission]
  );
  const missionJobs = useMemo(() => {
    const rows = jobsSwr.data || [];
    return rows.filter((job) => job.mission_id === missionId || taskRefs.has(job.id));
  }, [jobsSwr.data, missionId, taskRefs]);
  const otherMissions = useMemo(
    () => (listSwr.data || []).filter((m) => m.mission_id !== missionId && (m.meta.status || "").toLowerCase() !== "archived"),
    [listSwr.data, missionId]
  );
  const evidenceByMilestone = useMemo(() => {
    // Evidence links whose ref matches a milestone evidence_ref attach to
    // that milestone's drilldown; unattached evidence stays in the panel.
    const map = new Map<string, MissionLink[]>();
    for (const ms of mission?.milestones || []) {
      if (!ms.evidence_ref) continue;
      const hits = (mission?.links || []).filter(
        (l) => ["evidence", "thread"].includes((l.kind || "").toLowerCase()) && l.ref === ms.evidence_ref
      );
      if (hits.length) map.set(ms.id, hits);
    }
    return map;
  }, [mission]);

  const afterMutation = useCallback(async () => {
    invalidateSWRDomain("missions");
    try {
      await swr.refresh();
    } catch {
      // refresh failure surfaces through swr.error below
    }
    onChanged?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [swr.refresh, onChanged]);

  const run = useCallback(
    async (fn: () => Promise<unknown>, afterwards?: () => void) => {
      if (busy) return;
      setBusy(true);
      setNote("");
      try {
        await fn();
        afterwards?.();
        await afterMutation();
      } catch (e) {
        setNote(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [busy, afterMutation]
  );

  const patch = useCallback(
    (body: Parameters<typeof patchMission>[2]) =>
      run(() => patchMission(instance, missionId, body), () => {
        setEditTitle(null);
        setEditGoal(null);
      }),
    [run, instance, missionId]
  );

  const openArtifact = useCallback((link: MissionLink) => {
    setNote("");
    void openMissionArtifact(instance, missionWorkspace, link.ref).catch((e) => {
      setNote(e instanceof Error ? e.message : String(e));
    });
  }, [instance, missionWorkspace]);

  const cancelJob = useCallback((job: MissionJob) => {
    if (busyJob) return;
    setBusyJob(job.id);
    setNote("");
    void cancelMissionJob(instance, missionWorkspace, job.id)
      .then(() => jobsSwr.refresh())
      .catch((e) => setNote(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusyJob(""));
  }, [busyJob, instance, missionWorkspace, jobsSwr.refresh]);

  const inspectJob = useCallback((job: MissionJob) => {
    if (job.specialist_id && onOpenSession) onOpenSession(jobSessionOf(job), missionId, job.title || job.id, workspace, job.specialist_id);
    else onOpenJobs?.();
  }, [onOpenJobs, onOpenSession, missionId]);
  const lights = useMemo<FieldNode[]>(() => [
    ...missionJobs.map(jobNode),
    ...(mission ? missionSessionIds(mission) : [])
      .filter((id) => !id.startsWith("a2a-") && !missionJobs.some((job) => job.id === id))
      .map((id) => ({ id, label: tr("Chat"), state: "idle" as const })),
  ], [missionJobs, mission]);

  const toggleLink = useCallback((id: string) => {
    setSelectedLinks((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }, []);

  const error = note || swr.error || jobsSwr.error;

  if (!mission && swr.isLoading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-main p-5 font-mono text-xs">
        <button type="button" onClick={onBack} className="inline-flex w-fit items-center gap-1 text-[11px] text-ink-muted hover:text-ink-primary">
          <ArrowLeft className="h-3 w-3" /> {tr("back")}
        </button>
        <div className="text-[11px] text-ink-dim">{tr("loading mission…")}</div>
      </div>
    );
  }

  if (!mission) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-main p-5 font-mono text-xs">
        <button type="button" onClick={onBack} className="inline-flex w-fit items-center gap-1 text-[11px] text-ink-muted hover:text-ink-primary">
          <ArrowLeft className="h-3 w-3" /> {tr("back")}
        </button>
        <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500" role="alert">
          {error || tr("mission not found: {id}", { id: missionId })}
        </div>
      </div>
    );
  }

  const meta = mission.meta;
  const sessionIds = missionSessionIds(mission);
  const openPrimaryChat = () => {
    if (onOpenTopicChat) onOpenTopicChat(missionId, mission.primary_session);
    else onOpenSession?.(mission.primary_session || "", missionId, meta.title);
  };
  const openSession = (sid: string) => {
    if (onOpenSession) onOpenSession(sid, missionId, meta.title);
    else onOpenTopicChat?.(missionId, sid);
  };

  return (
    <SurfaceShell
      kicker={tr("Topic")}
      title={meta.title || missionId}
      subtitle={missionWorkspaceLabel || undefined}
      ariaLabel={`${tr("Topic")}: ${meta.title || missionId}`}
      toolbar={toolbar}
      actions={
        <>
          <button type="button" onClick={onBack} aria-label={tr("Back to topics")} className={surfaceBtnClass}>
            <ArrowLeft className="h-3.5 w-3.5" /> {tr("Topics")}
          </button>
          {(onOpenTopicChat || onOpenSession) && (
            <button type="button" onClick={openPrimaryChat} data-testid="mission-detail-open-chat" className={surfaceBtnClass}>
              <MessageSquare className="h-3.5 w-3.5" /> {tr("Open chat")}
            </button>
          )}
          <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={tr("Mission actions")}
            aria-expanded={menuOpen}
            data-testid="mission-actions-menu"
            className={surfaceIconBtnClass}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
          {menuOpen && (
            <div className="absolute right-0 top-8 z-20 flex w-44 flex-col gap-0.5 rounded-md border border-strong bg-surface-raised p-1 shadow-lg" role="menu">
              <button type="button" role="menuitem" data-testid="mission-menu-merge" className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated" onClick={() => { setMode("merge"); setMenuOpen(false); }}>
                {tr("merge into…")}
              </button>
              <button type="button" role="menuitem" data-testid="mission-menu-split" className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated" onClick={() => { setMode(mode === "split" ? "" : "split"); setMenuOpen(false); }}>
                {tr("split selected links…")}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="mission-menu-lock-title"
                className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  void patch({ title_locked: !meta.title_locked });
                }}
              >
                {tr(meta.title_locked ? "unlock title" : "lock title")}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="mission-menu-lock-status"
                className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  void patch({ status_locked: !meta.status_locked });
                }}
              >
                {tr(meta.status_locked ? "unlock status" : "lock status")}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="mission-menu-close-reopen"
                className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  void patch({ status: meta.status === "done" ? "active" : "done" });
                }}
              >
                {tr(meta.status === "done" ? "reopen mission" : "close mission")}
              </button>
              {meta.status !== "archived" && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="mission-menu-archive"
                  className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated disabled:opacity-50"
                  disabled={busy}
                  onClick={() => {
                    setMenuOpen(false);
                    void patch({ status: "archived" });
                  }}
                >
                  {tr("archive mission")}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                data-testid="mission-menu-dismiss"
                className="rounded px-2 py-1 text-left text-[11px] text-red-500 hover:bg-elevated disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  void (async () => {
                    if (!(await dialogs.confirm(tr("Dismiss mission \"{title}\"? It is archived, never deleted.", { title: meta.title || missionId }), { danger: true }))) return;
                    await run(() => dismissMission(instance, missionId), () => onBack());
                  })();
                }}
              >
                {tr("dismiss mission")}
              </button>
            </div>
          )}
          </div>
        </>
      }
    >

      {error && <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500" role="alert">{error}</div>}

      {lights.length > 0 ? (
        <TopicField
          nodes={lights}
          label={tr("{done} of {total} jobs finished", {
            done: missionJobs.filter((job) => job.status === "done").length,
            total: missionJobs.length,
          })}
          onOpen={(id) => {
            const job = missionJobs.find((row) => row.id === id);
            if (job) inspectJob(job);
            else openSession(id);
          }}
        />
      ) : null}

      {/* Executive brief */}
      <section className="flex flex-col gap-2 rounded-md border border-strong bg-surface p-2.5" aria-label={tr("Executive brief")}>
        <div className="flex min-w-0 items-center gap-2">
          {editTitle === null ? (
            <button
              type="button"
              onClick={() => setEditTitle(meta.title || "")}
              className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold text-ink-primary"
              title={tr("edit title")}
              data-testid="mission-title"
            >
              {meta.title || missionId}
            </button>
          ) : (
            <input
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && editTitle.trim()) void patch({ title: editTitle.trim(), title_locked: true });
                if (e.key === "Escape") setEditTitle(null);
              }}
              onBlur={() => {
                if (editTitle.trim() && editTitle.trim() !== meta.title) void patch({ title: editTitle.trim(), title_locked: true });
                else setEditTitle(null);
              }}
              aria-label={tr("Mission title")}
              data-testid="mission-title-input"
              className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-0.5 text-[13px] text-ink-primary"
              autoFocus
            />
          )}
          {meta.title_locked && <Lock className="h-3 w-3 shrink-0 text-ink-dim" aria-label={tr("title locked")} />}
          {missionWorkspace && (
            <span
              className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim"
              data-testid="mission-workspace-badge"
              data-workspace-id={missionWorkspace}
              title={missionWorkspace}
            >
              {missionWorkspaceLabel}
            </span>
          )}
          <select
            value={meta.status}
            onChange={(e) => void patch({ status: e.target.value })}
            disabled={busy}
            aria-label={tr("Mission status")}
            data-testid="mission-status-select"
            className={`shrink-0 rounded-full border bg-surface px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${missionStatusClass(meta.status)}`}
          >
            {MISSION_STATUSES.map((s) => (
              <option key={s} value={s}>{tr(s)}</option>
            ))}
          </select>
          {meta.status_locked && <Lock className="h-3 w-3 shrink-0 text-ink-dim" aria-label={tr("status locked")} />}
          {!meta.title_locked && !meta.status_locked && <LockOpen className="h-3 w-3 shrink-0 text-ink-dim" aria-label={tr("unlocked")} />}
        </div>
        {editGoal === null ? (
          <button
            type="button"
            onClick={() => setEditGoal(meta.goal || "")}
            className="whitespace-pre-wrap break-words text-left text-[11px] text-ink-secondary"
            title={tr("edit goal")}
            data-testid="mission-goal"
          >
            {meta.goal || tr("no goal recorded — click to add one.")}
          </button>
        ) : (
          <textarea
            value={editGoal}
            onChange={(e) => setEditGoal(e.target.value)}
            onBlur={() => {
              if (editGoal !== meta.goal) void patch({ goal: editGoal });
              else setEditGoal(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditGoal(null);
            }}
            aria-label={tr("Mission goal")}
            data-testid="mission-goal-input"
            rows={3}
            className="w-full rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary"
            autoFocus
          />
        )}
        <BriefList label={tr("decisions")} items={mission.summary.decisions} />
        <BriefList label={tr("outcomes")} items={mission.summary.outcomes} />
        <BriefList label={tr("open questions")} items={mission.summary.open_questions} />
        {mission.summary.next_action && (
          <div className="flex flex-col gap-0.5">
            <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("next action")}</div>
            <div className="text-[11px] text-accent" data-testid="mission-next-action">{mission.summary.next_action}</div>
          </div>
        )}
        {mission.participants.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" aria-label={tr("Participants")}>
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("participants")}</span>
            {mission.participants.map((p) => (
              <span key={p} className="rounded-full border border-strong px-1.5 py-0.5 text-[9px] text-ink-muted">{p}</span>
            ))}
          </div>
        )}
      </section>

      {/* Topic chats */}
      <section className="flex flex-col gap-1.5 rounded-md border border-subtle bg-surface/60 p-2.5" data-testid="mission-detail-chats" aria-label={tr("Topic chats")}>
        <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Chats")}</div>
        {sessionIds.length === 0 ? (
          <div className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface-raised px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate text-[11px] text-ink-dim">{tr("No chats linked yet — open a chat to start.")}</span>
            {onOpenTopicChat && (
              <button
                type="button"
                onClick={openPrimaryChat}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-subtle px-1.5 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary"
              >
                <MessageSquare className="h-3 w-3" /> {tr("Open chat")}
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {sessionIds.map((sid) => (
              <button
                key={sid}
                type="button"
                onClick={() => openSession(sid)}
                data-testid={`mission-detail-session-${sid}`}
                className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface-raised px-2 py-1.5 text-left transition-colors hover:border-strong"
                title={sid}
              >
                <MessageSquare className="h-3 w-3 shrink-0 text-ink-dim" />
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary">
                  {sessionLabelFor(sid, meta.title, mission.primary_session, sessions)}
                </span>
                <span className="shrink-0 text-[10px] text-ink-dim">{tr("Open chat")}</span>
                <ArrowRight className="h-3 w-3 shrink-0 text-ink-dim" />
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Merge / split / move forms */}
      {mode === "merge" && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-500 bg-surface-raised p-2" data-testid="mission-merge-form">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("merge this mission into")}</div>
          <div className="flex items-center gap-1.5">
            <select value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)} aria-label={tr("Merge target")} className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary">
              <option value="">{tr("choose target…")}</option>
              {otherMissions.map((m) => (
                <option key={m.mission_id} value={m.mission_id}>{m.meta.title || m.mission_id}</option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || !mergeTarget}
              data-testid="mission-merge-confirm"
              onClick={() => {
                void (async () => {
                  if (!(await dialogs.confirm(tr("Merge \"{title}\" into the target mission? This mission is archived.", { title: meta.title }), { danger: true }))) return;
                  await run(() => mergeMission(instance, missionId, mergeTarget), () => {
                    setMode("");
                    onBack();
                  });
                })();
              }}
              className="rounded-md border border-amber-500 px-2 py-1 text-[10px] text-amber-500 hover:bg-elevated disabled:opacity-50"
            >
              {tr("merge")}
            </button>
            <button type="button" onClick={() => setMode("")} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-muted">{tr("cancel")}</button>
          </div>
        </div>
      )}
      {mode === "split" && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-500 bg-surface-raised p-2" data-testid="mission-split-form">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">
            {tr(selectedLinks.length === 1 ? "split {count} selected link into a new mission" : "split {count} selected links into a new mission", { count: selectedLinks.length })}
          </div>
          <div className="flex items-center gap-1.5">
            <input
              value={splitTitle}
              onChange={(e) => setSplitTitle(e.target.value)}
              placeholder={tr("new mission title")}
              aria-label={tr("Split title")}
              data-testid="mission-split-title"
              className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary"
            />
            <button
              type="button"
              disabled={busy || selectedLinks.length === 0 || !splitTitle.trim()}
              data-testid="mission-split-confirm"
              onClick={() =>
                void run(() => splitMission(instance, missionId, selectedLinks, splitTitle.trim()), () => {
                  setMode("");
                  setSplitTitle("");
                  setSelectedLinks([]);
                })
              }
              className="rounded-md border border-amber-500 px-2 py-1 text-[10px] text-amber-500 hover:bg-elevated disabled:opacity-50"
            >
              {tr("split")}
            </button>
            <button type="button" onClick={() => setMode("")} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-muted">{tr("cancel")}</button>
          </div>
        </div>
      )}
      {mode === "move" && moveLinkSel && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-500 bg-surface-raised p-2" data-testid="mission-move-form">
          <div className="truncate text-[10px] uppercase tracking-wider text-ink-dim">{tr("move link")} {moveLinkSel.ref} {tr("to")}</div>
          <div className="flex items-center gap-1.5">
            <select value={moveTarget} onChange={(e) => setMoveTarget(e.target.value)} aria-label={tr("Move target")} className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary">
              <option value="">{tr("choose target…")}</option>
              {otherMissions.map((m) => (
                <option key={m.mission_id} value={m.mission_id}>{m.meta.title || m.mission_id}</option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || !moveTarget}
              data-testid="mission-move-confirm"
              onClick={() =>
                void run(() => moveMissionLink(instance, missionId, moveLinkSel.id, moveTarget), () => {
                  setMode("");
                  setMoveLinkSel(null);
                  setMoveTarget("");
                })
              }
              className="rounded-md border border-amber-500 px-2 py-1 text-[10px] text-amber-500 hover:bg-elevated disabled:opacity-50"
            >
              {tr("move")}
            </button>
            <button type="button" onClick={() => { setMode(""); setMoveLinkSel(null); }} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-muted">{tr("cancel")}</button>
          </div>
        </div>
      )}

      {/* ORCH-4 mission cockpit: durable jobs, expandable down to turns/steps. */}
      <section className="flex flex-col gap-1.5" aria-label={tr("Active processes & jobs")}>
        <div className="flex items-center justify-between gap-2">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Active processes & jobs")}</div>
          {jobsSwr.isLoading && <div className="text-[10px] text-ink-dim">{tr("syncing jobs…")}</div>}
        </div>
        <JobTimeline
          jobs={missionJobs}
          onInspect={onOpenJobs ? inspectJob : undefined}
          onCancel={cancelJob}
          busyJob={busyJob}
        />
      </section>

      {/* Curated timeline */}
      <section className="flex flex-col gap-1.5" aria-label={tr("Curated timeline")}>
        <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("curated timeline")}</div>
        {mission.milestones.length === 0 ? (
          <div className="rounded-md border border-subtle bg-surface-raised px-3 py-3 text-center text-[11px] text-ink-dim">{tr("no milestones curated yet.")}</div>
        ) : (
          <div className="flex flex-col gap-1">
            {mission.milestones.map((ms) => (
              <MilestoneRow
                key={ms.id}
                milestone={ms}
                evidenceLinks={evidenceByMilestone.get(ms.id) || []}
                instance={instance}
                workspace={missionWorkspace}
                jobsById={jobsById}
                taskRefs={taskRefs}
                artifactRefs={artifactRefs}
              />
            ))}
          </div>
        )}
      </section>

      {/* Tasks & artifacts */}
      <section className="flex flex-col gap-1.5" aria-label={tr("Tasks and artifacts")}>
        <div className="flex items-center justify-between gap-2">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("tasks & artifacts")}</div>
          {mode !== "split" && (
            <button
              type="button"
              onClick={() => setMode("split")}
              className="text-[10px] text-ink-dim hover:text-ink-primary"
              data-testid="mission-split-enable"
            >
              {tr("select for split")}
            </button>
          )}
        </div>
        {mission.links.length === 0 ? (
          <div className="rounded-md border border-subtle bg-surface-raised px-3 py-3 text-center text-[11px] text-ink-dim">{tr("no linked tasks or artifacts yet.")}</div>
        ) : (
          (
            [
              ["tasks", links.tasks],
              ["artifacts", links.artifacts],
              ["evidence", links.evidence],
              ["other", links.other],
            ] as const
          ).map(([label, rows]) =>
            rows.length === 0 ? null : (
              <div key={label} className="flex flex-col gap-1">
                <div className="text-[10px] uppercase tracking-wider text-ink-dim">{tr(label)}</div>
                {rows.map((link) => (
                  <LinkRow
                    key={link.id}
                    link={link}
                    selectable={mode === "split"}
                    selected={selectedLinks.includes(link.id)}
                    onToggle={toggleLink}
                    moving={busy}
                    job={jobsById.get(link.ref)}
                    onOpenArtifact={openArtifact}
                    onInspectJob={onOpenJobs ? inspectJob : undefined}
                    onCancelJob={cancelJob}
                    cancelling={busyJob === link.ref}
                    onMove={(l) => {
                      setMoveLinkSel(l);
                      setMode("move");
                    }}
                  />
                ))}
              </div>
            )
          )
        )}
      </section>
    </SurfaceShell>
  );
}

export default MissionDetail;
