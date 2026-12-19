import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { personaVisibleLabel } from "../firstPersona";

export interface SpecialistRow {
  id: string;
  name?: string;
  role?: string;
  accepts_messages?: boolean;
}

/** Specialists tab inside Mission Control: the workspace/swarm persona
 *  roster (Buchhaltung, QA, Coder, …) with role, A2A reachability status,
 *  active toggle, edit and creation. Lazy-loaded — the base chat bundle
 *  never pays for it. */
export function SpecialistsTab({
  instance,
  workspace,
  onEditSpecialist,
  onNewSpecialist,
  specialists,
  onToggleSpecialist,
}: {
  instance?: KlankerInstance;
  workspace: string;
  onEditSpecialist?: (id: string) => void;
  onNewSpecialist?: () => void;
  /** Pre-loaded rows. When absent and `instance` is set, the tab fetches
   *  the persona roster itself; tests pass rows directly. */
  specialists?: SpecialistRow[];
  onToggleSpecialist?: (id: string, active: boolean) => void | Promise<void>;
}) {
  const [rows, setRows] = useState<SpecialistRow[]>(specialists || []);
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState("");

  const refresh = useCallback(async () => {
    if (!instance || specialists) return;
    setLoading(true);
    setNote("");
    try {
      const fetched = await api.listPersonas(instance, workspace);
      setRows(fetched.map((r) => ({ id: r.id, name: r.name, role: r.role, accepts_messages: r.accepts_messages })));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [instance, workspace, specialists]);

  useEffect(() => {
    if (specialists) setRows(specialists);
  }, [specialists]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggle = useCallback(async (row: SpecialistRow) => {
    if (busyId) return;
    const next = row.accepts_messages === false;
    if (onToggleSpecialist) {
      setBusyId(row.id);
      try {
        await onToggleSpecialist(row.id, next);
      } finally {
        setBusyId("");
      }
      return;
    }
    if (!instance) return;
    setBusyId(row.id);
    setNote("");
    try {
      await api.savePersona(instance, workspace, row.id, {
        role: row.role || "",
        accepts_messages: next,
      });
      setRows((cur) => cur.map((r) => (r.id === row.id ? { ...r, accepts_messages: next } : r)));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId("");
    }
  }, [busyId, instance, workspace, onToggleSpecialist]);

  return (
    <section className="flex flex-col gap-2" aria-label="Specialists" data-testid="specialists-tab">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] uppercase tracking-wider text-ink-dim">specialists</div>
        <div className="flex items-center gap-1.5">
          {!specialists && instance && (
            <button
              type="button"
              onClick={() => void refresh()}
              aria-label="Refresh specialists"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-strong text-ink-muted hover:text-ink-primary"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={onNewSpecialist}
            data-testid="new-specialist-btn"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:bg-elevated hover:text-ink-primary"
          >
            <Plus className="h-3 w-3" /> New Specialist
          </button>
        </div>
      </div>

      {note && <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500">{note}</div>}
      {loading && <div className="text-[11px] text-ink-dim">loading specialists…</div>}

      {!loading && rows.length === 0 ? (
        <div className="rounded-md border border-subtle bg-surface-raised px-3 py-4 text-center text-[11px] text-ink-dim">
          no specialists yet — the Herder runs solo until you create one.
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rows.map((row) => {
            const active = row.accepts_messages !== false;
            return (
              <article key={row.id} className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface-raised px-2 py-1.5" data-specialist-row={row.id} data-specialist-active={active ? "true" : "false"}>
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? "bg-accent" : "bg-ink-dim"}`} title={active ? "A2A reachable" : "disabled"} />
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">@{personaVisibleLabel(row)}</span>
                {row.role && <span className="shrink-0 rounded-full border border-subtle px-1.5 text-[9px] text-ink-dim">{row.role}</span>}
                <span className={`shrink-0 rounded-full border px-1.5 text-[8px] uppercase leading-3 ${active ? "border-accent text-accent" : "border-strong text-ink-dim"}`} data-specialist-status={row.id}>
                  {active ? "a2a live" : "disabled"}
                </span>
                <button
                  type="button"
                  onClick={() => void toggle(row)}
                  disabled={busyId === row.id}
                  aria-label={`${active ? "Disable" : "Enable"} specialist ${personaVisibleLabel(row)}`}
                  aria-pressed={active}
                  data-specialist-toggle={row.id}
                  className={`inline-flex h-6 items-center rounded-md border px-1.5 text-[10px] disabled:opacity-50 ${active ? "border-accent text-accent" : "border-strong text-ink-dim hover:text-ink-primary"}`}
                >
                  {active ? "active" : "off"}
                </button>
                {onEditSpecialist && (
                  <button
                    type="button"
                    onClick={() => onEditSpecialist(row.id)}
                    aria-label={`Edit specialist ${personaVisibleLabel(row)}`}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-dim hover:bg-elevated hover:text-ink-primary"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export default SpecialistsTab;
