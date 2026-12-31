import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { activeLang, t as tr, useI18n } from "../../i18n";
import { SurfaceEmpty, surfaceBtnClass, surfaceIconBtnClass } from "../../components/SurfaceShell";
import { ConfirmButton, type NativePluginProps } from "./kit";
import { NotesStore, type NoteRecord, type NotesNotice } from "./notesStore";
import { watchSyncedRows } from "./syncedRows";

function noteTitle(record: NoteRecord): string {
  const first = (record.text || "").split("\n").find((line) => line.trim());
  return record.title || (first ? first.trim().slice(0, 60) : tr("Untitled"));
}

function formatWhen(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(activeLang() === "de" ? "de-DE" : "en-US", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(date);
}

function noticeLabel(notice: Exclude<NotesNotice, "">): string {
  if (notice === "merged") return tr("merged concurrent edit");
  if (notice === "deleteCanceled") return tr("updated remotely — delete canceled");
  if (notice === "saveFailed") return tr("save failed");
  if (notice === "createFailed") return tr("create failed");
  return tr("delete failed");
}

function stateLabel(store: NotesStore): string {
  if (store.notice) {
    const label = noticeLabel(store.notice);
    return store.noticeDetail ? `${label}: ${store.noticeDetail}` : label;
  }
  if (store.status === "idle") return "—";
  if (store.status === "saving") return tr("notes saving…", "saving…");
  if (store.status === "unsaved") return tr("unsaved changes");
  return tr("saved");
}

export default function NotesPanel({ bridge, workspaceId, pluginId }: NativePluginProps) {
  useI18n();
  const live = useRef(true);
  const [version, setVersion] = useState(0);
  const [ready, setReady] = useState(false);
  const [desktop, setDesktop] = useState(() => window.matchMedia("(min-width: 768px)").matches);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const focusNewNote = useRef(false);

  const store = useMemo(() => new NotesStore({
    load: (key) => bridge.synced.get(key),
    save: (key, value, expectedRev) => bridge.synced.set(key, value, expectedRev),
  }, () => {
    if (live.current) setVersion((n) => n + 1);
  }), [bridge, workspaceId, pluginId]);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const update = () => setDesktop(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    media.addListener(update);
    return () => media.removeListener(update);
  }, []);

  useEffect(() => {
    setReady(false);
    store.attach();
    const watch = watchSyncedRows({
      subscribe: (topics, onFrame) => bridge.stream.subscribe(topics, onFrame),
      workspaceId,
      pluginId,
      onBaseline: (rows) => {
        store.baseline(rows);
        if (live.current) setReady(true);
      },
      onDelta: (entries) => store.delta(entries),
    });
    const flush = () => { void store.flush(); };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      watch.stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
      void store.detach();
    };
  }, [bridge, workspaceId, pluginId, store]);

  useEffect(() => {
    if (!ready || !desktop || store.current || store.list.length === 0) return;
    void store.open(store.list[0].id);
  }, [ready, desktop, store, version]);

  useEffect(() => {
    if (!focusNewNote.current || !store.current) return;
    textareaRef.current?.focus();
    focusNewNote.current = false;
  }, [store, version]);

  const createNote = () => {
    focusNewNote.current = true;
    void store.create().then((id) => {
      if (!id) focusNewNote.current = false;
    });
  };

  if (!ready) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-main font-mono text-[12px] text-ink-dim" data-testid="notes-loading">
        {tr("Loading…")}
      </div>
    );
  }

  const current = store.current;
  const notes = store.list;
  const showList = desktop || !current;
  const showEditor = desktop || Boolean(current);

  return (
    <div className="flex min-h-0 flex-1 bg-main font-mono text-ink-primary" data-testid="notes-panel">
      {showList ? (
        <aside className="flex min-h-0 w-full shrink-0 flex-col md:w-64 md:border-r md:border-subtle" aria-label={tr("Notes")}>
          <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-subtle px-3 max-md:h-12">
            <div className="text-[11px] uppercase tracking-[0.12em] text-ink-secondary">{tr("Notes")}</div>
            <button
              type="button"
              data-testid="note-new"
              aria-label={tr("New note")}
              title={tr("New note")}
              onClick={createNote}
              className={surfaceIconBtnClass}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {notes.length === 0 ? (
              <div className="p-3">
                <SurfaceEmpty
                  title={tr("Select or create a note.")}
                  testId="notes-empty"
                  action={(
                    <button type="button" data-testid="note-new-empty" onClick={createNote} className={surfaceBtnClass}>
                      <Plus size={14} aria-hidden="true" />
                      {tr("New note")}
                    </button>
                  )}
                />
              </div>
            ) : (
              <ul>
                {notes.map((note) => {
                  const active = current?.id === note.id;
                  return (
                    <li key={note.id} className="border-t border-subtle first:border-t-0">
                      <button
                        type="button"
                        data-testid={`note-row-${note.id}`}
                        aria-current={active ? "true" : undefined}
                        onClick={() => { void store.open(note.id); }}
                        className={`flex w-full min-w-0 flex-col gap-0.5 px-3 py-2 text-left transition-colors hover:bg-hover max-md:min-h-10 ${active ? "bg-hover" : ""}`}
                      >
                        <span className="w-full truncate text-[12px] text-ink-primary">{noteTitle(note)}</span>
                        <span className="w-full truncate text-[10px] text-ink-dim">{formatWhen(note.updated_at)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>
      ) : null}

      {showEditor ? (
        <section className="flex min-w-0 flex-1 flex-col min-h-0" aria-label={current ? noteTitle(current) : tr("Notes")}>
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-subtle px-2 max-md:h-11">
            {!desktop ? (
              <button
                type="button"
                data-testid="note-back"
                aria-label={tr("All notes")}
                title={tr("All notes")}
                onClick={() => { void store.close(); }}
                className={surfaceIconBtnClass}
              >
                <ArrowLeft size={16} aria-hidden="true" />
              </button>
            ) : null}
            <div aria-live="polite" data-testid="note-state" className="min-w-0 flex-1 truncate text-[11px] text-ink-dim">
              {stateLabel(store)}
            </div>
            {current ? (
              <ConfirmButton
                testId="note-delete"
                label={<><Trash2 size={15} aria-hidden="true" /><span className="sr-only">{tr("Delete")}</span></>}
                question={tr("Delete")}
                onConfirm={() => { void store.remove(); }}
                className={surfaceIconBtnClass}
              />
            ) : null}
          </div>
          {current ? (
            <textarea
              ref={textareaRef}
              value={store.text}
              onChange={(event) => store.type(event.target.value)}
              placeholder={tr("Write here…")}
              aria-label={tr("Write here…")}
              className="min-h-0 w-full max-w-3xl flex-1 resize-none self-center whitespace-pre-wrap break-words border-0 bg-transparent px-4 py-3 text-[13px] leading-relaxed text-ink-primary placeholder:text-ink-dim focus:outline-none"
            />
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-[12px] text-ink-dim">
              {tr("Select or create a note.")}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
