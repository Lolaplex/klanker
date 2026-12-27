import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Pencil, Plus, Power, PowerOff, RefreshCw, X } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api, type SpecialistRoster, type SpecialistScope, type SpecialistWriteFields } from "../services/api";
import { listMissionJobs, type MissionJob } from "../services/missionControl";
import { peekSWR, specialistRosterKey, swrKey, useSWR, writeSWR } from "../hooks/useSWR";
import { personaVisibleLabel } from "../firstPersona";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";
import type { MainClientProfile } from "../mainClient";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { SurfaceShell, SurfaceSection, surfaceBtnClass, surfaceBtnPrimaryClass, surfaceInputClass } from "./SurfaceShell";
import { t as tr, useI18n } from "../i18n";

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

const SPECIALIST_DRAG_MIME = "application/x-klanker-specialist";

type SpecialistDragPayload = {
  id: string;
  scope: SpecialistScope;
  name: string;
  role_prompt: string;
  avatar: unknown;
  model?: string;
  [key: string]: unknown;
};

function textValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const text = textValue(value);
    if (text) return text;
  }
  return "";
}

function specialistDragPayload(row: UiRow): SpecialistDragPayload {
  const { scope: _scope, ...rest } = row as Record<string, unknown>;
  const prompt = firstText(row.role_prompt, row.system_append, row.system_prompt, row.prompt);
  const model = firstText(row.model, row.default_model);
  return {
    ...rest,
    id: row.id,
    scope: row.scope,
    name: personaVisibleLabel(row),
    role_prompt: prompt,
    avatar: row.avatar ?? null,
    ...(model ? { model } : {}),
    accepts_messages: row.accepts_messages !== false,
    enabled: row.accepts_messages !== false,
  };
}

function parseSpecialistDragPayload(raw: string): SpecialistDragPayload | null {
  if (!raw) return null;
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    const id = textValue(row.id);
    const scope = row.scope === "personal" ? "personal" : row.scope === "workspace" ? "workspace" : "";
    if (!id || !scope) return null;
    return {
      ...row,
      id,
      scope,
      name: firstText(row.name, id),
      role_prompt: firstText(row.role_prompt, row.system_append, row.system_prompt, row.prompt),
      avatar: row.avatar ?? null,
    } as SpecialistDragPayload;
  } catch {
    return null;
  }
}

function specialistCopyFields(payload: SpecialistDragPayload, targetScope: SpecialistScope) {
  const active = payload.accepts_messages !== false;
  const prompt = firstText(payload.role_prompt, payload.system_append, payload.system_prompt, payload.prompt);
  const model = firstText(payload.model, payload.default_model);
  const fields: SpecialistWriteFields = {
    id: payload.id,
    name: firstText(payload.name, payload.id),
    notes: firstText(payload.notes),
    accepts_messages: active,
    enabled: active,
    ...(model ? { model } : {}),
  };
  if (prompt) {
    if (targetScope === "personal") {
      fields.role_prompt = prompt;
      fields.system_prompt = prompt;
    } else {
      fields.system_append = prompt;
    }
  }
  fields.allow_peers = Array.isArray(payload.allow_peers) ? payload.allow_peers.map((item) => String(item)) : null;
  if (payload.appearance && typeof payload.appearance === "object") {
    fields.appearance = payload.appearance as NonNullable<typeof fields.appearance>;
  }
  if (payload.avatar !== undefined) {
    fields.avatar = payload.avatar as typeof fields.avatar;
  }
  return fields;
}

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

function upsertRosterRow(roster: SpecialistRoster | undefined, row: UiRow): SpecialistRoster {
  const base = roster || { workspace: [], personal: [], all: [] };
  const scoped = { ...row, scope: row.scope } as SpecialistRoster["all"][number];
  const upsert = (rows: SpecialistRoster["all"], scope: SpecialistScope) => {
    if (scope !== row.scope) return rows.filter((item) => !(item.id === row.id && item.scope === row.scope));
    const found = rows.some((item) => item.id === row.id && item.scope === row.scope);
    if (!found) return [...rows, scoped];
    return rows.map((item) => (item.id === row.id && item.scope === row.scope ? { ...item, ...scoped } : item));
  };
  const workspace = upsert(base.workspace, "workspace");
  const personal = upsert(base.personal, "personal");
  return { workspace, personal, all: [...workspace, ...personal] };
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
  onDragStart,
  onDragEnd,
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
  onDragStart: (row: UiRow, e: React.DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
}) {
  useI18n();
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
      draggable
      onDragStart={(e) => onDragStart(row, e)}
      onDragEnd={onDragEnd}
      onContextMenu={onContextMenu}
      {...bindLongPress(row)}
    >
      <span className="relative flex h-8 w-8 shrink-0 items-center justify-center" data-specialist-avatar={row.id}>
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
          <span className="min-w-0 truncate font-mono text-[12px] font-semibold text-ink-primary" data-specialist-name={row.id}>{label}</span>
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
        {tr(active ? (jobLive ? "working" : "a2a live") : "disabled")}
      </span>
      <button
        type="button"
        onClick={() => onToggle(row)}
        disabled={busy}
        aria-label={tr(active ? "Disable specialist {name}" : "Enable specialist {name}", { name: personaVisibleLabel(row) })}
        aria-pressed={active}
        data-specialist-toggle={row.id}
        className={`inline-flex h-6 items-center rounded-md border px-1.5 font-mono text-[10px] max-md:h-10 max-md:px-2.5 disabled:opacity-50 ${active ? "border-accent text-accent" : "border-strong text-ink-dim hover:text-ink-primary"}`}
      >
        {tr(active ? "active" : "off")}
      </button>
      {onEdit && (
        <button
          type="button"
          onClick={() => onEdit(row.id, row.scope)}
          aria-label={tr("Edit specialist {name}", { name: personaVisibleLabel(row) })}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-dim max-md:h-10 max-md:w-10 hover:bg-hover hover:text-ink-primary"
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
  dropScope,
  dropActive,
  onDropScopeDragOver,
  onDropScopeDragLeave,
  onDropScopeDrop,
  children,
}: {
  label: string;
  rows: UiRow[];
  empty: string;
  dropScope: SpecialistScope;
  dropActive: boolean;
  onDropScopeDragOver: (scope: SpecialistScope, e: React.DragEvent<HTMLElement>) => void;
  onDropScopeDragLeave: (scope: SpecialistScope, e: React.DragEvent<HTMLElement>) => void;
  onDropScopeDrop: (scope: SpecialistScope, e: React.DragEvent<HTMLElement>) => void;
  children: (row: UiRow) => React.ReactNode;
}) {
  return (
    <div
      data-specialist-drop={dropScope}
      className={`rounded-lg transition-colors ${dropActive ? "ring-1 ring-strong bg-hover/40" : ""}`}
      onDragOver={(e) => onDropScopeDragOver(dropScope, e)}
      onDragLeave={(e) => onDropScopeDragLeave(dropScope, e)}
      onDrop={(e) => onDropScopeDrop(dropScope, e)}
    >
      <SurfaceSection label={label} count={rows.length}>
        {rows.length === 0 ? (
          <div className="rounded-lg border border-subtle bg-surface/60 px-3 py-3 text-center text-[11px] text-ink-dim">{empty}</div>
        ) : (
          <div className="flex flex-col gap-1.5">{rows.map(children)}</div>
        )}
      </SurfaceSection>
    </div>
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
  workspaceLabel,
  workspaceLabelOf,
}: {
  instance?: KlankerInstance;
  workspace: string;
  workspaceLabel?: string;
  workspaceLabelOf?: (workspaceId: string) => string;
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
  useI18n();
  const rosterKey = instance ? specialistRosterKey(instance.id, workspace) : `specialists:no-instance:${workspace}`;
  const rosterSwr = useSWR<SpecialistRoster>(
    rosterKey,
    () => instance ? api.listSpecialistsScoped(instance, workspace) : Promise.resolve({ workspace: [], personal: [], all: [] }),
    { ttlMs: 60_000, persist: "session", enabled: !!instance && !!workspace && !specialists },
  );
  const [rows, setRows] = useState<UiRow[]>(() => normalizeRows(specialists || rosterSwr.data?.all, mainClient));
  const [note, setNote] = useState("");
  const loading = !specialists && rosterSwr.isLoading;
  const [busyId, setBusyId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createScope, setCreateScope] = useState<SpecialistScope>("workspace");
  const [createName, setCreateName] = useState("");
  const [createSlug, setCreateSlug] = useState("");
  const [creating, setCreating] = useState(false);
  const [dropScope, setDropScope] = useState<SpecialistScope | null>(null);
  const dragPayloadRef = useRef<SpecialistDragPayload | null>(null);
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
  const activeWorkspaceLabel = resolveWorkspaceLabel(workspace, workspace, workspaceLabel, workspaceLabelOf);

  const cacheRosterRow = useCallback((row: UiRow) => {
    if (!instance || specialists) return;
    const cached = rosterSwr.data || peekSWR<SpecialistRoster>(rosterKey);
    writeSWR(rosterKey, upsertRosterRow(cached, row), { persist: "session" });
  }, [instance, specialists, rosterSwr.data, rosterKey]);

  const refresh = useCallback(async () => {
    if (!instance || specialists) return;
    setNote("");
    try {
      const roster = await rosterSwr.revalidate();
      setRows(normalizeRows(roster.all, mainClient));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [instance, specialists, rosterSwr.revalidate, mainClient]);

  useEffect(() => {
    if (specialists) {
      setRows(normalizeRows(specialists, mainClient));
      return;
    }
    if (rosterSwr.data) setRows(normalizeRows(rosterSwr.data.all, mainClient));
  }, [specialists, rosterSwr.data, mainClient]);

  const copySpecialist = useCallback(async (payload: SpecialistDragPayload, targetScope: SpecialistScope) => {
    if (!instance || busyId || payload.scope === targetScope) return;
    setBusyId(payload.id);
    setNote("");
    try {
      const created = await api.createSpecialist(instance, workspace, targetScope, specialistCopyFields(payload, targetScope));
      const uiRow = { ...created, scope: targetScope } as UiRow;
      setRows((cur) => normalizeRows([
        ...cur.filter((row) => !(row.scope === targetScope && row.id === created.id)),
        uiRow,
      ], mainClient));
      cacheRosterRow(uiRow);
      if (!specialists) await refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId, workspace, specialists, refresh, mainClient, cacheRosterRow]);

  const startSpecialistDrag = useCallback((row: UiRow, e: React.DragEvent<HTMLElement>) => {
    const payload = specialistDragPayload(row);
    dragPayloadRef.current = payload;
    const raw = JSON.stringify(payload);
    try {
      e.dataTransfer?.setData(SPECIALIST_DRAG_MIME, raw);
    } catch {}
    try {
      e.dataTransfer?.setData("text/plain", raw);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
    } catch {}
  }, []);

  const endSpecialistDrag = useCallback(() => {
    dragPayloadRef.current = null;
    setDropScope(null);
  }, []);

  const dragPayloadFromEvent = useCallback((e: React.DragEvent<HTMLElement>): SpecialistDragPayload | null => {
    let raw = "";
    try {
      raw = e.dataTransfer?.getData(SPECIALIST_DRAG_MIME) || e.dataTransfer?.getData("text/plain") || "";
    } catch {}
    return parseSpecialistDragPayload(raw) || dragPayloadRef.current;
  }, []);

  const dropScopeDragOver = useCallback((scope: SpecialistScope, e: React.DragEvent<HTMLElement>) => {
    const payload = dragPayloadFromEvent(e);
    if (!payload || payload.scope === scope) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    } catch {}
    setDropScope(scope);
  }, [dragPayloadFromEvent]);

  const dropScopeDragLeave = useCallback((scope: SpecialistScope, e: React.DragEvent<HTMLElement>) => {
    const next = e.relatedTarget;
    if (typeof Node !== "undefined" && next instanceof Node && e.currentTarget.contains(next)) return;
    setDropScope((cur) => (cur === scope ? null : cur));
  }, []);

  const dropScopeDrop = useCallback((scope: SpecialistScope, e: React.DragEvent<HTMLElement>) => {
    const payload = dragPayloadFromEvent(e);
    if (!payload || payload.scope === scope) return;
    e.preventDefault();
    e.stopPropagation();
    dragPayloadRef.current = null;
    setDropScope(null);
    void copySpecialist(payload, scope);
  }, [copySpecialist, dragPayloadFromEvent]);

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
      const updated = { ...row, accepts_messages: next, enabled: next };
      setRows((cur) => cur.map((r) => (r.id === row.id && r.scope === row.scope ? { ...r, accepts_messages: next, enabled: next } : r)));
      cacheRosterRow(updated);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId("");
    }
  }, [busyId, instance, workspace, onToggleSpecialist, cacheRosterRow]);

  const workspaceRows = useMemo(() => rows.filter((row) => row.scope === "workspace"), [rows]);
  const personalRows = useMemo(() => rows.filter((row) => row.scope === "personal"), [rows]);

  const specialistMenuItems = useCallback((row: UiRow): ContextMenuItem[] => {
    const active = row.accepts_messages !== false;
    return [
      {
        id: "edit-specialist",
        label: tr("Edit specialist"),
        icon: <Pencil className="h-3.5 w-3.5" />,
        disabled: !onEditSpecialist,
        onSelect: () => onEditSpecialist?.(row.id, row.scope),
      },
      {
        id: "copy-specialist-scope",
        label: tr(row.scope === "workspace" ? "Copy to Personal Specialists" : "Copy to Workspace Specialists"),
        icon: <Copy className="h-3.5 w-3.5" />,
        disabled: !instance,
        onSelect: () => void copySpecialist(specialistDragPayload(row), row.scope === "workspace" ? "personal" : "workspace"),
      },
      { id: "specialist-state-separator", separator: true },
      {
        id: "toggle-specialist",
        label: tr(active ? "Disable specialist" : "Enable specialist"),
        icon: active ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />,
        onSelect: () => void toggle(row),
      },
    ];
  }, [onEditSpecialist, toggle, instance, copySpecialist]);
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
      setNote(tr("specialist id is required"));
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
      const uiRow = { ...row, scope: createScope } as UiRow;
      setRows((cur) => normalizeRows([...cur, uiRow], mainClient));
      cacheRosterRow(uiRow);
      setCreateOpen(false);
      setCreateName("");
      setCreateSlug("");
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  }, [instance, creating, createSlug, createName, createScope, workspace, mainClient, cacheRosterRow]);

  const actionButtons = (
    <>
      {!specialists && instance && (
        <button
          type="button"
          onClick={() => void refresh()}
          aria-label={tr("Refresh specialists")}
          className={embedded ? "inline-flex h-7 w-7 items-center justify-center rounded-md border border-subtle text-ink-muted transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary" : surfaceBtnClass}
        >
          <RefreshCw className="h-3 w-3" />
          {!embedded && <span>{tr("Refresh")}</span>}
        </button>
      )}
      <button
        type="button"
        onClick={openCreate}
        data-testid="new-specialist-btn"
        className={embedded ? "inline-flex h-7 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary" : surfaceBtnPrimaryClass}
      >
        <Plus className="h-3 w-3" /> {tr("New Specialist")}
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
      onDragStart={startSpecialistDrag}
      onDragEnd={endSpecialistDrag}
    />
  );

  const listContent = (
    <>
      {(note || (!specialists && rosterSwr.error)) && <div className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500" role="alert">{note || rosterSwr.error}</div>}
      {loading && <div className="text-[11px] text-ink-dim">{tr("loading specialists…")}</div>}

      <SpecialistSection
        label={tr("workspace specialists")}
        rows={workspaceRows}
        empty={tr("No specialists in {workspace} yet.", { workspace: activeWorkspaceLabel || tr("this workspace") })}
        dropScope="workspace"
        dropActive={dropScope === "workspace"}
        onDropScopeDragOver={dropScopeDragOver}
        onDropScopeDragLeave={dropScopeDragLeave}
        onDropScopeDrop={dropScopeDrop}
      >
        {renderRow}
      </SpecialistSection>
      <SpecialistSection
        label={tr("personal specialists")}
        rows={personalRows}
        empty={tr("No personal specialists yet.")}
        dropScope="personal"
        dropActive={dropScope === "personal"}
        onDropScopeDragOver={dropScopeDragOver}
        onDropScopeDragLeave={dropScopeDragLeave}
        onDropScopeDrop={dropScopeDrop}
      >
        {renderRow}
      </SpecialistSection>

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label={tr("Create specialist")}>
          <form
            className="flex w-full max-w-sm flex-col gap-3 rounded-xl border border-subtle bg-main p-4 font-mono shadow-2xl"
            onSubmit={(e) => { e.preventDefault(); void createSpecialist(); }}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[12px] font-semibold text-ink-primary">{tr("New specialist")}</h2>
              <button type="button" onClick={() => setCreateOpen(false)} aria-label={tr("Close create specialist")} className="text-ink-dim hover:text-ink-primary"><X className="h-4 w-4" /></button>
            </div>
            <fieldset className="flex flex-col gap-1">
              <legend className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("scope")}</legend>
              <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
                <input type="radio" name="specialist-scope" value="workspace" checked={createScope === "workspace"} onChange={() => setCreateScope("workspace")} />
                {tr("Workspace — only")} {activeWorkspaceLabel || tr("this workspace")}
              </label>
              <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
                <input type="radio" name="specialist-scope" value="personal" checked={createScope === "personal"} onChange={() => setCreateScope("personal")} />
                {tr("Personal — available in every workspace")}
              </label>
            </fieldset>
            <label className="flex flex-col gap-1">
              <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("name")}</span>
              <input value={createName} onChange={(e) => { setCreateName(e.target.value); if (!createSlug) setCreateSlug(""); }} className={surfaceInputClass} aria-label={tr("Specialist name")} placeholder={tr("Buchhaltung")} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("id")}</span>
              <input value={createSlug} onChange={(e) => setCreateSlug(slugify(e.target.value))} className={surfaceInputClass} aria-label={tr("Specialist id")} placeholder={slugify(createName) || "buchhaltung"} />
            </label>
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => setCreateOpen(false)} className={surfaceBtnClass}>{tr("Cancel")}</button>
              <button type="submit" disabled={creating} className={surfaceBtnPrimaryClass}>{creating ? tr("Creating…") : tr("Create")}</button>
            </div>
          </form>
        </div>
      )}
    </>
  );

  if (embedded) {
    return (
      <section className="flex flex-col gap-2" aria-label={tr("Specialists")} data-testid="specialists-tab">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim">{tr("specialists")}</div>
          <div className="flex items-center gap-1.5">{actionButtons}</div>
        </div>
        {listContent}
      </section>
    );
  }

  return (
    <div data-testid="specialists-tab" className="flex min-h-0 flex-1 flex-col">
      <SurfaceShell
        title={tr("Specialists")}
        subtitle={tr("workspace roles plus personal cross-workspace specialists")}
        ariaLabel={tr("Specialists")}
        actions={actionButtons}
      >
        {listContent}
      </SurfaceShell>
    </div>
  );
}

export default SpecialistsTab;
