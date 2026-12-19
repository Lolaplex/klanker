import { useCallback, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Lock, LockOpen, MoreHorizontal } from "lucide-react";
import type { KlankerInstance } from "../../types/klanker";
import {
  dismissMission,
  getMission,
  listMissions,
  mergeMission,
  moveMissionLink,
  patchMission,
  splitMission,
  type MissionLink,
  type MissionMilestone,
} from "../../services/missions";
import { invalidateSWRDomain, swrKey, useSWR } from "../../services/swrCache";
import { dialogs } from "../../services/dialogs";
import { clipText, groupLinks, missionStatusClass, missionTimeText } from "./missionFormat";

const MISSION_STATUSES = ["active", "waiting", "blocked", "done"] as const;

type Props = {
  instance: KlankerInstance;
  workspace: string;
  missionId: string;
  onBack: () => void;
  onChanged?: () => void;
};

function BriefList({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="text-[10px] uppercase tracking-wider text-ink-dim">{label}</div>
      <ul className="flex flex-col gap-0.5 pl-3">
        {items.map((item, idx) => (
          <li key={idx} className="list-disc text-[11px] text-ink-secondary">{item}</li>
        ))}
      </ul>
    </div>
  );
}

function MilestoneRow({ milestone, evidenceLinks }: { milestone: MissionMilestone; evidenceLinks: MissionLink[] }) {
  const [open, setOpen] = useState(false);
  const hasEvidence = !!milestone.evidence_ref || evidenceLinks.length > 0;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-subtle bg-surface-raised px-2 py-1.5" data-milestone={milestone.id}>
      <div className="flex min-w-0 items-center gap-2">
        {hasEvidence ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={`Evidence for milestone ${milestone.id}`}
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
        <div className="ml-7 flex flex-col gap-0.5 border-l border-subtle pl-2" data-evidence-panel={milestone.id}>
          {milestone.evidence_ref && (
            <div className="truncate text-[10px] text-ink-secondary" title={milestone.evidence_ref}>
              evidence: {milestone.evidence_ref}
            </div>
          )}
          {evidenceLinks.map((link) => (
            <div key={link.id} className="truncate text-[10px] text-ink-secondary" title={link.ref}>
              evidence: {link.ref}
            </div>
          ))}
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
}: {
  link: MissionLink;
  selectable: boolean;
  selected: boolean;
  onToggle: (id: string) => void;
  onMove: (link: MissionLink) => void;
  moving: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface-raised px-2 py-1" data-link={link.id} data-link-kind={link.kind}>
      {selectable && (
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggle(link.id)}
          aria-label={`Select link ${link.id}`}
          className="h-3 w-3 shrink-0 accent-current"
        />
      )}
      <span className="min-w-0 flex-1 truncate text-[11px] text-ink-secondary" title={link.ref}>{clipText(link.ref, 100)}</span>
      <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-dim">{link.kind}</span>
      <button
        type="button"
        onClick={() => onMove(link)}
        disabled={moving}
        aria-label={`Move link ${link.id}`}
        className="shrink-0 rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
      >
        move
      </button>
    </div>
  );
}

/** Mission detail: executive brief, curated timeline with collapsible
 *  evidence drilldown, grouped tasks/artifacts, participants and the ···
 *  manual-correction menu (merge/split/move-link/lock/dismiss). */
export function MissionDetail({ instance, workspace, missionId, onBack, onChanged }: Props) {
  const detailKey = swrKey(instance.id, workspace, `missions:detail:${missionId}`);
  const missionsKey = swrKey(instance.id, workspace, "missions");
  const swr = useSWR(detailKey, () => getMission(instance, missionId), { ttlMs: 15_000, persist: "session" });
  const listSwr = useSWR(missionsKey, () => listMissions(instance), {
    ttlMs: 15_000,
    persist: "session",
  });

  const mission = swr.data;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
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
        (l) => (l.kind || "").toLowerCase() === "evidence" && l.ref === ms.evidence_ref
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

  const toggleLink = useCallback((id: string) => {
    setSelectedLinks((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }, []);

  const error = note || swr.error;

  if (!mission && swr.isLoading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-surface p-3 font-mono text-xs">
        <button type="button" onClick={onBack} className="inline-flex w-fit items-center gap-1 text-[11px] text-ink-muted hover:text-ink-primary">
          <ArrowLeft className="h-3 w-3" /> back
        </button>
        <div className="text-[11px] text-ink-dim">loading mission…</div>
      </div>
    );
  }

  if (!mission) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-surface p-3 font-mono text-xs">
        <button type="button" onClick={onBack} className="inline-flex w-fit items-center gap-1 text-[11px] text-ink-muted hover:text-ink-primary">
          <ArrowLeft className="h-3 w-3" /> back
        </button>
        <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500" role="alert">
          {error || `mission not found: ${missionId}`}
        </div>
      </div>
    );
  }

  const meta = mission.meta;

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-surface p-3 font-mono text-xs" aria-label={`Mission ${meta.title || missionId}`}>
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={onBack} aria-label="Back to missions" className="inline-flex items-center gap-1 text-[11px] text-ink-muted hover:text-ink-primary">
          <ArrowLeft className="h-3 w-3" /> missions
        </button>
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="Mission actions"
            aria-expanded={menuOpen}
            data-testid="mission-actions-menu"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-strong text-ink-muted hover:text-ink-primary"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
          {menuOpen && (
            <div className="absolute right-0 top-8 z-20 flex w-44 flex-col gap-0.5 rounded-md border border-strong bg-surface-raised p-1 shadow-lg" role="menu">
              <button type="button" role="menuitem" data-testid="mission-menu-merge" className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated" onClick={() => { setMode("merge"); setMenuOpen(false); }}>
                merge into…
              </button>
              <button type="button" role="menuitem" data-testid="mission-menu-split" className="rounded px-2 py-1 text-left text-[11px] text-ink-secondary hover:bg-elevated" onClick={() => { setMode(mode === "split" ? "" : "split"); setMenuOpen(false); }}>
                split selected links…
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
                {meta.title_locked ? "unlock title" : "lock title"}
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
                {meta.status_locked ? "unlock status" : "lock status"}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="mission-menu-dismiss"
                className="rounded px-2 py-1 text-left text-[11px] text-red-500 hover:bg-elevated disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  void (async () => {
                    if (!(await dialogs.confirm(`Dismiss mission "${meta.title || missionId}"? It is archived, never deleted.`, { danger: true }))) return;
                    await run(() => dismissMission(instance, missionId), () => onBack());
                  })();
                }}
              >
                dismiss mission
              </button>
            </div>
          )}
        </div>
      </div>

      {error && <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500" role="alert">{error}</div>}

      {/* Executive brief */}
      <section className="flex flex-col gap-2 rounded-md border border-strong bg-surface p-2.5" aria-label="Executive brief">
        <div className="flex min-w-0 items-center gap-2">
          {editTitle === null ? (
            <button
              type="button"
              onClick={() => setEditTitle(meta.title || "")}
              className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold text-ink-primary"
              title="edit title"
              data-testid="mission-title"
            >
              {meta.title || missionId}
            </button>
          ) : (
            <input
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && editTitle.trim()) void patch({ title: editTitle.trim() });
                if (e.key === "Escape") setEditTitle(null);
              }}
              onBlur={() => {
                if (editTitle.trim() && editTitle.trim() !== meta.title) void patch({ title: editTitle.trim() });
                else setEditTitle(null);
              }}
              aria-label="Mission title"
              data-testid="mission-title-input"
              className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-0.5 text-[13px] text-ink-primary"
              autoFocus
            />
          )}
          {meta.title_locked && <Lock className="h-3 w-3 shrink-0 text-ink-dim" aria-label="title locked" />}
          <select
            value={meta.status}
            onChange={(e) => void patch({ status: e.target.value })}
            disabled={busy}
            aria-label="Mission status"
            data-testid="mission-status-select"
            className={`shrink-0 rounded-full border bg-surface px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${missionStatusClass(meta.status)}`}
          >
            {MISSION_STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          {meta.status_locked && <Lock className="h-3 w-3 shrink-0 text-ink-dim" aria-label="status locked" />}
          {!meta.title_locked && !meta.status_locked && <LockOpen className="h-3 w-3 shrink-0 text-ink-dim" aria-label="unlocked" />}
        </div>
        {editGoal === null ? (
          <button
            type="button"
            onClick={() => setEditGoal(meta.goal || "")}
            className="whitespace-pre-wrap break-words text-left text-[11px] text-ink-secondary"
            title="edit goal"
            data-testid="mission-goal"
          >
            {meta.goal || "no goal recorded — click to add one."}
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
            aria-label="Mission goal"
            data-testid="mission-goal-input"
            rows={3}
            className="w-full rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary"
            autoFocus
          />
        )}
        <BriefList label="decisions" items={mission.summary.decisions} />
        <BriefList label="outcomes" items={mission.summary.outcomes} />
        <BriefList label="open questions" items={mission.summary.open_questions} />
        {mission.summary.next_action && (
          <div className="flex flex-col gap-0.5">
            <div className="text-[10px] uppercase tracking-wider text-ink-dim">next action</div>
            <div className="text-[11px] text-accent" data-testid="mission-next-action">{mission.summary.next_action}</div>
          </div>
        )}
        {mission.participants.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" aria-label="Participants">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">participants</span>
            {mission.participants.map((p) => (
              <span key={p} className="rounded-full border border-strong px-1.5 py-0.5 text-[9px] text-ink-muted">{p}</span>
            ))}
          </div>
        )}
      </section>

      {/* Merge / split / move forms */}
      {mode === "merge" && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-500 bg-surface-raised p-2" data-testid="mission-merge-form">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">merge this mission into</div>
          <div className="flex items-center gap-1.5">
            <select value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)} aria-label="Merge target" className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary">
              <option value="">choose target…</option>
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
                  if (!(await dialogs.confirm(`Merge "${meta.title}" into the target mission? This mission is archived.`, { danger: true }))) return;
                  await run(() => mergeMission(instance, missionId, mergeTarget), () => {
                    setMode("");
                    onBack();
                  });
                })();
              }}
              className="rounded-md border border-amber-500 px-2 py-1 text-[10px] text-amber-500 hover:bg-elevated disabled:opacity-50"
            >
              merge
            </button>
            <button type="button" onClick={() => setMode("")} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-muted">cancel</button>
          </div>
        </div>
      )}
      {mode === "split" && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-500 bg-surface-raised p-2" data-testid="mission-split-form">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">
            split {selectedLinks.length} selected link{selectedLinks.length === 1 ? "" : "s"} into a new mission
          </div>
          <div className="flex items-center gap-1.5">
            <input
              value={splitTitle}
              onChange={(e) => setSplitTitle(e.target.value)}
              placeholder="new mission title"
              aria-label="Split title"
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
              split
            </button>
            <button type="button" onClick={() => setMode("")} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-muted">cancel</button>
          </div>
        </div>
      )}
      {mode === "move" && moveLinkSel && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-500 bg-surface-raised p-2" data-testid="mission-move-form">
          <div className="truncate text-[10px] uppercase tracking-wider text-ink-dim">move link {moveLinkSel.ref} to</div>
          <div className="flex items-center gap-1.5">
            <select value={moveTarget} onChange={(e) => setMoveTarget(e.target.value)} aria-label="Move target" className="min-w-0 flex-1 rounded-md border border-strong bg-surface px-1.5 py-1 text-[11px] text-ink-primary">
              <option value="">choose target…</option>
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
              move
            </button>
            <button type="button" onClick={() => { setMode(""); setMoveLinkSel(null); }} className="rounded-md border border-strong px-2 py-1 text-[10px] text-ink-muted">cancel</button>
          </div>
        </div>
      )}

      {/* Curated timeline */}
      <section className="flex flex-col gap-1.5" aria-label="Curated timeline">
        <div className="text-[10px] uppercase tracking-wider text-ink-dim">curated timeline</div>
        {mission.milestones.length === 0 ? (
          <div className="rounded-md border border-subtle bg-surface-raised px-3 py-3 text-center text-[11px] text-ink-dim">no milestones curated yet.</div>
        ) : (
          <div className="flex flex-col gap-1">
            {mission.milestones.map((ms) => (
              <MilestoneRow key={ms.id} milestone={ms} evidenceLinks={evidenceByMilestone.get(ms.id) || []} />
            ))}
          </div>
        )}
      </section>

      {/* Tasks & artifacts */}
      <section className="flex flex-col gap-1.5" aria-label="Tasks and artifacts">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">tasks & artifacts</div>
          {mode !== "split" && (
            <button
              type="button"
              onClick={() => setMode("split")}
              className="text-[10px] text-ink-dim hover:text-ink-primary"
              data-testid="mission-split-enable"
            >
              select for split
            </button>
          )}
        </div>
        {mission.links.length === 0 ? (
          <div className="rounded-md border border-subtle bg-surface-raised px-3 py-3 text-center text-[11px] text-ink-dim">no linked tasks or artifacts yet.</div>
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
                <div className="text-[10px] uppercase tracking-wider text-ink-dim">{label}</div>
                {rows.map((link) => (
                  <LinkRow
                    key={link.id}
                    link={link}
                    selectable={mode === "split"}
                    selected={selectedLinks.includes(link.id)}
                    onToggle={toggleLink}
                    moving={busy}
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
    </section>
  );
}

export default MissionDetail;
