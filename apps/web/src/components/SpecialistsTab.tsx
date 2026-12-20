import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw, Users } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { personaVisibleLabel } from "../firstPersona";
import type { MainClientProfile } from "../mainClient";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { SurfaceShell, SurfaceEmpty, surfaceBtnClass, surfaceBtnPrimaryClass } from "./SurfaceShell";

export interface SpecialistRow {
  id: string;
  name?: string;
  role?: string;
  accepts_messages?: boolean;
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
  mainClient,
  onToggleSpecialist,
  embedded = false,
}: {
  instance?: KlankerInstance;
  workspace: string;
  onEditSpecialist?: (id: string) => void;
  onNewSpecialist?: () => void;
  /** Pre-loaded rows. When absent and `instance` is set, the tab fetches
   *  the specialist roster itself; tests pass rows directly. */
  specialists?: SpecialistRow[];
  /** Singular user-plane Klanker used to filter accidental roster duplicates. */
  mainClient?: MainClientProfile;
  onToggleSpecialist?: (id: string, active: boolean) => void | Promise<void>;
  /** Embedded inside Mission Control — skips the standalone SurfaceShell
   *  frame (the parent shell already provides header + rhythm). */
  embedded?: boolean;
}) {
  const [rows, setRows] = useState<SpecialistRow[]>(specialists || []);
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState("");
  const { openMenu } = useContextMenu();

  const refresh = useCallback(async () => {
    if (!instance || specialists) return;
    setLoading(true);
    setNote("");
    try {
      const fetched = await api.listSpecialists(instance, workspace);
      setRows(fetched.map((r) => ({ id: r.id, name: r.name, role: r.role, accepts_messages: r.accepts_messages })).filter((row) => !isMainKlankerRow(row, mainClient)));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [instance, workspace, specialists, mainClient]);

  useEffect(() => {
    if (specialists) setRows(specialists.filter((row) => !isMainKlankerRow(row, mainClient)));
  }, [specialists, mainClient]);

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

  const visibleRows = rows.filter((row) => !isMainKlankerRow(row, mainClient));

  const specialistMenuItems = (row: SpecialistRow): ContextMenuItem[] => {
    const active = row.accepts_messages !== false;
    return [
      {
        id: "edit-specialist",
        label: "Edit specialist",
        icon: <Pencil className="h-3 w-3" />,
        disabled: !onEditSpecialist,
        onSelect: () => onEditSpecialist?.(row.id),
      },
      { id: "specialist-state-separator", separator: true },
      {
        id: "toggle-specialist",
        label: active ? "Disable specialist" : "Enable specialist",
        onSelect: () => void toggle(row),
      },
    ];
  };
  const openSpecialistMenuAt = (row: SpecialistRow, x: number, y: number) => {
    openMenu({ clientX: x, clientY: y, pointerType: "touch", preventDefault: () => {}, stopPropagation: () => {} }, specialistMenuItems(row));
  };
  const bindSpecialistLongPress = useLongPress<SpecialistRow>((row, point) => {
    openSpecialistMenuAt(row, point.x, point.y);
  }, { ms: 450 });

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
        onClick={onNewSpecialist}
        data-testid="new-specialist-btn"
        className={embedded ? "inline-flex h-7 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary" : surfaceBtnPrimaryClass}
      >
        <Plus className="h-3 w-3" /> New Specialist
      </button>
    </>
  );

  const listContent = (
    <>
      {note && <div className="rounded-lg border border-red-500 bg-surface/60 px-2.5 py-1.5 text-[11px] text-red-500">{note}</div>}
      {loading && <div className="text-[11px] text-ink-dim">loading specialists…</div>}

      {!loading && visibleRows.length === 0 ? (
        <SurfaceEmpty
          icon={<Users className="h-5 w-5" />}
          title="No specialists yet"
          description="The Herder runs solo until you create one."
        />
      ) : (
        <div className="flex flex-col gap-1.5">
          {visibleRows.map((row) => {
            const active = row.accepts_messages !== false;
            return (
              <article
                key={row.id}
                className="flex min-w-0 items-center gap-2 rounded-lg border border-subtle bg-surface/60 px-3 py-2 transition-colors hover:bg-hover/60"
                data-specialist-row={row.id}
                data-specialist-active={active ? "true" : "false"}
                onContextMenu={(e) => openMenu(e, specialistMenuItems(row))}
                {...bindSpecialistLongPress(row)}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? "bg-accent" : "bg-ink-dim"}`} title={active ? "A2A reachable" : "disabled"} />
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">@{personaVisibleLabel(row)}</span>
                {row.role && <span className="shrink-0 rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-dim">{row.role}</span>}
                <span className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${active ? "border-accent text-accent" : "border-strong text-ink-dim"}`} data-specialist-status={row.id}>
                  {active ? "a2a live" : "disabled"}
                </span>
                <button
                  type="button"
                  onClick={() => void toggle(row)}
                  disabled={busyId === row.id}
                  aria-label={`${active ? "Disable" : "Enable"} specialist ${personaVisibleLabel(row)}`}
                  aria-pressed={active}
                  data-specialist-toggle={row.id}
                  className={`inline-flex h-6 items-center rounded-md border px-1.5 font-mono text-[10px] disabled:opacity-50 ${active ? "border-accent text-accent" : "border-strong text-ink-dim hover:text-ink-primary"}`}
                >
                  {active ? "active" : "off"}
                </button>
                {onEditSpecialist && (
                  <button
                    type="button"
                    onClick={() => onEditSpecialist(row.id)}
                    aria-label={`Edit specialist ${personaVisibleLabel(row)}`}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </article>
            );
          })}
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
        subtitle="background swarm roles for this workspace"
        ariaLabel="Specialists"
        actions={actionButtons}
      >
        {listContent}
      </SurfaceShell>
    </div>
  );
}

export default SpecialistsTab;
