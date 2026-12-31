import "../../testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { AbiStreamFrame } from "../../services/api.ts";
import type { PluginBridge } from "../bridge.ts";
import NotesPanel from "./NotesPanel.tsx";
import { mergeTexts, NotesStore, type NoteRecord, type NotesIo } from "./notesStore.ts";

function record(id: string, text: string, updatedAt = "2024-01-01T00:00:00.000Z"): NoteRecord {
  return { id, title: null, text, updated_at: updatedAt };
}

function conflictError(): Error {
  const err = new Error("rev mismatch") as Error & { code: string };
  err.code = "conflict";
  return err;
}

interface MemoryIO {
  io: NotesIo;
  rows: Map<string, { rev: number; value: unknown }>;
  saves: Array<{ key: string; value: unknown; expectedRev: number }>;
  failSaves: number;
}

function memoryIo(seed: Record<string, { rev: number; value: unknown }> = {}): MemoryIO {
  const rows = new Map(Object.entries(seed));
  const memory: MemoryIO = {
    rows,
    saves: [],
    failSaves: 0,
    io: {
      async load(key: string) {
        const row = rows.get(key);
        return { value: row?.value ?? null, rev: row?.rev ?? 0 };
      },
      async save(key: string, value: unknown, expectedRev: number) {
        memory.saves.push({ key, value, expectedRev });
        if (memory.failSaves > 0) {
          memory.failSaves -= 1;
          throw new Error("offline");
        }
        const cur = rows.get(key) ?? { rev: 0, value: null };
        if (expectedRev !== cur.rev) throw conflictError();
        const rev = cur.rev + 1;
        rows.set(key, { rev, value });
        return { rev };
      },
    },
  };
  return memory;
}

function storeWith(memory: MemoryIO, rows: Record<string, { rev: number; value: unknown }>, id = "a") {
  const store = new NotesStore(memory.io, () => {});
  store.baseline(rows);
  return { store, id };
}

async function microtasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

afterEach(() => {
  mock.timers.reset();
});

test("mergeTexts keeps one-sided edits, shared appends and divergent text losslessly", () => {
  assert.equal(mergeTexts("base", "same", "same"), "same");
  assert.equal(mergeTexts("base", "base", "remote"), "remote");
  assert.equal(mergeTexts("base", "local", "base"), "local");
  assert.equal(mergeTexts("base", "base local", "base remote"), "base remote local");
  assert.equal(mergeTexts("base", "local", "remote"), "remote\n\n--- local edit ---\nlocal");
});

test("create writes an empty note with expected revision zero", async () => {
  const memory = memoryIo();
  const store = new NotesStore(memory.io, () => {});
  const id = await store.create();
  assert.ok(id);
  assert.equal(memory.saves.length, 1);
  assert.equal(memory.saves[0].key, `note:${id}`);
  assert.equal(memory.saves[0].expectedRev, 0);
  assert.equal(store.current?.id, id);
  assert.equal(store.status, "saved");
  store.dispose();
});

test("a save conflict retries and merges local and remote text", async () => {
  const initial = { "note:a": { rev: 1, value: record("a", "base") } };
  const memory = memoryIo(initial);
  const { store } = storeWith(memory, initial);
  assert.equal(await store.open("a"), true);
  store.type("base local");
  const remote = record("a", "base remote");
  memory.rows.set("note:a", { rev: 2, value: remote });
  store.delta([{ key: "note:a", rev: 2, value: remote, deleted: false }]);
  assert.equal(store.text, "base local");
  await store.flush();
  assert.equal(memory.rows.get("note:a")?.rev, 3);
  assert.equal((memory.rows.get("note:a")?.value as NoteRecord).text, "base remote local");
  assert.deepEqual(memory.saves.map((save) => save.expectedRev), [1, 2]);
  assert.equal(store.notice, "merged");
  assert.equal(store.status, "saved");
  assert.equal(store.text, "base remote local");
  store.dispose();
});

test("text typed while a save is running is saved afterwards", async () => {
  const initial = { "note:a": { rev: 1, value: record("a", "base") } };
  const memory = memoryIo(initial);
  let releaseFirstSave: (() => void) | null = null;
  let saveCalls = 0;
  const io: NotesIo = {
    load: memory.io.load,
    async save(key, value, expectedRev) {
      saveCalls += 1;
      if (saveCalls === 1) {
        await new Promise<void>((resolve) => { releaseFirstSave = resolve; });
      }
      return memory.io.save(key, value, expectedRev);
    },
  };
  const store = new NotesStore(io, () => {});
  store.baseline(initial);
  assert.equal(await store.open("a"), true);
  store.type("first");
  const flushing = store.flush();
  await microtasks();
  assert.ok(releaseFirstSave);
  store.type("first tail");
  const release = releaseFirstSave as (() => void) | null;
  assert.ok(release);
  release();
  await flushing;
  assert.equal(store.text, "first tail");
  assert.equal((memory.rows.get("note:a")?.value as NoteRecord).text, "first tail");
  assert.equal(store.status, "saved");
  store.dispose();
});

test("a failed save keeps the text and the five-second retry saves it", async () => {
  const initial = { "note:a": { rev: 1, value: record("a", "base") } };
  const memory = memoryIo(initial);
  const { store } = storeWith(memory, initial);
  assert.equal(await store.open("a"), true);
  mock.timers.enable({ apis: ["setTimeout"] });
  memory.failSaves = 1;
  store.type("keep me");
  await store.flush();
  assert.equal(store.text, "keep me");
  assert.equal(store.status, "unsaved");
  assert.equal(store.notice, "saveFailed");
  assert.equal(store.noticeDetail, "offline");
  const callsBeforeRetry = memory.saves.length;
  mock.timers.tick(4999);
  await microtasks();
  assert.equal(memory.saves.length, callsBeforeRetry);
  mock.timers.tick(1);
  await microtasks();
  assert.equal(memory.saves.length, callsBeforeRetry + 1);
  assert.equal((memory.rows.get("note:a")?.value as NoteRecord).text, "keep me");
  assert.equal(store.status, "saved");
  store.dispose();
});

test("a delete conflict reloads the remote version and cancels the delete", async () => {
  const initial = { "note:a": { rev: 1, value: record("a", "base") } };
  const memory = memoryIo(initial);
  const { store } = storeWith(memory, initial);
  assert.equal(await store.open("a"), true);
  memory.rows.set("note:a", { rev: 2, value: record("a", "remote") });
  assert.equal(await store.remove(), false);
  assert.equal(store.notice, "deleteCanceled");
  assert.equal(store.current?.id, "a");
  assert.equal(store.text, "remote");
  assert.equal(store.status, "saved");
  assert.equal((memory.rows.get("note:a")?.value as NoteRecord).text, "remote");
  assert.equal(memory.saves.length, 1);
  store.dispose();
});

test("a baseline is a full picture: missing clean notes are gone, the dirty open one stays", async () => {
  const initial = {
    "note:a": { rev: 1, value: record("a", "a", "2024-01-02T00:00:00.000Z") },
    "note:b": { rev: 1, value: record("b", "b", "2024-01-01T00:00:00.000Z") },
  };
  const memory = memoryIo(initial);
  const { store } = storeWith(memory, initial);
  assert.equal(await store.open("a"), true);
  store.baseline({ "note:b": initial["note:b"] });
  assert.equal(store.current === null, true);
  assert.deepEqual(store.list.map((note) => note.id), ["b"]);
  assert.equal(await store.open("b"), true);
  store.type("dirty b");
  store.baseline({});
  assert.equal(store.current?.id, "b");
  assert.equal(store.text, "dirty b");
  assert.deepEqual(store.list.map((note) => note.id), ["b"]);
  store.dispose();
});

test("a delta from another device is adopted by a clean open note and updates its revision", async () => {
  const initial = { "note:a": { rev: 1, value: record("a", "base", "2024-01-01T00:00:00.000Z") } };
  const memory = memoryIo(initial);
  const { store } = storeWith(memory, initial);
  assert.equal(await store.open("a"), true);
  const remote = record("a", "remote", "2024-01-02T00:00:00.000Z");
  memory.rows.set("note:a", { rev: 2, value: remote });
  store.delta([{ key: "note:a", rev: 2, value: remote, deleted: false }]);
  assert.equal(store.text, "remote");
  store.type("remote local");
  await store.flush();
  assert.equal(memory.saves.at(-1)?.expectedRev, 2);
  assert.equal((memory.rows.get("note:a")?.value as NoteRecord).text, "remote local");
  store.delta([{ key: "note:b", rev: 1, value: record("b", "newer", "2999-01-03T00:00:00.000Z"), deleted: false }]);
  assert.equal(store.list[0]?.id, "b");
  store.delta([{ key: "note:b", rev: 2, value: null, deleted: true }]);
  assert.ok(!store.list.some((note) => note.id === "b"));
  store.dispose();
});

interface FakeBridge {
  bridge: PluginBridge;
  rows: Map<string, { rev: number; value: unknown }>;
  saves: Array<{ key: string; value: unknown; expectedRev: number | undefined }>;
  emit: (frame: AbiStreamFrame) => void;
}

function fakeBridge(): FakeBridge {
  const rows = new Map<string, { rev: number; value: unknown }>();
  const saves: FakeBridge["saves"] = [];
  let onFrame: ((frame: AbiStreamFrame) => void) | null = null;
  const bridge: PluginBridge = {
    state: {
      async get() { return { value: null, rev: 0 }; },
      async set() { return { rev: 0 }; },
    },
    synced: {
      async get(key: string) {
        const row = rows.get(key);
        return { value: row?.value ?? null, rev: row?.rev ?? 0 };
      },
      async set(key: string, value: unknown, expectedRev?: number) {
        saves.push({ key, value, expectedRev });
        const cur = rows.get(key) ?? { rev: 0, value: null };
        if ((expectedRev ?? 0) !== cur.rev) throw conflictError();
        const rev = cur.rev + 1;
        rows.set(key, { rev, value });
        return { rev };
      },
    },
    stream: {
      subscribe(_topics, frameFn) {
        onFrame = frameFn;
        return () => { onFrame = null; };
      },
    },
    jobs: {
      async call<T>(): Promise<T> { throw new Error("unused"); },
    },
    capability: {
      async invoke<T>(): Promise<T> { throw new Error("unused"); },
    },
  };
  return {
    bridge,
    rows,
    saves,
    emit(frame) { onFrame?.(frame); },
  };
}

async function pump(rounds = 20): Promise<void> {
  await act(async () => { await microtasks(rounds); });
}

async function mount(element: ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  await pump();
  return {
    host,
    done: () => { act(() => root.unmount()); host.remove(); },
  };
}

function baselineFrame(rows: Map<string, { rev: number; value: unknown }>): AbiStreamFrame {
  return {
    topic: "ui-state",
    event: "baseline",
    data: { w: { notes: Object.fromEntries(rows) } },
  };
}

function setTextareaValue(field: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

test("panel creates, types, autosaves and returns to the list on a phone", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const api = fakeBridge();
  const page = await mount(<NotesPanel bridge={api.bridge} workspaceId="w" pluginId="notes" />);
  try {
    assert.ok(page.host.querySelector('[data-testid="notes-loading"]'));
    await act(async () => {
      api.emit(baselineFrame(api.rows));
      await microtasks();
    });
    assert.ok(page.host.querySelector('[data-testid="notes-empty"]'));

    const emptyNew = page.host.querySelector<HTMLButtonElement>('[data-testid="note-new-empty"]');
    assert.ok(emptyNew);
    await act(async () => {
      emptyNew.click();
      await microtasks();
    });
    const createSave = api.saves[0];
    assert.ok(createSave);
    assert.equal(createSave.expectedRev, 0);
    const created = createSave.value as NoteRecord;
    assert.equal(created.text, "");
    const textarea = page.host.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(textarea);

    await act(async () => {
      setTextareaValue(textarea, "hello phone");
      await microtasks();
    });
    assert.equal((api.rows.get(`note:${created.id}`)?.value as NoteRecord).text, "");
    await act(async () => {
      mock.timers.tick(800);
      await microtasks();
    });
    assert.equal((api.rows.get(`note:${created.id}`)?.value as NoteRecord).text, "hello phone");
    assert.equal(api.saves.at(-1)?.expectedRev, 1);

    const back = page.host.querySelector<HTMLButtonElement>('[data-testid="note-back"]');
    assert.ok(back);
    assert.equal(back.getAttribute("aria-label"), "All notes");
    await act(async () => {
      back.click();
      await microtasks();
    });
    assert.equal(page.host.querySelector("textarea"), null);
    assert.ok(page.host.querySelector(`[data-testid="note-row-${created.id}"]`));
    assert.ok(page.host.textContent?.includes("hello phone"));
  } finally {
    page.done();
  }
});

test("closing the window while a save runs still saves the last words", async () => {
  const memory = memoryIo({ "note:a": { rev: 1, value: record("a", "start") } });
  let release: () => void = () => {};
  let held = true;
  const store = new NotesStore({
    load: memory.io.load,
    save: async (key, value, rev) => {
      if (held) { held = false; await new Promise<void>((done) => { release = done; }); }
      return memory.io.save(key, value, rev);
    },
  }, () => {});
  store.attach();
  store.baseline({ "note:a": { rev: 1, value: record("a", "start") } });
  await store.open("a");
  store.type("start one");
  const saving = store.flush();
  store.type("start one two");
  const closed = store.detach();
  release();
  await Promise.all([saving, closed]);
  assert.equal((memory.rows.get("note:a")?.value as NoteRecord).text, "start one two");
});

test("a store let go and taken again at once stays alive", async () => {
  const memory = memoryIo();
  const store = new NotesStore(memory.io, () => {});
  store.attach();
  const closed = store.detach();
  store.attach();
  await closed;
  store.baseline({ "note:a": { rev: 1, value: record("a", "here") } });
  assert.equal(store.list.length, 1);
  store.dispose();
});
