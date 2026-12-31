import { useEffect, useRef, useState } from "react";
import { Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { t } from "../i18n";
import { EMPTY_WHEN, formatDate, readWhen, whenFields, whenText, type When } from "../lib/planned";
import { api } from "../services/api";
import { swrKey, useSWR } from "../services/swrCache";
import type { KlankerInstance, PlannedRow } from "../types/klanker";
import { inputClass } from "./ui/inputClass";
import { Select } from "./ui/Select";

const iconBtn =
  "inline-flex h-11 w-11 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-40 md:h-8 md:w-8";
const textBtn =
  "inline-flex min-h-11 items-center justify-center gap-1 rounded-md border border-subtle px-3 text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-40 md:min-h-8";

type Kind = "remind" | "do" | "watch";
const KIND_OF: Record<PlannedRow["type"], Kind> = { reminder: "remind", routine: "do", watch: "watch" };

interface Draft {
  kind: Kind;
  text: string;
  watch: string;
  when: When;
}

function WhenFields({ when, onChange }: { when: When; onChange: (when: When) => void }) {
  const set = (part: Partial<When>) => onChange({ ...when, ...part });
  const weekday = (day: number) => formatDate(new Date(2024, 0, 7 + day), { weekday: "long" });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        ariaLabel={t("How often")}
        className="w-40"
        value={when.repeat}
        onChange={(repeat) => set({ repeat: repeat as When["repeat"] })}
        options={[
          { value: "once", label: t("Once") },
          { value: "daily", label: t("Every day") },
          { value: "workdays", label: t("Monday to Friday") },
          { value: "weekly", label: t("Every week") },
          { value: "monthly", label: t("Every month") },
          ...(when.repeat === "other" ? [{ value: "other", label: t("Own rule") }] : []),
        ]}
      />
      {when.repeat === "weekly" ? (
        <Select
          ariaLabel={t("Weekday")}
          className="w-32"
          value={String(when.weekday)}
          onChange={(day) => set({ weekday: Number(day) })}
          options={[1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: weekday(day) }))}
        />
      ) : null}
      {when.repeat === "monthly" ? (
        <Select
          ariaLabel={t("Day of the month")}
          className="w-20"
          value={String(when.day)}
          onChange={(day) => set({ day: Number(day) })}
          options={Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: `${i + 1}.` }))}
        />
      ) : null}
      {when.repeat === "once" ? (
        <input type="date" required aria-label={t("Date")} className={`${inputClass} !w-36`} value={when.date} onChange={(e) => set({ date: e.target.value })} />
      ) : null}
      {when.repeat === "other" ? (
        <input required aria-label={t("Own rule")} className={`${inputClass} !w-36`} value={when.cron} onChange={(e) => set({ cron: e.target.value })} />
      ) : (
        <input type="time" required aria-label={t("Time")} className={`${inputClass} !w-28`} value={when.time} onChange={(e) => set({ time: e.target.value })} />
      )}
    </div>
  );
}

function EntryForm({ start, isNew, busy, onSave, onCancel, onRun }: {
  start: Draft;
  isNew: boolean;
  busy: boolean;
  onSave: (draft: Draft) => void;
  onCancel: () => void;
  onRun?: () => void;
}) {
  const [draft, setDraft] = useState(start);
  const formRef = useRef<HTMLFormElement>(null);
  const set = (part: Partial<Draft>) => setDraft({ ...draft, ...part });

  const scrollFocused = () => {
    const form = formRef.current;
    if (!form) return;
    const el = document.activeElement;
    if (!el || !form.contains(el)) return;
    (el as HTMLElement).scrollIntoView?.({ block: "center", behavior: "nearest" as ScrollBehavior });
  };

  useEffect(() => {
    const vv = window.visualViewport;
    const onVvResize = () => {
      const form = formRef.current;
      const el = document.activeElement;
      if (!form || !el || !form.contains(el)) return;
      requestAnimationFrame(scrollFocused);
    };
    vv?.addEventListener("resize", onVvResize);
    vv?.addEventListener("scroll", onVvResize);
    return () => {
      vv?.removeEventListener("resize", onVvResize);
      vv?.removeEventListener("scroll", onVvResize);
    };
  }, []);
  const placeholder = {
    remind: t("What should I remind you of?"),
    do: t("What should Klanker do?"),
    watch: t("What matters about a change?"),
  }[draft.kind];
  return (
    <form
      ref={formRef}
      data-testid="planned-form"
      className="flex flex-col gap-2 border-b border-subtle px-3 py-3"
      onFocusCapture={() => { requestAnimationFrame(scrollFocused); setTimeout(scrollFocused, 180); }}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(draft);
      }}
    >
      {isNew ? (
        <Select
          ariaLabel={t("Kind")}
          value={draft.kind}
          onChange={(kind) => set({ kind: kind as Kind })}
          options={[
            { value: "remind", label: t("Remind me") },
            { value: "do", label: t("Do something") },
            { value: "watch", label: t("Watch a page or file") },
          ]}
        />
      ) : null}
      {draft.kind === "watch" ? (
        <input required aria-label={t("Address or file")} placeholder={t("Address or file")} className={inputClass} value={draft.watch} onChange={(e) => set({ watch: e.target.value })} />
      ) : null}
      <textarea
        required={draft.kind !== "watch"}
        rows={draft.text.length > 160 ? 8 : 3}
        aria-label={placeholder}
        placeholder={placeholder}
        className={`${inputClass} resize-y scroll-mb-24`}
        value={draft.text}
        onChange={(e) => set({ text: e.target.value })}
      />
      {draft.kind === "watch" ? null : <WhenFields when={draft.when} onChange={(when) => set({ when })} />}
      <div className="flex justify-end gap-2 scroll-mb-24">
        {onRun ? <button type="button" disabled={busy} className={`${textBtn} mr-auto`} onClick={onRun}>{busy ? t("Running…") : t("Run now")}</button> : null}
        <button type="button" className={textBtn} onClick={onCancel}>{t("Cancel")}</button>
        <button type="submit" disabled={busy} className={`${textBtn} border-strong text-ink-primary`}>{t("Save")}</button>
      </div>
    </form>
  );
}

/** Everything that runs by itself, from every computer. With `workspace` only
 *  the entries of that one. */
export function PlannedList({ instance, workspace = "", fullHeight = false }: { instance: KlankerInstance; workspace?: string; fullHeight?: boolean }) {
  const swr = useSWR(swrKey(instance.id, "_root", "planned"), () => api.listPlanned(instance), { ttlMs: 10_000 });
  const [editing, setEditing] = useState("");
  // Asked in the row: a dialog would close the popover this list lives in.
  const [removing, setRemoving] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rows = (swr.data ?? []).filter((row) => !workspace || row.workspace === workspace);
  const idOf = (row: PlannedRow) => `${row.scope}:${row.workspace}:${row.name}`;

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await work();
      setEditing("");
      await swr.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const create = (draft: Draft) => act(() => api.addPlanned(instance, {
    type: draft.kind, text: draft.text, workspace,
    ...(draft.kind === "watch" ? { watch: draft.watch } : { ...whenFields(draft.when), timezone: localZone() }),
  }));

  const save = (row: PlannedRow, draft: Draft) => act(() => {
    const before = readWhen(row);
    const moved = JSON.stringify(before) !== JSON.stringify(draft.when);
    return api.changePlanned(instance, row, {
      ...(draft.text !== row.text ? { text: draft.text } : {}),
      ...(row.type === "watch" ? (draft.watch !== row.watch ? { watch: draft.watch } : {}) : moved ? whenFields(draft.when) : {}),
    });
  });

  return (
    <div className={`flex min-h-0 flex-col font-mono text-[11px]${fullHeight ? " flex-1" : ""}`} data-testid="planned-list">
      {error || swr.error ? <div role="alert" className="border-b border-subtle px-3 py-2 text-danger">{error || String(swr.error)}</div> : null}
      <div className={`${fullHeight ? "min-h-0 flex-1 pb-24 scroll-pb-24" : "max-h-[60vh]"} overflow-y-auto overscroll-y-contain`}>
        {editing === "new" ? (
          <EntryForm isNew busy={busy} start={{ kind: "remind", text: "", watch: "", when: EMPTY_WHEN() }} onSave={(d) => void create(d)} onCancel={() => setEditing("")} />
        ) : (
          <button type="button" data-testid="planned-new" className="flex min-h-11 w-full items-center gap-2 border-b border-subtle px-3 text-ink-secondary hover:bg-hover hover:text-ink-primary md:min-h-9" onClick={() => setEditing("new")}>
            <Plus className="h-3.5 w-3.5" /> {t("New entry")}
          </button>
        )}
        {rows.length === 0 && !swr.isLoading ? <div className="px-4 py-8 text-center text-ink-dim">{t("Nothing is planned")}</div> : null}
        {rows.map((row) => editing === idOf(row) ? (
          <EntryForm
            key={idOf(row)}
            isNew={false}
            busy={busy}
            start={{ kind: KIND_OF[row.type], text: row.text, watch: row.watch, when: readWhen(row) }}
            onSave={(d) => void save(row, d)}
            onCancel={() => setEditing("")}
            onRun={row.type === "routine" ? () => void act(() => api.runPlanned(instance, row)) : undefined}
          />
        ) : (
          <div key={idOf(row)} data-testid="planned-row" className={`flex items-start gap-2 border-b border-subtle px-3 py-2 ${row.paused ? "opacity-60" : ""}`}>
            <div className="min-w-0 flex-1">
              <div className="line-clamp-2 break-words text-ink-primary">{row.text || row.watch || row.name}</div>
              <div className="mt-0.5 break-words text-[10px] leading-4 text-ink-muted">
                {[
                  row.paused ? t("Paused") : "",
                  row.type === "watch" ? t("Watches {what}", { what: row.watch }) : whenText(row),
                  workspace ? "" : row.workspace_label,
                  row.runs_on ? t("runs on {device}", { device: row.runs_on }) : "",
                ].filter(Boolean).join(" · ")}
              </div>
              {FAILED.test(row.last_run?.status || "") ? (
                <div className="mt-0.5 line-clamp-2 break-words text-[10px] leading-4 text-danger">
                  {t("Last run failed")}{row.last_run?.reply_summary ? `: ${row.last_run.reply_summary}` : ""}
                </div>
              ) : null}
            </div>
            {removing === idOf(row) ? (
              <div className="flex shrink-0 items-center gap-1" role="group" aria-label={t("Delete on all computers?")}>
                <button type="button" className={textBtn} onClick={() => setRemoving("")}>{t("Cancel")}</button>
                <button type="button" autoFocus disabled={busy} className={`${textBtn} !border-danger !text-danger`} onClick={() => void act(() => api.removePlanned(instance, row)).then(() => setRemoving(""))}>{t("Delete")}</button>
              </div>
            ) : (
            <div className="flex shrink-0 items-center">
              <button type="button" disabled={busy} className={iconBtn} aria-label={row.paused ? t("Resume") : t("Pause")} title={row.paused ? t("Resume") : t("Pause")} onClick={() => void act(() => api.changePlanned(instance, row, { paused: !row.paused }))}>
                {row.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              </button>
              <button type="button" disabled={busy} className={iconBtn} aria-label={t("Edit")} title={t("Edit")} onClick={() => setEditing(idOf(row))}>
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button type="button" disabled={busy} className={iconBtn} aria-label={t("Delete")} title={t("Delete")} onClick={() => setRemoving(idOf(row))}>
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const FAILED = /fail|error|timeout|undelivered/i;

function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
}

export default PlannedList;
