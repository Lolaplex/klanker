"use strict";
// Notes — a plain list + textarea markdown editor. Records live in the
// synced-store lane through the klanker.save/klanker.load bridge so they
// follow workspace sync to every device. Opened as a plain file (local
// preview) the same code falls back to localStorage.
(() => {
  // ------------------------------------------------------------------
  // storage bridge
  const local = {
    async load(key, fallback = null) {
      try {
        const raw = localStorage.getItem(`notes:${key}`);
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    async save(key, value) {
      localStorage.setItem(`notes:${key}`, JSON.stringify(value));
    },
  };

  function postMessageBridge() {
    const waiting = new Map();
    let count = 0;
    addEventListener("message", (event) => {
      if (event.source !== parent) return;
      const done = waiting.get(event.data?.id);
      if (!done) return;
      waiting.delete(event.data.id);
      done(event.data);
    });
    function ask(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = `n${++count}`;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error("bridge timeout"));
        }, 2000);
        waiting.set(id, (answer) => {
          clearTimeout(timer);
          if (!answer.error) return resolve(answer.result);
          reject(new Error(typeof answer.error === "string" ? answer.error : answer.error.message || "error"));
        });
        parent.postMessage({ id, method, params }, "*");
      });
    }
    return {
      async load(key, fallback = null) {
        return (await ask("synced.get", { key })).value ?? fallback;
      },
      async save(key, value) {
        await ask("synced.set", { key, value });
      },
    };
  }

  // Probe order: injected klanker bridge, postMessage shell host, localStorage.
  async function connect() {
    if (window.klanker && typeof window.klanker.load === "function" && typeof window.klanker.save === "function") {
      return window.klanker;
    }
    if (window.parent !== window) {
      const probe = postMessageBridge();
      try {
        await probe.load("__probe__", null);
        return probe;
      } catch {
        // no shell answering — local preview
      }
    }
    return local;
  }

  // ------------------------------------------------------------------
  // model — one record per note plus an index, so two devices editing
  // different notes never collide on one blob.
  const INDEX_KEY = "index";
  const noteKey = (id) => `note:${id}`;
  const newId = () => `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const now = () => new Date().toISOString();
  const blank = (id) => ({ id, title: "Untitled", text: "", updated_at: now() });

  // ------------------------------------------------------------------
  // ui
  const listEl = document.getElementById("note-list");
  const editor = document.getElementById("editor");
  const saveState = document.getElementById("save-state");
  const lastSaved = document.getElementById("last-saved");
  const newButton = document.getElementById("new-note");
  const deleteButton = document.getElementById("delete-note");

  let bridge = local;
  let index = [];
  let current = null; // the note record open in the editor
  let dirtySince = null;
  let saveTimer = null;
  let writing = 0; // saves in flight — incoming reloads must not clobber them

  const stamp = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  };

  function titleOf(note) {
    const first = (note.text || "").split("\n").find((line) => line.trim());
    return note.title !== "Untitled" || first ? (first || note.title).replace(/^#+\s*/, "").slice(0, 60) : "Untitled";
  }

  function renderList() {
    listEl.textContent = "";
    const sorted = [...index].sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
    for (const meta of sorted) {
      const li = document.createElement("li");
      if (current && meta.id === current.id) li.classList.add("active");
      li.append(document.createTextNode(titleOf(meta)));
      const when = document.createElement("span");
      when.className = "when";
      when.textContent = stamp(meta.updated_at);
      li.append(when);
      li.onclick = () => open(meta.id);
      listEl.append(li);
    }
  }

  function renderStatus() {
    if (!current) return;
    if (dirtySince) {
      saveState.textContent = "editing…";
      saveState.classList.add("dirty");
    } else {
      saveState.textContent = writing ? "saving…" : "saved";
      saveState.classList.toggle("dirty", writing > 0);
    }
    lastSaved.textContent = current.updated_at ? `last saved ${stamp(current.updated_at)}` : "";
    lastSaved.title = current.updated_at || "";
  }

  function select(id) {
    document.body.classList.toggle("no-selection", !id);
    renderList();
    renderStatus();
  }

  async function open(id) {
    await flushSave();
    const note = (await bridge.load(noteKey(id), null)) || blank(id);
    current = note;
    editor.value = note.text || "";
    select(id);
    editor.focus();
  }

  async function saveIndex() {
    await bridge.save(INDEX_KEY, index);
  }

  async function saveCurrent() {
    if (!current || !dirtySince) return;
    const id = current.id;
    const text = editor.value;
    const record = { ...current, text, title: titleOf({ ...current, text }), updated_at: now() };
    writing += 1;
    renderStatus();
    try {
      await bridge.save(noteKey(id), record);
      const meta = { id, title: record.title, updated_at: record.updated_at };
      index = [...index.filter((row) => row.id !== id), meta];
      await saveIndex();
      // Conflict-safe: only adopt the record if the user did not keep typing
      // while the write was in flight.
      if (current && current.id === id && text === editor.value) {
        current = record;
        dirtySince = null;
      }
    } finally {
      writing -= 1;
      renderList();
      renderStatus();
    }
  }

  function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    return saveCurrent();
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveCurrent();
    }, 600);
  }

  editor.addEventListener("input", () => {
    if (!current) return;
    if (!dirtySince) dirtySince = Date.now();
    renderStatus();
    scheduleSave();
  });

  newButton.onclick = async () => {
    const note = blank(newId());
    index = [...index, { id: note.id, title: note.title, updated_at: note.updated_at }];
    await saveIndex();
    await bridge.save(noteKey(note.id), note);
    renderList();
    await open(note.id);
  };

  deleteButton.onclick = async () => {
    if (!current) return;
    const id = current.id;
    index = index.filter((row) => row.id !== id);
    await saveIndex();
    await bridge.save(noteKey(id), null); // tombstone — null records are dropped on load
    current = null;
    editor.value = "";
    select(null);
  };

  // Pull newer copies of what is open — the shell re-runs load after sync,
  // and a record newer than ours wins unless we have unsaved keystrokes.
  async function refresh() {
    const fresh = (await bridge.load(INDEX_KEY, [])) || [];
    if (Array.isArray(fresh)) {
      index = fresh.filter((row) => row && typeof row.id === "string");
    }
    if (current && !dirtySince && !writing) {
      const remote = await bridge.load(noteKey(current.id), null);
      if (remote && typeof remote === "object" && (remote.updated_at || "") > (current.updated_at || "")) {
        current = remote;
        if (document.activeElement !== editor) editor.value = remote.text || "";
      }
    }
    renderList();
    renderStatus();
  }

  addEventListener("beforeunload", () => {
    if (dirtySince && current) {
      const record = { ...current, text: editor.value, updated_at: now() };
      try {
        localStorage.setItem(`notes:${noteKey(current.id)}`, JSON.stringify(record));
      } catch {
        // best effort — the debounced save normally beats the unload
      }
    }
  });

  (async () => {
    bridge = await connect();
    if (window.klanker?.ready) {
      try {
        await window.klanker.ready;
      } catch {
        // theme/lang are decorative — editing must not wait on them
      }
    }
    await refresh();
    if (index.length) await open(index.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""))[0].id);
    setInterval(refresh, 5000);
  })();
})();
