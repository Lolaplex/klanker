import type { SyncedEntry } from "./syncedRows";

const KEY_PREFIX = "note:";
const noteKey = (id: string) => `${KEY_PREFIX}${id}`;

export interface NoteRecord {
  id: string;
  title: string | null;
  text: string;
  updated_at: string;
  deleted?: boolean;
}

export interface NotesIo {
  load(key: string): Promise<{ value: unknown; rev: number }>;
  save(key: string, value: unknown, expectedRev: number): Promise<{ rev: number }>;
}

export type NotesNotice = "" | "merged" | "deleteCanceled" | "saveFailed" | "createFailed" | "deleteFailed";
export type NotesStatus = "idle" | "saved" | "unsaved" | "saving";

// ------------------------------------------------------------------
// lossless 3-way text merge
export function mergeTexts(base: string, local: string, remote: string): string {
  if (local === remote) return remote;
  if (local === base) return remote;
  if (remote === base) return local;
  if (base.length > 0 && local.startsWith(base) && remote.startsWith(base)) {
    // both sides appended to a common prefix — keep both tails
    const localTail = local.slice(base.length);
    const remoteTail = remote.slice(base.length);
    return base + remoteTail + localTail;
  }
  // divergent edits: preserve BOTH verbatim, nothing dropped
  return `${remote}\n\n--- local edit ---\n${local}`;
}

function newId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const now = () => new Date().toISOString();

const isTombstone = (value: unknown): boolean =>
  value === null || (typeof value === "object" && value !== null && (value as { deleted?: unknown }).deleted === true);

function recordOf(id: string, value: unknown): NoteRecord | null {
  if (!value || typeof value !== "object" || isTombstone(value)) return null;
  const raw = value as Partial<NoteRecord>;
  return {
    id,
    title: typeof raw.title === "string" ? raw.title : null,
    text: typeof raw.text === "string" ? raw.text : "",
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isConflict(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "conflict";
}

interface NoteRow {
  rev: number;
  value: unknown;
}

/** Notes sync state without a UI. The editor text is the local truth while it
 *  is dirty; rows are the synced truth and only merge through expected_rev. */
export class NotesStore {
  private notes = new Map<string, NoteRow>();
  private currentId: string | null = null;
  private currentRev = 0;
  private baseText = "";
  private editorText = "";
  private dirtySince: number | null = null;
  private writing = false;
  private inFlightSave: Promise<boolean> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeKey: NotesNotice = "";
  private noticeText = "";
  private disposed = false;
  private holders = 0;
  private readonly io: NotesIo;
  private readonly emit: () => void;

  constructor(io: NotesIo, onChange: () => void) {
    this.io = io;
    this.emit = onChange;
  }

  get list(): NoteRecord[] {
    const out: NoteRecord[] = [];
    for (const [id, entry] of this.notes) {
      const record = recordOf(id, entry.value);
      if (record) out.push(record);
    }
    out.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return out;
  }

  get current(): NoteRecord | null {
    if (!this.currentId) return null;
    const entry = this.notes.get(this.currentId);
    const record = entry ? recordOf(this.currentId, entry.value) : null;
    if (record) return { ...record, text: this.editorText };
    if (this.dirtySince === null) return null;
    const raw = entry && entry.value && typeof entry.value === "object" ? entry.value as Partial<NoteRecord> : null;
    return {
      id: this.currentId,
      title: null,
      text: this.editorText,
      updated_at: raw && typeof raw.updated_at === "string" ? raw.updated_at : "",
    };
  }

  get text(): string {
    return this.editorText;
  }

  get status(): NotesStatus {
    if (!this.currentId) return "idle";
    if (this.dirtySince !== null) return this.writing ? "saving" : "unsaved";
    return "saved";
  }

  get notice(): NotesNotice {
    return this.noticeKey;
  }

  get noticeDetail(): string {
    return this.noticeText;
  }

  /** A full synced picture: keys absent here are gone. The dirty open note is
   *  the one exception — its unsaved text must survive every sync pass. */
  baseline(rows: Record<string, { rev: number; value: unknown }>): void {
    if (this.disposed) return;
    const next = new Map<string, NoteRow>();
    for (const [key, row] of Object.entries(rows || {})) {
      if (!key.startsWith(KEY_PREFIX)) continue;
      next.set(key.slice(KEY_PREFIX.length), { rev: Number(row?.rev ?? 0), value: row?.value ?? null });
    }
    if (this.currentId && this.dirtySince !== null && !next.has(this.currentId)) {
      const open = this.notes.get(this.currentId);
      if (open) next.set(this.currentId, open);
    }
    this.notes = next;
    this.reconcileOpen(true);
    this.emitChange();
  }

  /** One live write batch. A deleted row is gone; a tombstone value is a row
   *  whose content marks the note as deleted. */
  delta(entries: SyncedEntry[]): void {
    if (this.disposed) return;
    let openTouched = false;
    let changed = false;
    for (const entry of entries || []) {
      if (!entry || typeof entry.key !== "string" || !entry.key.startsWith(KEY_PREFIX)) continue;
      const id = entry.key.slice(KEY_PREFIX.length);
      if (entry.deleted === true) this.notes.delete(id);
      else this.notes.set(id, { rev: Number(entry.rev || 0), value: entry.value ?? null });
      if (id === this.currentId) openTouched = true;
      changed = true;
    }
    if (!changed) return;
    this.reconcileOpen(openTouched);
    this.emitChange();
  }

  type(text: string): void {
    if (this.disposed || !this.currentId) return;
    this.editorText = text;
    if (this.dirtySince === null) this.dirtySince = Date.now();
    this.scheduleSave();
    this.emitChange();
  }

  /** Open a note. If the note being left cannot be saved, the move is refused
   *  and its text stays exactly where it is. */
  async open(id: string): Promise<boolean> {
    if (this.disposed) return false;
    if (this.currentId === id) return true;
    if (this.currentId && (this.dirtySince !== null || this.inFlightSave || this.saveTimer)) {
      await this.flush();
      if (this.dirtySince !== null) return false;
    }
    const entry = this.notes.get(id);
    const record = entry ? recordOf(id, entry.value) : null;
    if (!entry || !record) return false;
    this.currentId = id;
    this.currentRev = entry.rev;
    this.baseText = record.text;
    this.editorText = record.text;
    this.dirtySince = null;
    this.emitChange();
    return true;
  }

  /** Close after flushing. A failed save keeps the note open. */
  async close(): Promise<boolean> {
    if (!this.currentId) return true;
    await this.flush();
    if (this.dirtySince !== null) return false;
    this.clearOpen();
    this.emitChange();
    return true;
  }

  /** Create an empty note at revision zero and open it. */
  async create(): Promise<string | null> {
    if (this.disposed) return null;
    await this.flush();
    if (this.dirtySince !== null) return null;
    const id = newId();
    const record: NoteRecord = { id, title: null, text: "", updated_at: now() };
    try {
      const res = await this.io.save(noteKey(id), record, 0);
      this.notes.set(id, { rev: res.rev, value: record });
      const opened = await this.open(id);
      if (!opened) this.emitChange();
      return opened ? id : null;
    } catch (err) {
      this.setNotice("createFailed", errorMessage(err));
      return null;
    }
  }

  /** Tombstone the open note. On a conflict the remote version is reloaded and
   *  the delete is canceled instead of dropping someone else's edit. */
  async remove(): Promise<boolean> {
    if (this.disposed || !this.currentId) return false;
    const id = this.currentId;
    const tombstone: NoteRecord = { id, title: null, text: "", deleted: true, updated_at: now() };
    try {
      const res = await this.io.save(noteKey(id), tombstone, this.currentRev);
      this.notes.set(id, { rev: res.rev, value: tombstone });
      this.clearOpen();
      this.emitChange();
      return true;
    } catch (err) {
      if (isConflict(err)) {
        try {
          const remote = await this.io.load(noteKey(id));
          if (!isTombstone(remote.value)) {
            this.notes.set(id, { rev: remote.rev, value: remote.value });
            if (this.currentId === id) {
              const record = recordOf(id, remote.value);
              this.currentRev = remote.rev;
              this.baseText = record?.text || "";
              this.editorText = this.baseText;
              this.dirtySince = null;
            }
          }
        } catch { /* the cancel notice below is the loud failure */ }
        this.setNotice("deleteCanceled");
      } else {
        this.setNotice("deleteFailed", errorMessage(err));
      }
      return false;
    }
  }

  /** Force the autosave lane to catch up. Retries inside a flush are bounded;
   *  ordinary edits keep their normal 800ms / 5000ms timer behavior. */
  async flush(): Promise<void> {
    this.clearSaveTimer();
    while (this.inFlightSave) {
      try { await this.inFlightSave; } catch { /* the save path already surfaced it */ }
    }
    let guard = 0;
    while (this.currentId && this.dirtySince !== null && guard < 10) {
      const beforeText = this.editorText;
      const ok = await this.saveCurrent();
      guard += 1;
      if (!ok) break;
      if (this.dirtySince !== null && this.editorText === beforeText && this.baseText === this.editorText) break;
      while (this.inFlightSave) {
        try { await this.inFlightSave; } catch { /* surfaced */ }
      }
    }
  }

  /** A window starts using the store. */
  attach(): void {
    this.holders += 1;
    this.disposed = false;
  }

  /** A window lets go. The store ends only after the last words are saved. */
  async detach(): Promise<void> {
    this.holders -= 1;
    await this.flush();
    if (this.holders === 0) this.dispose();
  }

  dispose(): void {
    this.disposed = true;
    this.clearSaveTimer();
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
  }

  private clearOpen(): void {
    this.currentId = null;
    this.currentRev = 0;
    this.baseText = "";
    this.editorText = "";
    this.dirtySince = null;
  }

  private reconcileOpen(openTouched: boolean): void {
    if (!openTouched || !this.currentId || this.writing) return;
    if (this.dirtySince !== null) {
      // Dirty text wins locally. currentRev deliberately stays old so the next
      // save hits expected_rev and the lossless merge path runs.
      return;
    }
    const entry = this.notes.get(this.currentId);
    const record = entry ? recordOf(this.currentId, entry.value) : null;
    if (!entry || !record) {
      this.clearOpen();
      return;
    }
    this.currentRev = entry.rev;
    this.baseText = record.text;
    this.editorText = record.text;
  }

  private scheduleSave(delay = 800): void {
    if (this.disposed) return;
    this.clearSaveTimer();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveCurrent();
    }, delay);
  }

  private clearSaveTimer(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  private async saveCurrent(): Promise<boolean> {
    const id = this.currentId;
    if (!id || this.dirtySince === null || this.writing || this.disposed) return false;
    this.writing = true;
    this.emitChange();
    const run = (async () => {
      const sentText = this.editorText;
      const base = this.baseText;
      let ok = false;
      try {
        let rev = this.currentRev;
        let text = sentText;
        let merged = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          const record: NoteRecord = { id, title: null, text, updated_at: now() };
          try {
            const res = await this.io.save(noteKey(id), record, rev);
            this.notes.set(id, { rev: res.rev, value: record });
            ok = true;
            if (id === this.currentId) {
              this.currentRev = res.rev;
              this.baseText = text;
              const typedWhileSaving = this.editorText !== sentText;
              if (!typedWhileSaving) {
                this.dirtySince = null;
                if (merged) {
                  this.editorText = text;
                  this.setNotice("merged");
                }
              } else {
                // The person kept typing during the save — never drop those
                // keystrokes and never clear the dirty flag.
                this.dirtySince = this.dirtySince || Date.now();
                if (merged) {
                  this.editorText = mergeTexts(sentText, this.editorText, text);
                  this.setNotice("merged");
                }
              }
            }
            this.emitChange();
            break;
          } catch (err) {
            if (isConflict(err) && attempt < 2) {
              const remote = await this.io.load(noteKey(id));
              const remoteValue = remote.value;
              const remoteText = remoteValue && typeof remoteValue === "object" && typeof (remoteValue as { text?: unknown }).text === "string"
                ? (remoteValue as { text: string }).text
                : "";
              text = mergeTexts(base, text, remoteText);
              rev = remote.rev;
              merged = true;
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        this.setNotice("saveFailed", errorMessage(err));
        this.scheduleSave(5000);
      } finally {
        this.writing = false;
        this.inFlightSave = null;
        this.emitChange();
      }
      if (ok && id === this.currentId && this.dirtySince !== null) {
        // The unsaved tail typed while the save ran is persisted now.
        this.scheduleSave();
      }
      return ok;
    })();
    this.inFlightSave = run;
    return await run;
  }

  private setNotice(key: Exclude<NotesNotice, "">, detail = ""): void {
    if (this.disposed) return;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeKey = key;
    this.noticeText = detail;
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.noticeKey = "";
      this.noticeText = "";
      this.emitChange();
    }, 3000);
    this.emitChange();
  }

  private emitChange(): void {
    if (!this.disposed) this.emit();
  }
}
