import { useCallback, useEffect, useMemo, useState } from "react";
import { Archive, Copy, Download, MoreHorizontal, Pencil, Power, PowerOff, RefreshCw, Trash2, X } from "lucide-react";
import type { KlankerInstance, TeamManifest, WorkspaceRow } from "../types/klanker";
import type { SpecialistScope, SpecialistRoster } from "../services/api";
import { api } from "../services/api";
import { dialogs } from "../services/dialogs";
import { listMissionJobs, type MissionJob } from "../services/missionControl";
import { specialistRosterKey, swrKey, useSWR } from "../hooks/useSWR";
import { personaVisibleLabel } from "../firstPersona";
import type { MainClientProfile } from "../mainClient";
import type { StartPick } from "../services/overviewApi";
import { lookOf, type BlockLook, type PersonaPicture } from "../activity/appearance";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { surfaceBtnClass, surfaceBtnPrimaryClass, surfaceInputClass } from "./SurfaceShell";
import { t as tr, useI18n } from "../i18n";
import { isMainKlankerRow, slugify, specialistCopyFields, agentPayload } from "./agentOps";

export interface AgentRow {
  id: string;
  name?: string;
  role?: string;
  accepts_messages?: boolean;
  scope?: SpecialistScope;
  model?: string;
  default_model?: string;
  builtin?: boolean;
  team?: TeamManifest;
  system_append?: string;
  system_prompt?: string;
  role_prompt?: string;
  notes?: string;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
  workspace?: string;
  [key: string]: unknown;
}

type UiRow = AgentRow & { scope: SpecialistScope };

export interface AgentsSectionProps {
  instance?: KlankerInstance | null;
  workspace: string;
  workspaces: WorkspaceRow[];
  agents?: AgentRow[];
  teams?: AgentRow[];
  /** Optional pre-loaded orchestrator jobs used for live work status. */
  jobs?: MissionJob[];
  mainClient?: MainClientProfile;
  onOpenAgent?: (workspace: string, persona: string) => void;
  onEditAgent?: (id: string, scope?: SpecialistScope) => void;
  onNewAgent?: () => void;
  onOpenTeam?: (workspace: string, session: string, lead: string) => void;
  startPick?: StartPick;
}

function isTeamRow(row: AgentRow): boolean {
  return !!(row.team && Array.isArray(row.team.members));
}

function scoped(row: AgentRow): UiRow {
  return { ...row, scope: row.scope === "personal" ? "personal" : "workspace" };
}

function normalizeAgentRows(rows: AgentRow[] | undefined, mainClient?: MainClientProfile): UiRow[] {
  return (rows || [])
    .map(scoped)
    .filter((row) => !isTeamRow(row) && row.builtin !== true && !isMainKlankerRow(row, mainClient));
}

function normalizeTeamRows(rows: AgentRow[] | undefined): UiRow[] {
  return (rows || []).map(scoped).filter(isTeamRow);
}

function rowKey(row: Pick<UiRow, "id" | "scope">): string {
  return `${row.scope}:${row.id}`;
}

function labelOf(row: AgentRow): string {
  return personaVisibleLabel(row);
}

function modelOf(row: AgentRow): string {
  return String(row.model || row.default_model || "").trim();
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((row) => String(row || "").trim()).filter(Boolean);
  if (typeof value === "string") return value.split(/[,\n]/).map((row) => row.trim()).filter(Boolean);
  return [];
}

function capabilityLabels(row: AgentRow): string[] {
  return Array.from(new Set([...stringList(row.capabilities), ...stringList(row.skills), ...stringList(row.tools)])).slice(0, 4);
}

function liveJob(job: MissionJob | undefined): boolean {
  return !!job && ["queued", "running", "waiting", "waiting_input", "blocked"].includes((job.status || "").toLowerCase());
}

function jobLabel(job: MissionJob): string {
  return job.step_summary || job.title || job.prompt || job.summary || job.id;
}

function AgentFace({ workspace, row, size = 34, job }: { workspace: string; row: AgentRow; size?: number; job?: MissionJob }) {
  return (
    <PersonaActivityAvatar
      workspace={workspace}
      personaId={row.id}
      personaName={labelOf(row)}
      session={String(job?.session_id || job?.run_id || job?.id || `agent:${row.id}`)}
      forceLive={liveJob(job)}
      fallbackLook={row.appearance || lookOf(row.id)}
      fallbackAvatar={row.avatar ?? null}
      size={size}
      slot="sidebar"
      allowSleep={false}
    />
  );
}

function TeamEditor({
  team,
  agents,
  workspace,
  busy,
  onClose,
  onSave,
}: {
  team?: UiRow;
  agents: UiRow[];
  workspace: string;
  busy: boolean;
  onClose: () => void;
  onSave: (fields: { id: string; name: string; members: string[]; lead: string; system_append: string; limit: number }) => void;
}) {
  useI18n();
  const [name, setName] = useState(team?.name || "");
  const [members, setMembers] = useState<string[]>(team?.team?.members || []);
  const [lead, setLead] = useState(team?.team?.lead || "");
  const [work, setWork] = useState(team?.system_append || "");
  const [limit, setLimit] = useState(String(team?.team?.limit || 12));
  const [error, setError] = useState("");
  const toggleMember = (id: string) => {
    setError("");
    setMembers((cur) => {
      const next = cur.includes(id) ? cur.filter((item) => item !== id) : cur.length >= 6 ? cur : [...cur, id];
      if (!next.includes(lead)) setLead(next[0] || "");
      return next;
    });
  };
  const submit = () => {
    const cleanName = name.trim();
    const cleanWork = work.trim();
    const max = Number.parseInt(limit, 10) || 12;
    if (!cleanName) return setError(tr("team name is required"));
    if (members.length < 2 || members.length > 6) return setError(tr("choose 2 to 6 members"));
    if (!members.includes(lead)) return setError(tr("choose a lead"));
    if (!cleanWork) return setError(tr("how they work is required"));
    if (max < 2 || max > 50) return setError(tr("Choose a number from 2 to 50."));
    onSave({
      id: team?.id || slugify(cleanName),
      name: cleanName,
      members,
      lead,
      system_append: cleanWork,
      limit: max,
    });
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label={tr(team ? "Edit team" : "Create team")}>
      <form
        className="flex max-h-[90vh] w-full max-w-md flex-col gap-3 overflow-y-auto rounded-xl border border-subtle bg-main p-4 font-mono shadow-2xl"
        onSubmit={(event) => { event.preventDefault(); submit(); }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[12px] font-semibold text-ink-primary">{tr(team ? "Edit team" : "New team")}</h2>
          <button type="button" onClick={onClose} aria-label={tr("Close team editor")} className="text-ink-dim hover:text-ink-primary"><X className="h-4 w-4" /></button>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("name")}</span>
          <input data-testid="team-name-input" value={name} onChange={(event) => setName(event.target.value)} className={surfaceInputClass} aria-label={tr("Team name")} />
        </label>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("members")}</legend>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {agents.map((agent) => {
              const on = members.includes(agent.id);
              return (
                <button
                  key={agent.id}
                  type="button"
                  data-testid={`team-member-${agent.id}`}
                  aria-pressed={on}
                  onClick={() => toggleMember(agent.id)}
                  className={`flex items-center gap-2 rounded-md border px-2 py-1.5 text-left text-[11px] ${on ? "border-accent text-ink-primary" : "border-subtle text-ink-secondary"}`}
                >
                  <AgentFace workspace={workspace} row={agent} size={22} />
                  <span className="min-w-0 flex-1 truncate">{labelOf(agent)}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("lead")}</span>
          <select data-testid="team-lead-input" value={lead} onChange={(event) => setLead(event.target.value)} className={surfaceInputClass} aria-label={tr("Team lead")}>
            {members.map((id) => {
              const agent = agents.find((row) => row.id === id);
              return <option key={id} value={id}>{agent ? labelOf(agent) : id}</option>;
            })}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("how they work")}</span>
          <textarea data-testid="team-work-input" value={work} onChange={(event) => setWork(event.target.value)} className={`${surfaceInputClass} min-h-20`} aria-label={tr("How the team works")} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("The lead checks the progress after so many messages")}</span>
          <input data-testid="team-limit-input" type="number" min={2} max={50} value={limit} onChange={(event) => setLimit(event.target.value)} className={surfaceInputClass} aria-label={tr("Team limit")} />
        </label>
        {error ? <div role="alert" className="text-[11px] text-red-500">{error}</div> : null}
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className={surfaceBtnClass}>{tr("Cancel")}</button>
          <button type="submit" data-testid="team-save" disabled={busy} onClick={(event) => { event.preventDefault(); submit(); }} className={surfaceBtnPrimaryClass}>{busy ? tr("Saving…") : tr("Save")}</button>
        </div>
      </form>
    </div>
  );
}

function CreateAgentDialog({
  workspaceLabel,
  busy,
  onClose,
  onCreate,
}: {
  workspaceLabel: string;
  busy: boolean;
  onClose: () => void;
  onCreate: (scope: SpecialistScope, id: string, name: string) => void;
}) {
  useI18n();
  const [scope, setScope] = useState<SpecialistScope>("workspace");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label={tr("Create agent")}>
      <form
        className="flex w-full max-w-sm flex-col gap-3 rounded-xl border border-subtle bg-main p-4 font-mono shadow-2xl"
        onSubmit={(event) => {
          event.preventDefault();
          const id = (slug || slugify(name)).trim();
          if (id) onCreate(scope, id, name.trim());
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[12px] font-semibold text-ink-primary">{tr("New agent")}</h2>
          <button type="button" onClick={onClose} aria-label={tr("Close create agent")} className="text-ink-dim hover:text-ink-primary"><X className="h-4 w-4" /></button>
        </div>
        <fieldset className="flex flex-col gap-1">
          <legend className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("scope")}</legend>
          <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
            <input type="radio" name="agent-scope" value="workspace" checked={scope === "workspace"} onChange={() => setScope("workspace")} />
            {tr("Workspace — only")} {workspaceLabel}
          </label>
          <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
            <input type="radio" name="agent-scope" value="personal" checked={scope === "personal"} onChange={() => setScope("personal")} />
            {tr("Personal — available in every workspace")}
          </label>
        </fieldset>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("name")}</span>
          <input value={name} onChange={(event) => setName(event.target.value)} className={surfaceInputClass} aria-label={tr("Agent name")} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("id")}</span>
          <input value={slug} onChange={(event) => setSlug(slugify(event.target.value))} className={surfaceInputClass} aria-label={tr("Agent id")} placeholder={slugify(name)} />
        </label>
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className={surfaceBtnClass}>{tr("Cancel")}</button>
          <button type="submit" disabled={busy} className={surfaceBtnPrimaryClass}>{busy ? tr("Creating…") : tr("Create")}</button>
        </div>
      </form>
    </div>
  );
}

export function AgentsSection({
  instance,
  workspace,
  workspaces,
  agents,
  teams,
  jobs,
  mainClient,
  onOpenAgent,
  onEditAgent,
  onNewAgent,
  onOpenTeam,
  startPick,
}: AgentsSectionProps) {
  useI18n();
  const { openMenu } = useContextMenu();
  const rosterSwr = useSWR<SpecialistRoster>(
    instance ? specialistRosterKey(instance.id, workspace) : `agents:no-instance:${workspace}`,
    () => instance ? api.listSpecialistsScoped(instance, workspace) : Promise.resolve({ workspace: [], personal: [], all: [] }),
    { ttlMs: 60_000, persist: "session", enabled: !!instance && !agents }
  );
  const personasSwr = useSWR(
    instance ? swrKey(instance.id, workspace, "personas") : `agent-personas:no-instance:${workspace}`,
    () => instance ? api.listPersonas(instance, workspace) : Promise.resolve([]),
    { enabled: !!instance && !teams }
  );
  const jobsSwr = useSWR(
    instance ? swrKey(instance.id, workspace, "mission-jobs") : `agent-jobs:no-instance:${workspace}`,
    () => instance ? listMissionJobs(instance, workspace) : Promise.resolve([]),
    { ttlMs: 10_000, persist: "session", enabled: !!instance && !!workspace && !jobs }
  );
  const [createdAgents, setCreatedAgents] = useState<UiRow[]>([]);
  const [createdTeams, setCreatedTeams] = useState<UiRow[]>([]);
  const [overrides, setOverrides] = useState<Record<string, Partial<UiRow>>>({});
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  const [copyRow, setCopyRow] = useState<UiRow | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [teamEditor, setTeamEditor] = useState<{ team?: UiRow; open: boolean }>({ open: false });
  const [startTeamId, setStartTeamId] = useState("");
  const [startText, setStartText] = useState("");
  const [busyId, setBusyId] = useState("");
  const [note, setNote] = useState("");

  useEffect(() => {
    setCreatedAgents([]);
    setCreatedTeams([]);
    setOverrides({});
    setDeleted(new Set());
    setCopyRow(null);
    setStartTeamId("");
    setStartText("");
    setNote("");
  }, [workspace, instance?.id]);

  const sourceRows = useMemo(() => agents ?? rosterSwr.data?.all ?? [], [agents, rosterSwr.data]);
  const baseAgents = useMemo(() => normalizeAgentRows(sourceRows, mainClient), [sourceRows, mainClient]);
  const mergedAgents = useMemo(() => {
    const rows = [...baseAgents];
    for (const row of createdAgents) {
      if (!rows.some((item) => rowKey(item) === rowKey(row))) rows.push(row);
    }
    return rows
      .map((row) => ({ ...row, ...overrides[rowKey(row)] }))
      .filter((row) => !deleted.has(rowKey(row)));
  }, [baseAgents, createdAgents, overrides, deleted]);

  const mergedTeams = useMemo(() => {
    const byId = new Map<string, UiRow>();
    if (!teams) for (const row of normalizeTeamRows(personasSwr.data as AgentRow[])) byId.set(row.id, row);
    for (const row of normalizeTeamRows(teams ?? sourceRows)) if (!byId.has(row.id)) byId.set(row.id, row);
    for (const row of createdTeams) byId.set(row.id, row);
    return Array.from(byId.values())
      .map((row) => ({ ...row, ...overrides[rowKey(row)] }))
      .filter((row) => !deleted.has(rowKey(row)));
  }, [teams, personasSwr.data, sourceRows, createdTeams, overrides, deleted]);

  const agentById = useMemo(() => new Map(mergedAgents.map((row) => [row.id, row])), [mergedAgents]);
  const jobsByAgent = useMemo(() => {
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
  const workspaceLabel = workspaces.find((row) => row.id === workspace)?.label || workspace;

  const patchLocal = useCallback((row: UiRow, patch: Partial<UiRow>) => {
    setOverrides((cur) => ({ ...cur, [rowKey(row)]: { ...cur[rowKey(row)], ...patch } }));
  }, []);

  const toggleAgent = useCallback(async (row: UiRow) => {
    if (!instance || busyId) return;
    const next = row.accepts_messages === false;
    setBusyId(row.id);
    setNote("");
    try {
      await api.patchSpecialist(instance, workspace, row.scope, row.id, { accepts_messages: next });
      patchLocal(row, { accepts_messages: next, enabled: next });
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId, workspace, patchLocal]);

  const removeAgent = useCallback(async (row: UiRow, hard: boolean) => {
    if (!instance || busyId) return;
    const confirmed = await dialogs.confirm(
      hard
        ? tr('Permanently delete agent "{name}"? This cannot be undone.', { name: labelOf(row) })
        : tr('Archive agent "{name}"? You can restore it in Settings → Archive.', { name: labelOf(row) }),
      hard ? { danger: true } : undefined,
    );
    if (!confirmed) return;
    setBusyId(row.id);
    setNote("");
    try {
      await api.deleteSpecialist(instance, workspace, row.scope, row.id, hard);
      setDeleted((cur) => new Set([...cur, rowKey(row)]));
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId, workspace]);

  const copyAgentTo = useCallback(async (row: UiRow, targetWorkspace: string) => {
    if (!instance || busyId) return;
    setBusyId(row.id);
    setNote("");
    try {
      await api.createSpecialist(instance, targetWorkspace, "workspace", specialistCopyFields(agentPayload(row), "workspace"));
      setCopyRow(null);
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId]);

  const copyAgentToScope = useCallback(async (row: UiRow, targetScope: SpecialistScope) => {
    if (!instance || busyId || row.scope === targetScope) return;
    setBusyId(row.id);
    setNote("");
    try {
      const created = await api.createSpecialist(instance, workspace, targetScope, specialistCopyFields(agentPayload(row), targetScope));
      const uiRow = { ...(created as AgentRow), scope: targetScope };
      setCreatedAgents((cur) => [...cur.filter((item) => rowKey(item) !== rowKey(uiRow)), uiRow]);
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId, workspace]);

  const exportAgent = useCallback((row: UiRow) => {
    setNote("");
    try {
      if (typeof URL.createObjectURL !== "function") throw new Error("agent export download unavailable");
      const payload = agentPayload(row);
      const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${row.id}.agent.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const menuItems = useCallback((row: UiRow): ContextMenuItem[] => {
    const active = row.accepts_messages !== false;
    return [
      {
        id: "edit-agent",
        label: tr("Edit agent"),
        icon: <Pencil className="h-3.5 w-3.5" />,
        disabled: !onEditAgent,
        onSelect: () => onEditAgent?.(row.id, row.scope),
      },
      {
        id: "copy-agent",
        label: tr("Copy to another workspace"),
        icon: <Copy className="h-3.5 w-3.5" />,
        disabled: !instance || workspaces.filter((item) => item.id !== workspace).length === 0,
        onSelect: () => setCopyRow(row),
      },
      {
        id: "copy-agent-scope",
        label: tr(row.scope === "workspace" ? "Copy to Personal Agents" : "Copy to Workspace Agents"),
        icon: <Copy className="h-3.5 w-3.5" />,
        disabled: !instance,
        onSelect: () => void copyAgentToScope(row, row.scope === "workspace" ? "personal" : "workspace"),
      },
      {
        id: "export-agent",
        label: tr("Export agent"),
        icon: <Download className="h-3.5 w-3.5" />,
        onSelect: () => exportAgent(row),
      },
      {
        id: "pause-agent",
        label: tr(active ? "Pause agent" : "Resume agent"),
        icon: active ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />,
        disabled: !instance,
        onSelect: () => void toggleAgent(row),
      },
      {
        id: "archive-agent",
        label: tr("Archive"),
        icon: <Archive className="h-3.5 w-3.5" />,
        disabled: !instance,
        onSelect: () => void removeAgent(row, false),
      },
      {
        id: "delete-agent",
        label: tr("Delete permanently"),
        icon: <Trash2 className="h-3.5 w-3.5" />,
        danger: true,
        disabled: !instance,
        onSelect: () => void removeAgent(row, true),
      },
    ];
  }, [onEditAgent, instance, workspaces, workspace, copyAgentToScope, exportAgent, toggleAgent, removeAgent]);

  const refreshAgents = useCallback(async () => {
    setNote("");
    try {
      await rosterSwr.revalidate();
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    }
  }, [rosterSwr.revalidate]);

  const openAgentMenuAt = useCallback((row: UiRow, x: number, y: number) => {
    openMenu({ clientX: x, clientY: y, pointerType: "touch", preventDefault: () => {}, stopPropagation: () => {} }, menuItems(row));
  }, [openMenu, menuItems]);
  const bindAgentLongPress = useLongPress<UiRow>((row, point) => openAgentMenuAt(row, point.x, point.y), { ms: 450 });

  const createAgent = useCallback(async (scope: SpecialistScope, id: string, name: string) => {
    if (!instance) {
      onNewAgent?.();
      return;
    }
    if (busyId) return;
    setBusyId(id);
    setNote("");
    try {
      const row = await api.createSpecialist(instance, workspace, scope, {
        id,
        name,
        system_append: "",
        notes: "",
        accepts_messages: true,
      });
      setCreatedAgents((cur) => [...cur, { ...(row as AgentRow), scope }]);
      setCreateOpen(false);
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, onNewAgent, busyId, workspace]);

  const saveTeam = useCallback(async (fields: { id: string; name: string; members: string[]; lead: string; system_append: string; limit: number }) => {
    if (!instance || busyId) return;
    setBusyId(fields.id);
    setNote("");
    try {
      const saved = await api.saveTeam(instance, workspace, fields.id, fields);
      const row: UiRow = {
        ...(mergedTeams.find((item) => item.id === fields.id) || { id: fields.id }),
        name: saved.name || fields.name,
        system_append: fields.system_append,
        team: saved.team || { members: fields.members, lead: fields.lead, limit: fields.limit },
        accepts_messages: true,
        scope: "workspace",
      };
      setCreatedTeams((cur) => [...cur.filter((item) => item.id !== fields.id), row]);
      patchLocal(row, row);
      setTeamEditor({ open: false });
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId, workspace, mergedTeams, patchLocal]);

  const removeTeam = useCallback(async (row: UiRow, hard: boolean) => {
    if (!instance || busyId) return;
    const confirmed = await dialogs.confirm(
      hard
        ? tr('Permanently delete team "{name}"? This cannot be undone.', { name: labelOf(row) })
        : tr('Archive team "{name}"? You can restore it in Settings → Archive.', { name: labelOf(row) }),
      hard ? { danger: true } : undefined,
    );
    if (!confirmed) return;
    setBusyId(row.id);
    setNote("");
    try {
      await api.deletePersona(instance, workspace, row.id, hard);
      setDeleted((cur) => new Set([...cur, rowKey(row)]));
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, busyId, workspace]);

  const teamMenuItems = useCallback((row: UiRow): ContextMenuItem[] => [
    {
      id: "edit-team",
      label: tr("Edit team"),
      icon: <Pencil className="h-3.5 w-3.5" />,
      onSelect: () => setTeamEditor({ open: true, team: row }),
    },
    {
      id: "archive-team",
      label: tr("Archive"),
      icon: <Archive className="h-3.5 w-3.5" />,
      disabled: !instance,
      onSelect: () => void removeTeam(row, false),
    },
    {
      id: "delete-team",
      label: tr("Delete permanently"),
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      disabled: !instance,
      onSelect: () => void removeTeam(row, true),
    },
  ], [instance, removeTeam]);

  const startTeam = useCallback(async (row: UiRow) => {
    const text = startText.trim();
    if (!instance || !text || busyId) return;
    setBusyId(row.id);
    setNote("");
    try {
      const started = await api.startTeam(instance, row.id, { workspace, text, ...startPick });
      setStartText("");
      setStartTeamId("");
      onOpenTeam?.(workspace, started.session, row.team?.lead || "");
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId("");
    }
  }, [instance, startText, busyId, workspace, onOpenTeam, startPick]);

  return (
    <section className="ov-agents" data-testid="agents-section" aria-label={tr("Agents")}>
      <div className="flex items-center justify-between gap-2 px-1">
        <h2 className="text-[14px] font-semibold text-ink-primary">{tr("Agents")}</h2>
        <div className="flex items-center gap-1.5">
          {instance && !agents ? (
            <button
              type="button"
              data-testid="refresh-agents-btn"
              aria-label={tr("Refresh agents")}
              title={tr("Refresh agents")}
              onClick={() => void refreshAgents()}
              className="ov-btn inline-flex h-7 w-7 items-center justify-center px-0"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          ) : null}
          <button
            type="button"
            data-testid="new-agent-btn"
            onClick={() => instance ? setCreateOpen(true) : onNewAgent?.()}
            className="ov-btn"
          >
            {tr("+ Agent")}
          </button>
          <button
            type="button"
            data-testid="new-team-btn"
            onClick={() => setTeamEditor({ open: true })}
            className="ov-btn"
          >
            {tr("+ Team")}
          </button>
        </div>
      </div>
      {note ? <div role="alert" className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500">{note}</div> : null}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3" data-testid="agent-cards">
        {mergedAgents.map((row) => {
          const active = row.accepts_messages !== false;
          const model = modelOf(row);
          const activeJob = jobsByAgent.get(row.id) || jobsByAgent.get(labelOf(row));
          const working = liveJob(activeJob);
          const capabilities = capabilityLabels(row);
          const status = !active ? "paused" : working ? "working" : "active";
          return (
            <article
              key={rowKey(row)}
              data-testid={`agent-card-${row.id}`}
              data-agent-scope={row.scope}
              data-agent-active={active ? "true" : "false"}
              className="flex min-w-0 cursor-pointer items-center gap-2 rounded-2xl border border-subtle bg-surface/60 px-3 py-2.5 transition-colors hover:bg-hover/60"
              onClick={() => onOpenAgent?.(workspace, row.id)}
              onContextMenu={(event) => openMenu(event, menuItems(row))}
              {...bindAgentLongPress(row)}
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center" data-testid={`agent-face-${row.id}`}>
                <AgentFace workspace={workspace} row={row} job={activeJob} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="min-w-0 truncate text-[13px] font-semibold text-ink-primary">{labelOf(row)}</span>
                <span className="min-w-0 truncate text-[12px] text-ink-muted">
                  {row.role && row.role !== "specialist" ? row.role : tr("Agent")}{model ? ` · ${model}` : ""}{row.scope === "personal" ? ` · ${tr("personal")}` : ""}{!active ? ` · ${tr("paused")}` : ""}
                </span>
                {working && activeJob ? (
                  <span className="min-w-0 truncate text-[11px] text-accent" title={jobLabel(activeJob)} data-testid={`agent-job-${row.id}`}>{jobLabel(activeJob)}</span>
                ) : null}
                {capabilities.length > 0 ? (
                  <span className="flex min-w-0 flex-wrap items-center gap-1" data-testid={`agent-capabilities-${row.id}`}>
                    {capabilities.map((capability) => (
                      <span key={capability} className="rounded-full border border-subtle px-1.5 py-0.5 font-mono text-[9px] text-ink-dim">{capability}</span>
                    ))}
                  </span>
                ) : null}
              </span>
              <span
                className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider ${active ? "border-accent text-accent" : "border-strong text-ink-dim"}`}
                data-testid={`agent-status-${row.id}`}
                data-agent-status={status}
                title={working && activeJob ? jobLabel(activeJob) : undefined}
              >
                {tr(status)}
              </span>
              {instance ? (
                <>
                  <button
                    type="button"
                    data-testid={`agent-archive-${row.id}`}
                    aria-label={tr("Archive agent")}
                    title={tr("Archive")}
                    disabled={busyId === row.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeAgent(row, false);
                    }}
                    className="inline-flex h-7 w-7 max-md:h-9 max-md:w-9 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary disabled:opacity-40"
                  >
                    <Archive className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid={`agent-delete-${row.id}`}
                    aria-label={tr("Delete agent permanently")}
                    title={tr("Delete permanently")}
                    disabled={busyId === row.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeAgent(row, true);
                    }}
                    className="inline-flex h-7 w-7 max-md:h-9 max-md:w-9 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : null}
              <button
                type="button"
                data-testid={`agent-menu-${row.id}`}
                aria-label={tr("Agent menu")}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary"
                onClick={(event) => {
                  event.stopPropagation();
                  openAgentMenuAt(row, event.clientX, event.clientY);
                }}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </article>
          );
        })}
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="team-cards">
        {mergedTeams.map((row) => {
          const members = row.team?.members || [];
          const startOpen = startTeamId === row.id;
          return (
            <article key={rowKey(row)} data-testid={`team-card-${row.id}`} className="rounded-2xl border border-subtle bg-surface/60 px-3 py-2.5 transition-colors hover:bg-hover/60">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex shrink-0 items-center -space-x-2">
                  {members.slice(0, 6).map((member) => {
                    const agent = agentById.get(member) || ({ id: member, name: member } as AgentRow);
                    return (
                      <span key={member} className="rounded-full border border-main bg-main" data-testid={`team-face-${row.id}-${member}`}>
                        <AgentFace workspace={workspace} row={agent} size={24} />
                      </span>
                    );
                  })}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="min-w-0 truncate text-[13px] font-semibold text-ink-primary">{labelOf(row)}</span>
                  <span className="min-w-0 truncate text-[12px] text-ink-muted">{tr("{count} members", { count: members.length })}</span>
                </span>
                <button
                  type="button"
                  data-testid={`team-start-${row.id}`}
                  className="ov-btn ov-btn-primary"
                  onClick={() => {
                    setStartTeamId(startOpen ? "" : row.id);
                    setStartText("");
                  }}
                >
                  {tr("Start")}
                </button>
                {instance ? (
                  <>
                    <button
                      type="button"
                      data-testid={`team-archive-${row.id}`}
                      aria-label={tr("Archive team")}
                      title={tr("Archive")}
                      disabled={busyId === row.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        void removeTeam(row, false);
                      }}
                      className="inline-flex h-7 w-7 max-md:h-9 max-md:w-9 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary disabled:opacity-40"
                    >
                      <Archive className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid={`team-delete-${row.id}`}
                      aria-label={tr("Delete team permanently")}
                      title={tr("Delete permanently")}
                      disabled={busyId === row.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        void removeTeam(row, true);
                      }}
                      className="inline-flex h-7 w-7 max-md:h-9 max-md:w-9 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  data-testid={`team-menu-${row.id}`}
                  aria-label={tr("Team menu")}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary"
                  onClick={(event) => {
                    event.stopPropagation();
                    openMenu({ clientX: event.clientX, clientY: event.clientY, pointerType: "mouse", preventDefault: () => {}, stopPropagation: () => {} }, teamMenuItems(row));
                  }}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              </div>
              {startOpen ? (
                <form
                  className="mt-2 flex items-center gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void startTeam(row);
                  }}
                >
                  <input
                    data-testid="team-task-input"
                    value={startText}
                    onChange={(event) => setStartText(event.target.value)}
                    className={surfaceInputClass}
                    aria-label={tr("Team task")}
                    placeholder={tr("What should the team do?")}
                    autoFocus
                  />
                  <button type="submit" data-testid="team-task-send" disabled={!startText.trim() || busyId === row.id} onClick={(event) => { event.preventDefault(); void startTeam(row); }} className={surfaceBtnPrimaryClass}>{tr("Start")}</button>
                </form>
              ) : null}
            </article>
          );
        })}
      </div>

      {createOpen ? (
        <CreateAgentDialog
          workspaceLabel={workspaceLabel}
          busy={!!busyId}
          onClose={() => setCreateOpen(false)}
          onCreate={(scope, id, name) => void createAgent(scope, id, name)}
        />
      ) : null}
      {teamEditor.open ? (
        <TeamEditor
          team={teamEditor.team}
          agents={mergedAgents}
          workspace={workspace}
          busy={!!busyId}
          onClose={() => setTeamEditor({ open: false })}
          onSave={(fields) => void saveTeam(fields)}
        />
      ) : null}
      {copyRow ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label={tr("Copy agent")}>
          <div className="flex w-full max-w-xs flex-col gap-2 rounded-xl border border-subtle bg-main p-4 font-mono shadow-2xl">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[12px] font-semibold text-ink-primary">{tr("Copy to workspace")}</h2>
              <button type="button" onClick={() => setCopyRow(null)} aria-label={tr("Close copy agent")} className="text-ink-dim hover:text-ink-primary"><X className="h-4 w-4" /></button>
            </div>
            {workspaces.filter((item) => item.id !== workspace).map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`copy-agent-target-${item.id}`}
                className="rounded-md border border-subtle px-2.5 py-2 text-left text-[11px] text-ink-secondary hover:border-strong hover:bg-hover hover:text-ink-primary"
                onClick={() => void copyAgentTo(copyRow, item.id)}
              >
                {item.label || item.id}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default AgentsSection;
