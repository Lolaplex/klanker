import React, { useCallback, useState } from "react";
import { Select } from "./ui/Select";
import { Pause, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { KlankerInstance, RoutineRow } from "../types/klanker";
import { api, serializePersonaRowsForStorage } from "../services/api";
import { invalidateSWRPrefix, swrKey, useSWR } from "../services/swrCache";
import { dialogs } from "../services/dialogs";
import { TracesPanel } from "./TracesPanel";
import { inputClass } from "./ui/inputClass";
import { Switch } from "./ui/Switch";

const btnClass =
  "inline-flex items-center gap-1 px-2 py-1 border border-strong rounded-md text-ink-secondary hover:text-ink-primary hover:bg-elevated transition-colors";

/** Default scope filter: the active workspace only — routines bound
 *  elsewhere hide behind the explicit show-all toggle (klanker#160 U05).
 *  Unscoped routines (no workspace key) count as everywhere-visible. */
export function filterRoutinesForWorkspace(
  routines: RoutineRow[],
  workspace: string,
  showAll: boolean
): RoutineRow[] {
  if (showAll) return routines;
  return routines.filter((r) => !r.workspace || r.workspace === workspace);
}

/** Note split (klanker#160 U05): failures render red, run output is a
 *  status and renders emerald — a routine reply must never look like an
 *  error. */
export const WsManageNotes: React.FC<{ error: string; status: string }> = ({ error, status }) => (
  <>
    {error && <div className="text-[11px] text-red-400 break-words">{error}</div>}
    {status && <div className="text-[11px] text-emerald-400 break-words">{status}</div>}
  </>
);

/** Skills & Routines tab of the unified workspace modal (klanker#160 U05).
 *  Absorbed from ManagePanel with two fixes: routines filter to the active
 *  workspace by default (optional show-all toggle), and run output is a
 *  status note (emerald) never rendered in the red error note. */
export const WsSkillsRoutinesTab: React.FC<{ instance: KlankerInstance; workspace: string }> = ({
  instance,
  workspace,
}) => {
  const [showAllWs, setShowAllWs] = useState(false);
  const [errorNote, setErrorNote] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [form, setForm] = useState({ name: "", prompt: "", at: "", cron: "", scope: "workspace" as "workspace" | "user" });
  const skillsSwr = useSWR(
    swrKey(instance.id, workspace, "skills"),
    () => api.listSkills(instance, workspace),
    { ttlMs: 30_000, persist: "session" }
  );
  const routinesSwr = useSWR(
    swrKey(instance.id, "routines"),
    () => api.listRoutines(instance),
    { ttlMs: 30_000, persist: "session" }
  );
  const skills = skillsSwr.data ?? [];
  const routines = routinesSwr.data ?? [];
  const refreshSkills = skillsSwr.refresh;
  const refreshRoutines = routinesSwr.refresh;

  const load = useCallback(async () => {
    setErrorNote("");
    try {
      await Promise.all([refreshSkills(), refreshRoutines()]);
    } catch (e) {
      setErrorNote(e instanceof Error ? e.message : String(e));
    }
  }, [refreshSkills, refreshRoutines]);

  const delSkill = async (name: string) => {
    if (!(await dialogs.confirm(`Delete skill "${name}"?`, { danger: true }))) return;
    await api.deleteSkill(instance, workspace, name).then(load).catch((e) => setErrorNote(String(e)));
  };

  const routineAct = async (routine: RoutineRow, action: "pause" | "resume" | "run" | "remove") => {
    const name = routine.name;
    if (action === "remove" && !(await dialogs.confirm(`Remove routine "${name}"?`, { danger: true }))) return;
    try {
      const routineScope = routine.scope || "workspace";
      const r = await api.routineAction(instance, name, action, {
        scope: routineScope,
        workspace: routineScope === "user" ? undefined : routine.workspace || workspace || undefined,
      });
      // Run output is a STATUS, never an error — the red error note is
      // reserved for actual failures (klanker#160 U05).
      if (action === "run") {
        setStatusNote(`run ${name}: ${r?.result?.status ?? "ok"} — ${String(r?.result?.reply || "").slice(0, 120)}`);
        setErrorNote("");
      }
      await load();
    } catch (e) {
      setErrorNote(e instanceof Error ? e.message : String(e));
      setStatusNote("");
    }
  };

  const addRoutine = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createRoutine(instance, {
        name: form.name.trim(),
        prompt: form.prompt.trim(),
        at: form.at.trim() || undefined,
        cron: form.cron.trim() || undefined,
        workspace: form.scope === "workspace" ? workspace || undefined : undefined,
        scope: form.scope,
      });
      setForm({ name: "", prompt: "", at: "", cron: "", scope: "workspace" });
      await load();
    } catch (err) {
      setErrorNote(err instanceof Error ? err.message : String(err));
    }
  };

  const shownRoutines = filterRoutinesForWorkspace(routines, workspace, showAllWs);
  const personalRoutines = shownRoutines.filter((r) => r.scope === "user");
  const workspaceRoutines = shownRoutines.filter((r) => r.scope !== "user");
  const fmtRunTime = (value?: string) => {
    if (!value) return "";
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return value;
    const diff = Date.now() - ms;
    if (diff >= 0 && diff < 60_000) return "just now";
    if (diff >= 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff >= 0 && diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return new Date(ms).toLocaleString();
  };
  const runPill = (r: RoutineRow) => {
    const status = String(r.last_run?.status || "never run");
    const cls = !r.last_run
      ? "border-subtle text-ink-dim"
      : /fail|error|timeout|undelivered/i.test(status)
        ? "border-red-500/50 text-red-400"
        : /run|claim/i.test(status)
          ? "border-amber-500/50 text-amber-500"
          : "border-emerald-500/40 text-emerald-400";
    return <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${cls}`} data-testid="routine-last-run-status">{status}</span>;
  };
  const renderRoutine = (r: RoutineRow) => (
    <li key={`${r.scope || "workspace"}:${r.workspace}:${r.name}`} className="border border-subtle rounded-md px-2.5 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ink-primary truncate">
          {r.name}
          {r.paused ? " (paused)" : ""}
        </span>
        <span className="shrink-0 flex items-center gap-1">
          {runPill(r)}
          <button onClick={() => void routineAct(r, r.paused ? "resume" : "pause")} className={btnClass} aria-label={r.paused ? "resume" : "pause"}>
            {r.paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
          </button>
          <button onClick={() => void routineAct(r, "run")} className={btnClass}>run</button>
          <button onClick={() => void routineAct(r, "remove")} className={btnClass} aria-label="remove">
            <Trash2 className="w-3 h-3" />
          </button>
        </span>
      </div>
      <div className="text-ink-muted truncate mt-0.5">
        {r.watch ? `watches ${r.watch} · ` : ""}
        {r.at ? `at ${r.at}` : `cron ${r.cron || "?"}`}
        {showAllWs && r.workspace ? ` · ${r.workspace}` : ""}
        {r.last_run?.fired_at ? ` · ${fmtRunTime(r.last_run.fired_at)}` : " · never run"}
        {r.last_run?.fired_by ? ` · ${r.last_run.fired_by}` : ""}
      </div>
      <div className="text-ink-dim truncate">{r.prompt}</div>
      {!!r.recent_runs?.length && (
        <details className="mt-1" data-testid="routine-run-history">
          <summary className="cursor-pointer select-none text-[10px] text-ink-dim hover:text-ink-secondary">recent runs</summary>
          <ul className="mt-1 space-y-1 border-l border-subtle pl-2">
            {r.recent_runs.map((run, idx) => (
              <li key={`${run.entity || run.minute || idx}`} className="text-[10px] text-ink-muted">
                <span className="text-ink-secondary">{run.status || "unknown"}</span>
                {run.fired_at ? ` · ${fmtRunTime(run.fired_at)}` : ""}
                {run.fired_by ? ` · ${run.fired_by}` : ""}
                {run.reply_summary ? <div className="text-ink-dim whitespace-pre-wrap break-words">{run.reply_summary}</div> : null}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );

  return (
    <div className="flex flex-col gap-3">
      <WsManageNotes error={errorNote || skillsSwr.error || routinesSwr.error} status={statusNote} />

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">skills</span>
          <button
            type="button"
            onClick={() => void load()}
            title="Refresh skills and routines"
            aria-label="Refresh skills and routines"
            className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-subtle text-ink-dim hover:border-strong hover:text-ink-primary"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
        <ul className="space-y-1.5">
          {skills.length === 0 && <li className="text-ink-dim">no skills in this workspace</li>}
          {skills.map((s) => (
            <li key={s.name} className="flex items-center justify-between gap-2 border border-subtle rounded-md px-2.5 py-1.5">
              <span className="text-ink-primary truncate">{s.name}</span>
              <span className="shrink-0 flex items-center gap-2 text-ink-muted">
                {s.files}f · {(s.bytes / 1024).toFixed(1)}k
                <button onClick={() => void delSkill(s.name)} className={btnClass} aria-label={`delete ${s.name}`}>
                  <Trash2 className="w-3 h-3" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-col gap-1 border-t border-subtle pt-3">
        <div className="flex items-center justify-between">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">routines</span>
          <label className="flex items-center gap-1.5 text-[10px] text-ink-muted">
            <Switch checked={showAllWs} onCheckedChange={setShowAllWs} ariaLabel="show all workspaces" />
            Show all workspaces
          </label>
        </div>
        <ul className="space-y-1.5">
          {shownRoutines.length === 0 && (
            <li className="text-ink-dim">
              {routines.length === 0 ? "no routines" : "no routines in this workspace — toggle 'Show all workspaces' to see others"}
            </li>
          )}
          {personalRoutines.length > 0 && (
            <li aria-label="Personal routines">
              <div className="px-1 pb-1 text-[9px] uppercase tracking-wider text-ink-dim">personal</div>
              <ul className="space-y-1.5">{personalRoutines.map(renderRoutine)}</ul>
            </li>
          )}
          {workspaceRoutines.length > 0 && (
            <li aria-label="Workspace routines">
              <div className="px-1 pb-1 text-[9px] uppercase tracking-wider text-ink-dim">workspace</div>
              <ul className="space-y-1.5">{workspaceRoutines.map(renderRoutine)}</ul>
            </li>
          )}
        </ul>
        <form onSubmit={addRoutine} className="space-y-2 border-t border-subtle pt-3">
          <input className={inputClass} placeholder="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input className={inputClass} placeholder="prompt" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} required />
          <div className="flex gap-2">
            <input className={inputClass} placeholder="at (ISO or +10m)" value={form.at} onChange={(e) => setForm({ ...form, at: e.target.value })} />
            <input className={inputClass} placeholder="or cron" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
          </div>
          <label className="flex items-center gap-2 text-[10px] text-ink-muted">
            <span className="uppercase tracking-wider">scope</span>
            <select
              className={inputClass}
              value={form.scope}
              onChange={(e) => setForm({ ...form, scope: e.target.value === "user" ? "user" : "workspace" })}
              aria-label="routine scope"
            >
              <option value="workspace">workspace</option>
              <option value="user">personal</option>
            </select>
          </label>
          <button type="submit" className={`${btnClass} w-full justify-center`}>
            <Plus className="w-3 h-3" /> add routine
          </button>
        </form>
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
    try {
      const content = await api.readMemory(instance, workspace, path);
      setMemOpen({ path, content });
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
    <div className="flex flex-col gap-2">
      {(note || memSwr.error) && <div className="text-[11px] text-red-400 break-words">{note || memSwr.error}</div>}
      {!memOpen ? (
        <>
          <input className={inputClass} placeholder="filter…" value={memQuery} onChange={(e) => setMemQuery(e.target.value)} />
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
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-primary truncate">{memOpen.path}</span>
            <button onClick={() => setMemOpen(null)} className={btnClass}>
              back
            </button>
          </div>
          <pre className="whitespace-pre-wrap break-words text-ink-secondary border border-subtle rounded-md p-2.5 max-h-80 overflow-y-auto">
            {memOpen.content}
          </pre>
        </>
      )}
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
      </div>
    </div>
  );
};
