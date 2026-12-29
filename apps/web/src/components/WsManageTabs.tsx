import React, { useCallback, useState } from "react";
import { Select } from "./ui/Select";
import { RefreshCw, Trash2 } from "lucide-react";
import { t } from "../i18n";
import type { KlankerInstance } from "../types/klanker";
import { api, serializePersonaRowsForStorage } from "../services/api";
import { invalidateSWR, invalidateSWRPrefix, swrKey, useSWR } from "../services/swrCache";
import { dialogs } from "../services/dialogs";
import { PlannedList } from "./PlannedList";
import { TracesPanel } from "./TracesPanel";
import { inputClass } from "./ui/inputClass";
import { readSkill, writeMemoryFile, writeSkill } from "../services/workbenchApi";
import { WsManageNotes as WsManageNotesImpl, WsRecordsPanel, WsUsagePanel } from "./WsDataPanels";

const btnClass =
  "inline-flex items-center gap-1 px-2 py-1 border border-strong rounded-md text-ink-secondary hover:text-ink-primary hover:bg-elevated transition-colors";

export const WsManageNotes = WsManageNotesImpl;

/** Skills of the workspace and what is planned in it. */
export const WsSkillsRoutinesTab: React.FC<{ instance: KlankerInstance; workspace: string }> = ({
  instance,
  workspace,
}) => {
  const [errorNote, setErrorNote] = useState("");
  const [skillOpen, setSkillOpen] = useState<{ name: string; content: string } | null>(null);
  const skillsKey = swrKey(instance.id, workspace, "skills");
  const skillsSwr = useSWR(
    skillsKey,
    () => api.listSkills(instance, workspace),
    { ttlMs: 30_000, persist: "session" }
  );
  const skills = skillsSwr.data ?? [];
  const refreshSkills = skillsSwr.refresh;

  const load = useCallback(async () => {
    setErrorNote("");
    try {
      await refreshSkills();
    } catch (e) {
      setErrorNote(e instanceof Error ? e.message : String(e));
    }
  }, [refreshSkills]);

  const openSkill = async (name: string) => {
    setErrorNote("");
    try {
      const content = await readSkill(instance, workspace, name);
      setSkillOpen({ name, content });
    } catch (e) {
      setErrorNote(e instanceof Error ? e.message : String(e));
    }
  };

  const saveSkill = async () => {
    if (!skillOpen) return;
    setErrorNote("");
    try {
      await writeSkill(instance, workspace, skillOpen.name, skillOpen.content);
      invalidateSWR(skillsKey);
      await refreshSkills();
      setSkillOpen(null);
    } catch (e) {
      setErrorNote(e instanceof Error ? e.message : String(e));
    }
  };

  const delSkill = async (name: string) => {
    if (!(await dialogs.confirm(`Delete skill "${name}"?`, { danger: true }))) return;
    await api.deleteSkill(instance, workspace, name).then(load).catch((e) => setErrorNote(String(e)));
  };

  return (
    <div className="flex flex-col gap-3">
      <WsManageNotes error={errorNote || skillsSwr.error} status="" />

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">skills</span>
          <span className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSkillOpen({ name: "new-skill", content: "# Skill\n\n" })}
              className={btnClass}
            >
              {t("new skill")}
            </button>
            <button
              type="button"
              onClick={() => void load()}
              title="Refresh skills"
              aria-label="Refresh skills"
              className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-subtle text-ink-dim hover:border-strong hover:text-ink-primary"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </span>
        </div>
        {skillOpen ? (
          <div className="flex flex-col gap-2 border border-subtle rounded-md p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">{t("edit skill")}</span>
              <span className="flex items-center gap-1">
                <button type="button" onClick={() => void saveSkill()} className={btnClass}>
                  {t("save")}
                </button>
                <button type="button" onClick={() => setSkillOpen(null)} className={btnClass}>
                  {t("back")}
                </button>
              </span>
            </div>
            <input
              value={skillOpen.name}
              onChange={(e) => setSkillOpen({ ...skillOpen, name: e.target.value })}
              aria-label="skill name"
              className={`${inputClass} font-mono text-[11px]`}
            />
            <textarea
              value={skillOpen.content}
              onChange={(e) => setSkillOpen({ ...skillOpen, content: e.target.value })}
              aria-label="Edit skill"
              className={`${inputClass} h-56 resize-y font-mono text-[11px]`}
            />
          </div>
        ) : (
          <ul className="space-y-1.5">
            {skills.length === 0 && <li className="text-ink-dim">no skills in this workspace</li>}
            {skills.map((skill) => (
              <li key={skill.name} className="flex items-center justify-between gap-2 border border-subtle rounded-md px-2.5 py-1.5">
                <button type="button" onClick={() => void openSkill(skill.name)} className="min-w-0 flex-1 truncate text-left text-ink-primary hover:underline">
                  {skill.name}
                </button>
                <span className="shrink-0 flex items-center gap-2 text-ink-muted">
                  {skill.files}f · {(skill.bytes / 1024).toFixed(1)}k
                  <button onClick={() => void delSkill(skill.name)} className={btnClass} aria-label={`delete ${skill.name}`}>
                    <Trash2 className="w-3 h-3" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1 border-t border-subtle pt-3">
        <span className="text-[10px] uppercase tracking-wider text-ink-dim">{t("Planned")}</span>
        <div className="overflow-hidden rounded-md border border-subtle">
          <PlannedList instance={instance} workspace={workspace} />
        </div>
      </div>
    </div>
  );
};

/** Memory tab — list/filter/read/delete workspace memory files
 *  (absorbed from ManagePanel, klanker#160 U05). */
export const WsMemoryTab: React.FC<{ instance: KlankerInstance; workspace: string }> = ({ instance, workspace }) => {
  const [memQuery, setMemQuery] = useState("");
  const [memOpen, setMemOpen] = useState<{ path: string; content: string } | null>(null);
  const [note, setNote] = useState("");
  const memoryKey = swrKey(instance.id, workspace, "memory", memQuery);
  const memSwr = useSWR(
    memoryKey,
    () => api.listMemory(instance, workspace, memQuery),
    { ttlMs: 30_000, persist: "session" }
  );
  const memFiles = memSwr.data ?? [];

  const openMem = async (path: string) => {
    setNote("");
    try {
      const content = await api.readMemory(instance, workspace, path);
      setMemOpen({ path, content });
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  // Today's note may exist already (even outside the filter): then open it,
  // because saving an empty new one under that name would replace it.
  const newMem = async () => {
    setNote("");
    const path = `notes/${new Date().toISOString().slice(0, 10)}.md`;
    try {
      const all = await api.listMemory(instance, workspace, "");
      if (all.some((f) => f.path === path)) await openMem(path);
      else setMemOpen({ path, content: "" });
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const saveMem = async () => {
    if (!memOpen) return;
    setNote("");
    try {
      await writeMemoryFile(instance, workspace, memOpen.path, memOpen.content);
      invalidateSWRPrefix(swrKey(instance.id, workspace, "memory"));
      await memSwr.refresh();
      setMemOpen(null);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const delMem = async (path: string) => {
    if (!(await dialogs.confirm(`Delete memory file "${path}"?`, { danger: true }))) return;
    await api
      .deleteMemory(instance, workspace, path)
      .then(() => {
        setMemOpen(null);
        invalidateSWRPrefix(swrKey(instance.id, workspace, "memory"));
        return memSwr.refresh();
      })
      .catch((e) => setNote(String(e)));
  };

  return (
    <div className="flex flex-col gap-3">
      {(note || memSwr.error) && <div className="text-[11px] text-red-400 break-words">{note || memSwr.error}</div>}
      <div className="flex flex-col gap-2">
        {!memOpen ? (
          <>
            <div className="flex gap-1">
              <input className={inputClass} placeholder="filter…" value={memQuery} onChange={(e) => setMemQuery(e.target.value)} />
              <button
                type="button"
                onClick={() => void newMem()}
                className={`${btnClass} shrink-0`}
              >
                {t("new memory")}
              </button>
              <button
                type="button"
                onClick={() => void memSwr.refresh().catch((e) => setNote(e instanceof Error ? e.message : String(e)))}
                title={t("Refresh memory")}
                aria-label={t("Refresh memory")}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-subtle text-ink-dim hover:border-strong hover:text-ink-primary"
              >
                <RefreshCw className="w-3 h-3" />
              </button>
            </div>
            <ul className="space-y-1.5">
              {memFiles.length === 0 && <li className="text-ink-dim">no memory files</li>}
              {memFiles.map((f) => (
                <li key={f.path} className="flex items-center justify-between gap-2 border border-subtle rounded-md px-2.5 py-1.5">
                  <button onClick={() => void openMem(f.path)} className="text-ink-primary truncate text-left hover:underline">
                    {f.path}
                  </button>
                  <span className="shrink-0 flex items-center gap-2 text-ink-muted">
                    {(f.bytes / 1024).toFixed(1)}k
                    <button onClick={() => void delMem(f.path)} className={btnClass} aria-label={`delete ${f.path}`}>
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="flex flex-col gap-2 border border-subtle rounded-md p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">{t("edit memory")}</span>
              <span className="flex items-center gap-1">
                <button type="button" onClick={() => void saveMem()} className={btnClass}>
                  {t("save")}
                </button>
                <button onClick={() => setMemOpen(null)} className={btnClass}>
                  {t("back")}
                </button>
              </span>
            </div>
            <input
              value={memOpen.path}
              onChange={(e) => setMemOpen({ ...memOpen, path: e.target.value })}
              aria-label="memory path"
              className={`${inputClass} font-mono text-[11px]`}
            />
            <textarea
              value={memOpen.content}
              onChange={(e) => setMemOpen({ ...memOpen, content: e.target.value })}
              aria-label="Edit memory"
              className={`${inputClass} h-56 resize-y font-mono text-[11px]`}
            />
          </div>
        )}
      </div>
      <WsRecordsPanel instance={instance} workspace={workspace} />
    </div>
  );
};

/** Jobs & Traces tab — job runner scoped to this workspace plus the relay
 *  traces viewer (moved out of the legacy InstanceSheet, klanker#160 U05). */
export const WsJobsTracesTab: React.FC<{
  instance: KlankerInstance;
  workspace: string;
  onOpenSession?: (ws: string, persona: string, session: string) => void;
  /** Open the shared name step. This tab does not save an unnamed persona. */
  onNamePersona?: (workspaceId: string, suggestedName?: string) => void;
}> = ({ instance, workspace, onOpenSession, onNamePersona }) => {
  const [jobPersona, setJobPersona] = useState("");
  const [jobGoal, setJobGoal] = useState("");
  const [jobBusy, setJobBusy] = useState(false);
  const [jobNote, setJobNote] = useState<string | null>(null);
  const [newPersona, setNewPersona] = useState("");
  const [tracesOpen, setTracesOpen] = useState(false);
  const personasSwr = useSWR(
    swrKey(instance.id, workspace, "personas"),
    () => api.listPersonas(instance, workspace),
    { ttlMs: 30_000, persist: "session", enabled: !!workspace, serialize: serializePersonaRowsForStorage }
  );
  const personas = personasSwr.data ?? [];

  const jobPersonaEff = jobPersona || personas[0]?.id || "";
  const jobsSwr = useSWR(
    swrKey(instance.id, workspace, jobPersonaEff || "_", "jobs"),
    () => api.listJobs(instance, workspace, jobPersonaEff),
    { ttlMs: 15_000, persist: "session", enabled: !!workspace, refreshIntervalMs: 5000 }
  );
  const jobList = jobsSwr.data ?? [];

  const submitJob = async () => {
    const goal = jobGoal.trim();
    if (!goal || !workspace || !jobPersonaEff) return;
    setJobBusy(true);
    setJobNote(null);
    try {
      const job = await api.createJob(instance, {
        workspace,
        persona: jobPersonaEff,
        goal,
      });
      setJobNote(`job ${job.id || ""} queued`);
      setJobGoal("");
      await jobsSwr.refresh();
    } catch (e) {
      setJobNote(e instanceof Error ? e.message : String(e));
    } finally {
      setJobBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div>
          <label className="text-[10px] text-ink-muted uppercase tracking-wider block mb-1">Klanker</label>
          <Select
            value={jobPersonaEff}
            onChange={setJobPersona}
            ariaLabel="job Klanker"
            placeholder="(pick)"
            options={[
              ...(!jobPersonaEff ? [{ value: "", label: "(pick)" }] : []),
              ...personas.map((p) => ({ value: p.id, label: p.name || p.id })),
            ]}
          />
        </div>
        {personas.length === 0 && workspace && (
          <div className="flex gap-2 items-end">
            <input
              value={newPersona}
              onChange={(e) => setNewPersona(e.target.value)}
              placeholder="A short name"
              aria-label="Klanker name"
              className={inputClass}
            />
            <button
              type="button"
              disabled={!onNamePersona}
              onClick={() => {
                if (!onNamePersona) return;
                onNamePersona(workspace, newPersona.trim());
              }}
              className="px-3 py-1.5 bg-accent text-accent-ink rounded-md text-[11px] shrink-0 transition-opacity disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              Next
            </button>
          </div>
        )}
      </div>
      <div>
        <label className="text-[10px] text-ink-muted uppercase tracking-wider block mb-1">Goal</label>
        <textarea
          rows={3}
          value={jobGoal}
          onChange={(e) => setJobGoal(e.target.value)}
          placeholder="e.g. fix klanker#44: add delete buttons to the tree"
          className={`${inputClass} resize-none`}
        />
        <button
          type="button"
          onClick={() => void submitJob()}
          disabled={jobBusy || !jobGoal.trim() || !workspace || !jobPersonaEff}
          className="mt-2 px-4 py-1.5 bg-accent hover:bg-accent-hover disabled:bg-hover disabled:text-ink-dim text-accent-ink rounded-md text-[11px] transition-colors"
        >
          {jobBusy ? "queueing…" : "Run job"}
        </button>
        {(jobNote || personasSwr.error || jobsSwr.error) && <p className="mt-1 text-[11px] text-ink-muted">{jobNote || personasSwr.error || jobsSwr.error}</p>}
      </div>
      <div className="border-t border-subtle pt-3 space-y-2">
        {jobList.length === 0 ? (
          <p className="text-ink-dim">no jobs in this workspace</p>
        ) : (
          jobList.map((j) => (
            <button
              key={j.id}
              type="button"
              onClick={() => onOpenSession?.(workspace, jobPersonaEff, j.id)}
              title={onOpenSession ? "Open the job's chat" : undefined}
              className={`w-full text-left border border-strong bg-surface rounded-xl p-3 ${
                onOpenSession ? "hover:border-strong cursor-pointer" : ""
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-ink-primary text-[11px] leading-snug break-words min-w-0">{j.goal || j.id}</span>
                <span
                  className={`shrink-0 px-2 py-0.5 rounded-full border text-[10px] ${
                    j.status === "done"
                      ? "border-accent text-ink-primary"
                      : j.status === "failed" || j.status === "stopped"
                        ? "border-strong text-ink-secondary line-through"
                        : "border-strong text-ink-secondary animate-pulse"
                  }`}
                >
                  {j.status || "?"}
                </span>
              </div>
              {j.result && <div className="mt-1.5 text-[11px] text-ink-muted line-clamp-3">{j.result}</div>}
              <div className="mt-1.5 text-[10px] text-ink-dim truncate">{j.id}</div>
            </button>
          ))
        )}
      </div>

      <div className="border-t border-subtle pt-3">
        <button
          type="button"
          onClick={() => setTracesOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-ink-dim hover:text-ink-secondary"
        >
          <RefreshCw className="w-3 h-3" />
          {tracesOpen ? "− hide traces" : "+ traces"}
        </button>
        {tracesOpen && (
          <div className="mt-2 h-64 overflow-y-auto border border-subtle rounded-md">
            <TracesPanel instance={instance} workspace={workspace} />
          </div>
        )}
        <div className="mt-2">
          <WsUsagePanel instance={instance} workspace={workspace} />
        </div>
      </div>
    </div>
  );
};
