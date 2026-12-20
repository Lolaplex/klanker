import { useCallback, useEffect, useMemo, useState } from "react";
import { Pencil, Plus, Power, PowerOff, RefreshCw, X } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api, type SpecialistScope } from "../services/api";
import { listMissionJobs, type MissionJob } from "../services/missionControl";
import { swrKey, useSWR } from "../services/swrCache";
import { personaVisibleLabel } from "../firstPersona";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";
import type { MainClientProfile } from "../mainClient";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { SurfaceShell, SurfaceSection, surfaceBtnClass, surfaceBtnPrimaryClass, surfaceInputClass } from "./SurfaceShell";

export interface SpecialistRow {
  id: string;
  name?: string;
  role?: string;
  accepts_messages?: boolean;
  scope?: SpecialistScope;
  capabilities?: unknown;
  skills?: unknown;
  tools?: unknown;
  model?: string;
  [key: string]: unknown;
}

type UiRow = SpecialistRow & { scope: SpecialistScope };

function norm(value: string | undefined | null): string {
  return (value || "").trim().toLowerCase();
}

/** The user-plane Klanker is above the specialist plane. Workspace roster
 *  rows that represent it never render as specialists. */
export function isMainKlankerRow(row: SpecialistRow, mainClient?: MainClientProfile): boolean {
  const id = norm(row.id);
  const name = norm(row.name);
  if (id === "default" || id === "main_client") return true;
  const mainId = norm(mainClient?.id);
  const mainName = norm(mainClient?.name);
  return Boolean((mainId && (id === mainId || name === mainId)) || (mainName && (id === mainName || name === mainName)));
}

function slugify(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

function normalizeRows(rows: SpecialistRow[] | undefined, mainClient?: MainClientProfile): UiRow[] {
  return (rows || [])
    .map((row) => ({ ...row, scope: row.scope === "personal" ? "personal" as const : "workspace" as const }))
    .filter((row) => !isMainKlankerRow(row, mainClient));
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((row) => String(row || "").trim()).filter(Boolean);
  if (typeof value === "string") return value.split(/[,\n]/).map((row) => row.trim()).filter(Boolean);
  return [];
}

function capabilityLabels(row: UiRow): string[] {
  const out = [...stringList(row.capabilities), ...stringList(row.skills), ...stringList(row.tools)];
  if (row.role && !out.some((item) => item.toLowerCase() === String(row.role).toLowerCase())) out.unshift(String(row.role));
  return Array.from(new Set(out)).slice(0, 4);
}

function liveJob(job: MissionJob | undefined): boolean {
  return !!job && ["queued", "running", "waiting", "waiting_input", "blocked"].includes((job.status || "").toLowerCase());
}

function SpecialistListRowView({
  row,
  workspace,
  activeJob,
  busy,
  onToggle,
  onEdit,
  menuItems,
  bindLongPress,
  onContextMenu,
}: {
  row: UiRow;
  workspace: string;
  activeJob?: MissionJob;
  busy: boolean;
  onToggle: (row: UiRow) => void;
  onEdit?: (id: string, scope: SpecialistScope) => void;
  menuItems: ContextMenuItem[];
  bindLongPress: ReturnType<typeof useLongPress<UiRow>>;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const active = row.accepts_messages !== false;
  const jobLive = liveJob(activeJob);
  const capabilities = capabilityLabels(row);
  const label = personaVisibleLabel(row);
  return (
    <article
      className="flex min-w-0 items-center gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2 transition-colors hover:bg-hover/60"
      data-specialist-row={row.id}
      data-specialist-scope={row.scope}
      data-specialist-active={active ? "true" : "false"}
      onContextMenu={onContextMenu}
      {...bindLongPress(row)}
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-subtle bg-main" data-specialist-avatar={row.id}>
        <PersonaActivityAvatar
          workspace={workspace}
          personaId={row.id}
          personaName={label}
          session={String(activeJob?.session_id || activeJob?.run_id || activeJob?.id || `specialist:${row.id}`)}
          forceLive={jobLive}
          size={28}
          slot="sidebar"
          allowSleep={false}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-[12px] text-ink-primary">@{label}</span>
          {jobLive && activeJob ? (
            <span className="min-w-0 max-w-40 truncate rounded-full border border-accent px-1.5 py-0.5 font-mono text-[9px] text-accent" title={activeJob.step_summary || activeJob.title || activeJob.prompt || activeJob.id} data-specialist-job={row.id}>
              {activeJob.step_summary || activeJob.title || activeJob.prompt || activeJob.id}
            </span>
          ) : null}
        </span>
        {capabilities.length > 0 && (
          <span className="flex min-w-0 flex-wrap items-center gap-1" data-specialist-capabilities={row.id}>
            {capabilities.map((capability) => (
              <span key={capability} className="rounded-full border border-subtle px-1.5 py-0.5 font-mono text-[9px] text-ink-dim">{capability}</span>
            ))}
          </span>
        )}
      </span>
      <span className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${active ? "border-accent text-accent" : "border-strong text-ink-dim"}`} data-specialist-status={row.id}>
        {active ? (jobLive ? "working" : "a2a live") : "disabled"}
      </span>
      <button
        type="button"
        onClick={() => onToggle(row)}
        disabled={busy}
        aria-label={`${active ? "Disable" : "Enable"} specialist ${personaVisibleLabel(row)}`}
        aria-pressed={active}
        data-specialist-toggle={row.id}
        className={`inline-flex h-6 items-center rounded-md border px-1.5 font-mono text-[10px] disabled:opacity-50 ${active ? "border-accent text-accent" : "border-strong text-ink-dim hover:text-ink-primary"}`}
      >
        {active ? "active" : "off"}
      </button>
      {onEdit && (
        <button
          type="button"
          onClick={() => onEdit(row.id, row.scope)}
          aria-label={`Edit specialist ${personaVisibleLabel(row)}`}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
      <span className="hidden">{menuItems.length}</span>
    </article>
  );
}

function SpecialistSection({
  label,
  rows,
  empty,
  children,
}: {
  label: string;
  rows: UiRow[];
  empty: string;
  children: (row: UiRow) => React.ReactNode;
}) {
  return (
    <SurfaceSection label={label} count={rows.length}>
      {rows.length === 0 ? (
        <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-3 text-center text-[11px] text-ink-dim">{empty}</div>
      ) : (
        <div className="flex flex-col gap-1.5">{rows.map(children)}</div>
      )}
    </SurfaceSection>
  );
}

/** Dual-scope specialist roster: workspace specialists stay in the active
 *  workspace; personal specialists belong to the authenticated user and can
 *  be used across workspaces. Creation explicitly chooses one scope. */
export function SpecialistsTab({
  instance,
  workspace,
  onEditSpecialist,
  onNewSpecialist,
  specialists,
  jobs,
  mainClient,
  onToggleSpecialist,
  embedded = false,
}: {
  instance?: KlankerInstance;
  workspace: string;
  onEditSpecialist?: (id: string, scope?: SpecialistScope) => void;
  onNewSpecialist?: () => void;
  /** Pre-loaded rows. When absent and `instance` is set, the tab fetches
   *  the scoped specialist roster itself; tests may pass rows directly. */
  specialists?: SpecialistRow[];
  /** Optional pre-loaded orchestrator jobs used for live work pills. */
  jobs?: MissionJob[];
  /** Singular user-plane Klanker used to filter accidental roster duplicates. */
  mainClient?: MainClientProfile;
  onToggleSpecialist?: (id: string, active: boolean, scope?: SpecialistScope) => void | Promise<void>;
  /** Embedded inside Mission Control — skips the standalone SurfaceShell
   *  frame (the parent shell already provides header + rhythm). */
  embedded?: boolean;
}) {
  const [rows, setRows] = useState<UiRow[]>(() => normalizeRows(specialists, mainClient));
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createScope, setCreateScope] = useState<SpecialistScope>("workspace");
  const [createName, setCreateName] = useState("");
  const [createSlug, setCreateSlug] = useState("");
  const [creating, setCreating] = useState(false);
  const { openMenu } = useContextMenu();
  const jobsKey = instance ? swrKey(instance.id, workspace, "mission-jobs") : `specialists:no-instance:${workspace}`;
  const jobsSwr = useSWR(jobsKey, () => instance ? listMissionJobs(instance, workspace) : Promise.resolve([]), {
    ttlMs: 10_000,
    persist: "session",
    enabled: !!instance && !!workspace && !jobs,
  });
  const jobsBySpecialist = useMemo(() => {
    const map = new Map<string, MissionJob>();
    for (const job of jobs || jobsSwr.data || []) {
      const ids = [job.specialist_id, job.persona, typeof job.specialist === "string" ? job.specialist : ""]
        .map((value) => String(value || "").trim())
        .filter(Boolean);
      for (const id of ids) {
        const current = map.get(id);
        if (!current || Number(job.updated_at || job.started_at || 0) > Number(current.updated_at || current.started_at || 0)) map.set(id, job);
      }
    }
    return map;
  }, [jobs, jobsSwr.data]);

  const refresh = useCallback(async () => {
    if (!instance || specialists) return;
    setLoading(true);
    setNote("");
    try {
      const roster = await api.listSpecialistsScoped(instance, workspace);
      setRows(normalizeRows(roster.all, mainClient));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [instance, workspace, specialists, mainClient]);

  useEffect(() => {
    if (specialists) setRows(normalizeRows(specialists, mainClient));
  }, [specialists, mainClient]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggle = useCallback(async (row: UiRow) => {
    if (busyId) return;
    const next = row.accepts_messages === false;
    if (onToggleSpecialist) {
      setBusyId(row.id);
      try {
        await onToggleSpecialist(row.id, next, row.scope);
      } finally {
        setBusyId("");
      }
      return;
    }
    if (!instance) return;
    setBusyId(row.id);
    setNote("");
    try {
      await api.patchSpecialist(instance, workspace, row.scope, row.id, { accepts_messages: next });
      setRows((cur) => cur.map((r) => (r.id === row.id && r.scope === row.scope ? { ...r, accepts_messages: next } : r)));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId("");
    }
  }, [busyId, instance, workspace, onToggleSpecialist]);

  const workspaceRows = useMemo(() => rows.filter((row) => row.scope === "workspace"), [rows]);
  const personalRows = useMemo(() => rows.filter((row) => row.scope === "personal"), [rows]);

  const specialistMenuItems = useCallback((row: UiRow): ContextMenuItem[] => {
    const active = row.accepts_messages !== false;
    return [
      {
        id: "edit-specialist",
        label: "Edit specialist",
        icon: <Pencil className="h-3.5 w-3.5" />,
        disabled: !onEditSpecialist,
        onSelect: () => onEditSpecialist?.(row.id, row.scope),
      },
      { id: "specialist-state-separator", separator: true },
      {
        id: "toggle-specialist",
        label: active ? "Disable specialist" : "Enable specialist",
        icon: active ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />,
        onSelect: () => void toggle(row),
      },
    ];
  }, [onEditSpecialist, toggle]);
  const openSpecialistMenuAt = useCallback((row: UiRow, x: number, y: number) => {
    openMenu({ clientX: x, clientY: y, pointerType: "touch", preventDefault: () => {}, stopPropagation: () => {} }, specialistMenuItems(row));
  }, [openMenu, specialistMenuItems]);
  const bindSpecialistLongPress = useLongPress<UiRow>((row, point) => {
    openSpecialistMenuAt(row, point.x, point.y);
  }, { ms: 450 });

  const openCreate = useCallback(() => {
    if (!instance) {
      onNewSpecialist?.();
      return;
    }
    setCreateScope("workspace");
    setCreateName("");
    setCreateSlug("");
    setCreateOpen(true);
  }, [instance, onNewSpecialist]);

  const createSpecialist = useCallback(async () => {
    if (!instance || creating) return;
    const id = (createSlug || slugify(createName)).trim();
    if (!id) {
      setNote("specialist id is required");
      return;
    }
    setCreating(true);
    setNote("");
    try {
      const row = await api.createSpecialist(instance, workspace, createScope, {
        id,
        name: createName.trim(),
        system_append: "",
        notes: "",
        accepts_messages: true,
      });
      setRows((cur) => normalizeRows([...cur, { ...row, scope: createScope }], mainClient));
      setCreateOpen(false);
      setCreateName("");
      setCreateSlug("");
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  }, [instance, creating, createSlug, createName, createScope, workspace, mainClient]);

  const actionButtons = (
    <>
      {!specialists && instance && (
        <button
          type="button"
          onClick={() => void refresh()}
          aria-label="Refresh specialists"
          className={embedded ? "inline-flex h-7 w-7 items-center justify-center rounded-md border border-subtle text-ink-muted transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary" : surfaceBtnClass}
        >
          <RefreshCw className="h-3 w-3" />
          {!embedded && <span>Refresh</span>}
        </button>
      )}
      <button
        type="button"
        onClick={openCreate}
        data-testid="new-specialist-btn"
        className={embedded ? "inline-flex h-7 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary" : surfaceBtnPrimaryClass}
      >
        <Plus className="h-3 w-3" /> New Specialist
      </button>
    </>
  );

  const renderRow = (row: UiRow) => (
    <SpecialistListRowView
      key={`${row.scope}:${row.id}`}
      row={row}
      workspace={workspace}
      activeJob={jobsBySpecialist.get(row.id) || jobsBySpecialist.get(personaVisibleLabel(row))}
      busy={busyId === row.id}
      onToggle={(item) => void toggle(item)}
      onEdit={onEditSpecialist}
      menuItems={specialistMenuItems(row)}
      bindLongPress={bindSpecialistLongPress}
      onContextMenu={(e) => openMenu(e, specialistMenuItems(row))}
    />
  );

  const listContent = (
    <>
      {note && <div className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500" role="alert">{note}</div>}
      {loading && <div className="text-[11px] text-ink-dim">loading specialists…</div>}

      <SpecialistSection label="workspace specialists" rows={workspaceRows} empty={`No specialists in ${workspace || "this workspace"} yet.`}>
        {renderRow}
      </SpecialistSection>
      <SpecialistSection label="personal specialists" rows={personalRows} empty="No personal specialists yet.">
        {renderRow}
      </SpecialistSection>

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label="Create specialist">
          <form
            className="flex w-full max-w-sm flex-col gap-3 rounded-xl border border-subtle bg-main p-4 font-mono shadow-2xl"
            onSubmit={(e) => { e.preventDefault(); void createSpecialist(); }}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[12px] font-semibold text-ink-primary">New specialist</h2>
              <button type="button" onClick={() => setCreateOpen(false)} aria-label="Close create specialist" className="text-ink-dim hover:text-ink-primary"><X className="h-4 w-4" /></button>
            </div>
            <fieldset className="flex flex-col gap-1">
              <legend className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">scope</legend>
              <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
                <input type="radio" name="specialist-scope" value="workspace" checked={createScope === "workspace"} onChange={() => setCreateScope("workspace")} />
                Workspace — only {workspace || "this workspace"}
              </label>
              <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
                <input type="radio" name="specialist-scope" value="personal" checked={createScope === "personal"} onChange={() => setCreateScope("personal")} />
                Personal — available in every workspace
              </label>
            </fieldset>
            <label className="flex flex-col gap-1">
              <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">name</span>
              <input value={createName} onChange={(e) => { setCreateName(e.target.value); if (!createSlug) setCreateSlug(""); }} className={surfaceInputClass} aria-label="Specialist name" placeholder="Buchhaltung" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">id</span>
              <input value={createSlug} onChange={(e) => setCreateSlug(slugify(e.target.value))} className={surfaceInputClass} aria-label="Specialist id" placeholder={slugify(createName) || "buchhaltung"} />
            </label>
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => setCreateOpen(false)} className={surfaceBtnClass}>Cancel</button>
              <button type="submit" disabled={creating} className={surfaceBtnPrimaryClass}>{creating ? "Creating…" : "Create"}</button>
            </div>
          </form>
        </div>
      )}
    </>
  );

  if (embedded) {
    return (
      <section className="flex flex-col gap-2" aria-label="Specialists" data-testid="specialists-tab">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim">specialists</div>
          <div className="flex items-center gap-1.5">{actionButtons}</div>
        </div>
        {listContent}
      </section>
    );
  }

  return (
    <div data-testid="specialists-tab" className="flex min-h-0 flex-1 flex-col">
      <SurfaceShell
        title="Specialists"
        subtitle="workspace roles plus personal cross-workspace specialists"
        ariaLabel="Specialists"
        actions={actionButtons}
      >
        {listContent}
      </SurfaceShell>
    </div>
  );
}

export default SpecialistsTab;
