"use strict";
// Notes — plain list + textarea markdown editor. Every note lives in the
// synced-store lane under its own key `note:<id>` (no shared index record,
// so concurrent edits on different notes never conflict). Sync uses
// expected_rev optimistic concurrency with lossless 3-way merge. Opened
// outside the iframe bridge the same code falls back to localStorage.
(() => {
  const KEY_PREFIX = "note:";
  const LOCAL_PREFIX = `notes:${KEY_PREFIX}`; // localStorage keys: notes:note:<id>

  const noteKey = (id) => `${KEY_PREFIX}${id}`;

  function newId() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    return `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  const now = () => new Date().toISOString();

  // ------------------------------------------------------------------
  // postMessage bridge (iframe -> klanker host)
  function postMessageBridge() {
    const waiting = new Map();
    let count = 0;
    const listeners = { baseline: [], delta: [] };

    addEventListener("message", (event) => {
      if (event.source !== parent) return;
      const data = event.data;
      if (!data) return;
      if (data.id && waiting.has(data.id)) {
        const done = waiting.get(data.id);
        waiting.delete(data.id);
        done(data);
        return;
      }
      if (data.event === "synced.baseline") {
        for (const fn of listeners.baseline) fn(data.rows || {});
      } else if (data.event === "synced.delta") {
        for (const fn of listeners.delta) fn(data.entries || {});
      }
    });

    function ask(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = `n${++count}`;
        const timer = setTimeout(() => {
          waiting.delete(id);
          const err = new Error("bridge timeout");
          err.code = "timeout";
          reject(err);
        }, 5000);
        waiting.set(id, (answer) => {
          clearTimeout(timer);
          if (!answer.error) return resolve(answer.result);
          const msg =
            typeof answer.error === "string"
              ? answer.error
              : answer.error.message || "error";
          const err = new Error(msg);
          if (typeof answer.error === "object" && answer.error !== null) {
            err.code = answer.error.code;
            err.details = answer.error.details;
          }
          reject(err);
        });
        parent.postMessage({ id, method, params }, "*");
      });
    }

    return {
      async list(prefix) {
        return await ask("synced.list", { prefix }); // -> { rows }
      },
      async load(key) {
        return await ask("synced.get", { key }); // -> { value, rev }
      },
      async save(key, value, expectedRev) {
        return await ask("synced.set", { key, value, expectedRev }); // -> { rev }
      },
      async context() {
        return await ask("ui.context", {});
      },
      onBaseline(fn) { listeners.baseline.push(fn); },
      onDelta(fn) { listeners.delta.push(fn); },
      isBridge: true,
    };
  }

  // ------------------------------------------------------------------
  // local preview fallback (file:// outside the iframe): per-key rev
  // envelopes in localStorage, conflict on expectedRev mismatch.
  function localBridge() {
    function readEnvelope(key) {
      try {
        const raw = localStorage.getItem(`notes:${key}`);
        if (raw === null) return { value: null, rev: 0 };
        const env = JSON.parse(raw);
        return { value: env.value, rev: env.rev || 0 };
      } catch {
        return { value: null, rev: 0 };
      }
    }
    return {
      async list(prefix) {
        const rows = {};
        const want = `notes:${prefix}`;
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k || !k.startsWith(want)) continue;
          const env = readEnvelope(k.slice("notes:".length));
          rows[k.slice("notes:".length)] = { rev: env.rev, value: env.value };
        }
        return { rows };
      },
      async load(key) {
        return readEnvelope(key);
      },
      async save(key, value, expectedRev) {
        const cur = readEnvelope(key);
        if ((expectedRev || 0) !== cur.rev) {
          const err = new Error("rev mismatch");
          err.code = "conflict";
          err.details = { expected: expectedRev, actual: cur.rev };
          throw err;
        }
        const rev = cur.rev + 1;
        localStorage.setItem(`notes:${key}`, JSON.stringify({ rev, value }));
        return { rev };
      },
      onBaseline() {},
      onDelta() {},
      isBridge: false,
    };
  }

  const inIframe = (() => {
    try { return window.self !== window.top; } catch { return true; }
  })();
  const bridge = inIframe ? postMessageBridge() : localBridge();

  // ------------------------------------------------------------------
  // lossless 3-way text merge
  function mergeTexts(base, local, remote) {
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

  // ------------------------------------------------------------------
  // i18n
  const TEXT = {
    en: {
      title: "Notes",
      newNote: "New note",
      empty: "Select or create a note.",
      placeholder: "Write markdown here…",
      untitled: "Untitled",
      saved: "saved",
      unsaved: "unsaved changes",
      saving: "saving…",
      merged: "merged concurrent edit",
      deleteCanceled: "updated remotely — delete canceled",
      deleteBtn: "Delete",
      lastSavedTitle: "Last saved",
      saveFailed: "save failed",
      createFailed: "create failed",
      deleteFailed: "delete failed",
      loadFailed: "load failed",
    },
    de: {
      title: "Notizen",
      newNote: "Neue Notiz",
      empty: "Notiz auswählen oder erstellen.",
      placeholder: "Hier schreiben…",
      untitled: "Ohne Titel",
      saved: "Gespeichert",
      unsaved: "Ungespeicherte Änderungen",
      saving: "Speichert…",
      merged: "Gleichzeitige Änderung zusammengeführt",
      deleteCanceled: "Auf anderem Gerät geändert — Löschen abgebrochen",
      deleteBtn: "Löschen",
      lastSavedTitle: "Zuletzt gespeichert",
      saveFailed: "Speichern fehlgeschlagen",
      createFailed: "Erstellen fehlgeschlagen",
      deleteFailed: "Löschen fehlgeschlagen",
      loadFailed: "Laden fehlgeschlagen",
    },
  };
  let lang = "en";
  let t = TEXT.en;

  // ------------------------------------------------------------------
  // state
  const notes = new Map(); // noteId -> { rev, value }
  let current = null;      // open note id
  let currentRev = 0;
  let baseText = "";       // synced text before current unsaved edits
  let dirtySince = null;   // timestamp of first unsaved edit
  let writing = false;
  let inFlightSave = null; // Promise of the currently running save
  let saveTimer = null;

  // ------------------------------------------------------------------
  // dom
  const listEl = document.getElementById("note-list");
  const editor = document.getElementById("editor");
  const saveState = document.getElementById("save-state");
  const lastSaved = document.getElementById("last-saved");
  const deleteBtn = document.getElementById("delete-note");
  const newBtn = document.getElementById("new-note");

  function applyLabels() {
    const h1 = document.querySelector?.("#sidebar header h1");
    if (h1) h1.textContent = t.title;
    if (newBtn) newBtn.title = t.newNote;
    const emptyEl = document.getElementById("empty");
    if (emptyEl) emptyEl.textContent = t.empty;
    if (editor) editor.placeholder = t.placeholder;
    if (deleteBtn) deleteBtn.textContent = t.deleteBtn;
    if (lastSaved) lastSaved.title = t.lastSavedTitle;
    document.title = t.title;
  }

  const isTombstone = (value) => value === null || (value && value.deleted === true);

  function visibleNotes() {
    const out = [];
    for (const [id, entry] of notes) {
      if (isTombstone(entry.value)) continue;
      out.push({ id, ...entry.value });
    }
    out.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return out;
  }

  function noteTitle(record) {
    const first = (record.text || "").split("\n").find((l) => l.trim());
    return record.title || (first ? first.trim().slice(0, 60) : t.untitled);
  }

  function renderSidebar() {
    listEl.textContent = "";
    for (const note of visibleNotes()) {
      const li = document.createElement("li");
      li.textContent = noteTitle(note);
      if (note.id === current) li.classList.add("active");
      const when = document.createElement("span");
      when.className = "when";
      when.textContent = (note.updated_at || "").slice(0, 16).replace("T", " ");
      li.appendChild(when);
      li.addEventListener("click", () => { void openNote(note.id); });
      listEl.appendChild(li);
    }
  }

  function renderStatus() {
    if (!current) {
      saveState.textContent = "—";
      saveState.classList.remove("dirty");
      lastSaved.textContent = "";
      return;
    }
    if (dirtySince) {
      saveState.textContent = writing ? t.saving : t.unsaved;
      saveState.classList.add("dirty");
    } else if (!saveState.dataset.flash) {
      saveState.textContent = t.saved;
      saveState.classList.remove("dirty");
    }
    const entry = notes.get(current);
    lastSaved.textContent = entry && entry.value && entry.value.updated_at
      ? entry.value.updated_at.slice(0, 19).replace("T", " ")
      : "";
  }

  function flashStatus(text) {
    saveState.textContent = text;
    saveState.classList.remove("dirty");
    saveState.dataset.flash = "1";
    setTimeout(() => {
      delete saveState.dataset.flash;
      renderStatus();
    }, 3000);
  }

  function showSelection() {
    document.body.classList.toggle("no-selection", !current);
  }

  async function openNote(id) {
    if (current && current !== id && (dirtySince || inFlightSave || saveTimer)) {
      await flushSave();
      // Could not be saved: stay on the note instead of dropping its text.
      if (dirtySince) return;
    }
    const entry = notes.get(id);
    if (!entry || isTombstone(entry.value)) return;
    current = id;
    currentRev = entry.rev;
    baseText = entry.value.text || "";
    dirtySince = null;
    editor.value = baseText;
    showSelection();
    renderSidebar();
    renderStatus();
  }

  function applyRows(rows) {
    let changed = false;
    let openChanged = false;
    let openRev = 0;
    let openValue = null;
    for (const [key, row] of Object.entries(rows || {})) {
      if (!key.startsWith(KEY_PREFIX)) continue;
      const id = key.slice(KEY_PREFIX.length);
      const value = row && "value" in row ? row.value : row;
      const rev = row && typeof row.rev === "number" ? row.rev : 0;
      notes.set(id, { rev, value });
      changed = true;
      if (id === current) {
        openChanged = true;
        openRev = rev;
        openValue = value;
      }
    }
    if (!changed) return;
    renderSidebar();
    if (openChanged && !writing) {
      if (!dirtySince) {
        // no local unsaved edits — adopt the remote state wholesale,
        // even while the editor is focused
        if (isTombstone(openValue)) {
          current = null;
          editor.value = "";
          baseText = "";
          currentRev = 0;
          showSelection();
        } else {
          currentRev = openRev;
          baseText = (openValue && openValue.text) || "";
          editor.value = baseText;
        }
        renderStatus();
      }
      // else: dirty — do NOT clobber editor.value and do NOT bump
      // currentRev, so the next save hits expected_rev conflict and the
      // lossless merge path runs.
    }
  }

  // ------------------------------------------------------------------
  // save path with conflict retry + lossless merge
  async function saveCurrent() {
    if (!current || !dirtySince || writing) return false;
    writing = true;
    const run = (async () => {
      const id = current;
      const sentText = editor.value;
      const base = baseText;
      let ok = false;
      try {
        let rev = currentRev;
        let text = sentText;
        let merged = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          const record = { id, title: null, text, updated_at: now() };
          try {
            const res = await bridge.save(noteKey(id), record, rev);
            notes.set(id, { rev: res.rev, value: record });
            ok = true;
            if (id === current) {
              currentRev = res.rev;
              baseText = text;
              const typedWhileSaving = editor.value !== sentText;
              if (!typedWhileSaving) {
                dirtySince = null;
                if (merged) {
                  editor.value = text;
                  flashStatus(t.merged);
                }
              } else {
                // user kept typing during the save — never drop those
                // keystrokes and never clear the dirty flag
                dirtySince = dirtySince || Date.now();
                if (merged) {
                  editor.value = mergeTexts(sentText, editor.value, text);
                  flashStatus(t.merged);
                }
              }
            }
            renderSidebar();
            renderStatus();
            break;
          } catch (err) {
            if (err && err.code === "conflict" && attempt < 2) {
              const remote = await bridge.load(noteKey(id));
              const remoteValue = remote.value;
              const remoteText = (remoteValue && remoteValue.text) || "";
              text = mergeTexts(base, text, remoteText);
              rev = remote.rev;
              merged = true;
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        flashStatus(`${t.saveFailed}: ${err.message || err}`);
        scheduleSave(5000);
      } finally {
        writing = false;
        inFlightSave = null;
        renderStatus();
      }
      if (ok && id === current && dirtySince) {
        // unsaved tail typed while the save ran — persist it now
        scheduleSave();
      }
      return ok;
    })();
    inFlightSave = run;
    return await run;
  }

  async function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    while (inFlightSave) {
      try { await inFlightSave; } catch { /* error already surfaced */ }
    }
    let guard = 0;
    while (current && dirtySince && guard < 10) {
      const beforeText = current === null ? "" : editor.value;
      const ok = await saveCurrent();
      guard += 1;
      if (!ok) break;
      if (dirtySince && editor.value === beforeText && baseText === editor.value) break; // no progress — avoid loop
      while (inFlightSave) {
        try { await inFlightSave; } catch { /* surfaced */ }
      }
    }
  }

  function scheduleSave(delay = 800) {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveCurrent, delay);
  }

  editor.addEventListener("input", () => {
    if (!current) return;
    if (!dirtySince) dirtySince = Date.now();
    renderStatus();
    scheduleSave();
  });

  // ------------------------------------------------------------------
  // create / delete
  newBtn.addEventListener("click", async () => {
    await flushSave();
    if (dirtySince) return;
    const id = newId();
    const record = { id, title: null, text: "", updated_at: now() };
    try {
      const res = await bridge.save(noteKey(id), record, 0);
      notes.set(id, { rev: res.rev, value: record });
      renderSidebar();
      await openNote(id);
      editor.focus();
    } catch (err) {
      flashStatus(`${t.createFailed}: ${err.message || err}`);
    }
  });

  deleteBtn.addEventListener("click", async () => {
    if (!current) return;
    const id = current;
    const entry = notes.get(id);
    const title = entry && entry.value ? noteTitle(entry.value) : null;
    const tombstone = { id, title, text: "", deleted: true, updated_at: now() };
    try {
      const res = await bridge.save(noteKey(id), tombstone, currentRev);
      notes.set(id, { rev: res.rev, value: tombstone });
      current = null;
      currentRev = 0;
      baseText = "";
      dirtySince = null;
      editor.value = "";
      showSelection();
      renderSidebar();
      renderStatus();
    } catch (err) {
      if (err && err.code === "conflict") {
        // someone else edited — reload their version instead of deleting it
        try {
          const remote = await bridge.load(noteKey(id));
          if (!isTombstone(remote.value)) {
            notes.set(id, { rev: remote.rev, value: remote.value });
            currentRev = remote.rev;
            baseText = (remote.value && remote.value.text) || "";
            dirtySince = null;
            editor.value = baseText;
            renderSidebar();
            renderStatus();
          }
        } catch { /* fall through to status flash */ }
        flashStatus(t.deleteCanceled);
      } else {
        flashStatus(`${t.deleteFailed}: ${err.message || err}`);
      }
    }
  });

  // ------------------------------------------------------------------
  // host push events: live ui-state updates
  function applyDelta(entries) {
    if (Array.isArray(entries)) {
      const rows = {};
      for (const entry of entries) {
        if (!entry || typeof entry.key !== "string") continue;
        rows[entry.key] = {
          rev: Number(entry.rev || 0),
          value: entry.deleted === true ? null : (entry.value ?? null),
        };
      }
      applyRows(rows);
    } else if (entries && typeof entries === "object") {
      applyRows(entries);
    }
    if (!current) {
      const visible = visibleNotes();
      if (visible.length) openNote(visible[0].id);
    }
  }

  bridge.onBaseline((rows) => {
    applyRows(rows);
    if (!current) {
      const visible = visibleNotes();
      if (visible.length) openNote(visible[0].id);
    }
  });
  bridge.onDelta(applyDelta);

  // ------------------------------------------------------------------
  // ui.context: theme / lang / colors from host
  function applyUiContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    try {
      if (ctx.lang) document.documentElement.lang = String(ctx.lang);
      lang = String(ctx.lang || "en");
      t = TEXT[lang.slice(0, 2)] || TEXT.en;
      applyLabels();
      if (ctx.theme === "light") document.documentElement.classList.add("light");
      if (ctx.theme === "dark") document.documentElement.classList.remove("light");
      if (ctx.colors && typeof ctx.colors === "object") {
        const allowed = [
          "--bg-main", "--bg-surface", "--bg-hover", "--border-subtle",
          "--ink-primary", "--ink-secondary", "--accent", "--danger",
        ];
        for (const name of allowed) {
          const bare = name.slice(2);
          const under = bare.replace(/-/g, "_");
          const value = ctx.colors[bare] ?? ctx.colors[name] ?? ctx.colors[under];
          if (typeof value === "string" && /^[#a-zA-Z0-9(),.%\s-]+$/.test(value)) {
            document.documentElement.style.setProperty(name, value);
          }
        }
      }
    } catch { /* cosmetic only */ }
  }

  // ------------------------------------------------------------------
  // startup
  async function start() {
    applyLabels();
    if (bridge.isBridge && typeof bridge.context === "function") {
      try {
        applyUiContext(await bridge.context());
      } catch { /* older host without ui.context */ }
    }
    try {
      const { rows } = await bridge.list(KEY_PREFIX);
      applyRows(rows);
    } catch (err) {
      flashStatus(`${t.loadFailed}: ${err.message || err}`);
    }
    const visible = visibleNotes();
    if (visible.length) openNote(visible[0].id);
    else { showSelection(); renderStatus(); }
  }

  // flush pending edits before the tab closes or hides
  addEventListener("pagehide", () => { void flushSave(); });
  addEventListener("beforeunload", () => { void flushSave(); });
  document.addEventListener?.("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushSave();
  });

  start();
})();
