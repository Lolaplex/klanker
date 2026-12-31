"use strict";
// The way out of this window. It has no network and no browser storage of its
// own; everything goes through Klanker. Leave this file as it is.
//
//   await klanker.ready                     language and colours are there
//   klanker.lang                            "de" or "en"
//   await klanker.load("key", fallback)     read what was saved
//   await klanker.save("key", value)        save any JSON value, on all devices
//   await klanker.call("name", {…})         run a tool of server/main.py
(() => {
  const waiting = new Map();
  let count = 0;

  addEventListener("message", (event) => {
    if (event.source !== parent) return;
    if (event.data?.method === "ui.context") return dress(event.data.params);
    const done = waiting.get(event.data?.id);
    if (!done) return;
    waiting.delete(event.data.id);
    done(event.data);
  });

  function ask(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = `k${++count}`;
      waiting.set(id, (answer) => {
        if (!answer.error) return resolve(answer.result);
        reject(new Error(typeof answer.error === "string" ? answer.error : answer.error.message || "error"));
      });
      parent.postMessage({ id, method, params }, "*");
    });
  }

  const klanker = {
    lang: "en",
    async load(key, fallback = null) {
      return (await ask("synced.get", { key })).value ?? fallback;
    },
    async save(key, value) {
      await ask("synced.set", { key, value });
    },
    async call(name, params = {}) {
      const id = `${decodeURIComponent(location.pathname).split("/")[2].split("@")[0]}.${name}`;
      const { output } = await ask("capability.invoke", { capability_id: id, params });
      const text = output?.content?.[0]?.text ?? "";
      if (output?.isError) throw new Error(text);
      return JSON.parse(text);
    },
  };
  // Now, and again whenever the person changes the look of Klanker.
  function dress(ui) {
    klanker.lang = ui.lang;
    document.documentElement.lang = ui.lang;
    document.documentElement.classList.toggle("light", ui.theme === "light");
    for (const [name, value] of Object.entries(ui.colors)) document.documentElement.style.setProperty(`--${name}`, value);
    if (ui.font) document.documentElement.style.setProperty("--font", ui.font);
  }
  klanker.ready = ask("ui.context").then(dress);
  window.klanker = klanker;
})();
