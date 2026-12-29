"use strict";
// A thin window on the image tools. Everything goes through the app
// (postMessage); the window itself has no network and no storage.

const app = document.getElementById("app");
const waiting = new Map();
let count = 0;

let lang = "en";
const TEXT = {
  en: {
    title: "Images",
    promptPlaceholder: "Describe the image…",
    generate: "Generate",
    providers: "Providers",
    artifacts: "Artifacts",
    auto: "auto",
    notConfigured: " (not configured)",
    ready: " · ready",
    missingPrefix: " · missing ",
    missingFallback: "setting",
    noProviders: "no providers",
    noImages: "no images yet",
    edit: "Edit",
    editPlaceholder: "Edit instruction",
    applyEdit: "Apply edit",
    editOf: "edit of ",
    error: "error",
  },
  de: {
    title: "Bilder",
    promptPlaceholder: "Bild beschreiben…",
    generate: "Erzeugen",
    providers: "Anbieter",
    artifacts: "Artefakte",
    auto: "automatisch",
    notConfigured: " (nicht eingerichtet)",
    ready: " · bereit",
    missingPrefix: " · fehlt: ",
    missingFallback: "Einstellung",
    noProviders: "keine Anbieter",
    noImages: "noch keine Bilder",
    edit: "Bearbeiten",
    editPlaceholder: "Änderung beschreiben",
    applyEdit: "Änderung anwenden",
    editOf: "Bearbeitung von ",
    error: "Fehler",
  },
};

function t(key) {
  return TEXT[lang][key] ?? TEXT.en[key] ?? key;
}

function applyContext(ctx) {
  lang = ctx?.lang === "de" ? "de" : "en";
  document.documentElement.lang = lang;
  if (ctx?.theme) document.documentElement.dataset.theme = ctx.theme;
  if (ctx?.colors && typeof ctx.colors === "object") {
    for (const name of ["--bg", "--surface", "--text", "--muted", "--accent", "--border"]) {
      if (typeof ctx.colors[name] === "string") {
        document.documentElement.style.setProperty(name, ctx.colors[name]);
      }
    }
  }
}

addEventListener("message", (event) => {
  if (event.source !== parent) return;
  if (event.data?.method === "ui.context") {
    applyContext(event.data.params || {});
    shell();
    if (lastData) render(lastData);
    return;
  }
  const done = waiting.get(event.data?.id);
  if (!done) return;
  waiting.delete(event.data.id);
  done(event.data);
});

function ask(method, params) {
  return new Promise((resolve, reject) => {
    const id = `i${++count}`;
    waiting.set(id, (answer) => {
      if (!answer.error) return resolve(answer.result);
      reject(new Error(typeof answer.error === "string" ? answer.error : answer.error.message || t("error")));
    });
    parent.postMessage({ id, method, params }, "*");
  });
}

async function tool(name, params = {}) {
  const answer = await ask("capability.invoke", { capability_id: `image.${name}`, params });
  const text = answer.output?.content?.[0]?.text ?? "";
  if (answer.output?.isError) throw new Error(text);
  const value = JSON.parse(text);
  if (value?.error) throw new Error(value.error);
  return value;
}

/** Everything user data says ends up as text, never as markup. */
function el(name, props = {}, ...children) {
  const node = Object.assign(document.createElement(name), props);
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}

function failure(error) {
  return el("p", { className: "error", role: "alert", textContent: error.message || String(error) });
}

/** Runs one action, keeps its button from being pressed twice, shows errors. */
async function act(button, place, action) {
  place.querySelector(".error")?.remove();
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    place.append(failure(error));
  } finally {
    button.disabled = false;
  }
}

let providers = [];
let lastData = null;
let genSelect = null;

function fillProviderOptions(select, current) {
  const previous = current !== undefined ? current : select.value;
  select.replaceChildren();
  select.append(el("option", { value: "", textContent: t("auto") }));
  for (const p of providers) {
    const option = el("option", {
      value: p.name,
      textContent: p.name + (p.configured ? "" : t("notConfigured")),
    });
    if (!p.configured) option.disabled = true;
    select.append(option);
  }
  if (previous) select.value = previous;
}

function providerSelect(current) {
  const select = el("select", { className: "provider-select" });
  fillProviderOptions(select, current || "");
  return select;
}

function card(artifact) {
  const img = el("img", { alt: artifact.prompt || "" });
  if (artifact.data_url) img.src = artifact.data_url;

  const meta = el("div", { className: "meta" });
  meta.append(el("span", { className: "prompt", textContent: artifact.prompt || "" }));

  const badges = el("div", { className: "badges" });
  badges.append(el("span", { className: "badge provider-badge", textContent: artifact.provider || "?" }));
  badges.append(el("span", { className: "badge id-badge", textContent: String(artifact.artifact_id || "").slice(0, 8) }));
  if (artifact.parent_artifact_id) {
    badges.append(el("span", {
      className: "badge lineage-badge",
      textContent: t("editOf") + String(artifact.parent_artifact_id).slice(0, 8),
    }));
  }
  meta.append(badges);

  // Quick edit form, opened by the Edit button.
  const editPrompt = el("input", { type: "text", placeholder: t("editPlaceholder"), className: "edit-prompt" });
  const editProvider = providerSelect(artifact.provider);
  const editSubmit = el("button", { type: "submit", textContent: t("applyEdit") });
  const editForm = el("form", { className: "edit-form", hidden: true }, editPrompt, editProvider, editSubmit);
  editForm.addEventListener("submit", (event) => {
    event.preventDefault();
    act(editSubmit, editForm, async () => {
      await tool("edit", {
        artifact_id: artifact.artifact_id,
        prompt: editPrompt.value,
        ...(editProvider.value ? { provider: editProvider.value } : {}),
      });
      editForm.hidden = true;
      editPrompt.value = "";
      await refresh();
    });
  });

  const editButton = el("button", { type: "button", className: "edit-toggle", textContent: t("edit") });
  editButton.addEventListener("click", () => {
    editForm.hidden = !editForm.hidden;
    if (!editForm.hidden) editPrompt.focus();
  });

  meta.append(editButton, editForm);
  return el("div", { className: "card" }, img, meta);
}

function generateForm() {
  const prompt = el("input", { type: "text", placeholder: t("promptPlaceholder"), className: "gen-prompt", required: true });
  const provider = providerSelect();
  genSelect = provider;
  const submit = el("button", { type: "submit", textContent: t("generate") });
  const form = el("form", { className: "gen-form" }, prompt, provider, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!prompt.value.trim()) return;
    act(submit, form, async () => {
      await tool("generate", {
        prompt: prompt.value,
        ...(provider.value ? { provider: provider.value } : {}),
      });
      prompt.value = "";
      await refresh();
    });
  });
  return form;
}

function shell() {
  app.replaceChildren();
  app.append(
    el("h1", { textContent: t("title") }),
    generateForm(),
    el("h2", { textContent: t("providers") }),
    el("div", { className: "providers", id: "providers" }),
    el("h2", { textContent: t("artifacts") }),
    el("div", { className: "grid", id: "grid" }),
  );
}

function render(data) {
  providers = data.providers || [];

  if (genSelect && genSelect.isConnected) fillProviderOptions(genSelect);

  const providersEl = document.getElementById("providers");
  providersEl.replaceChildren();
  for (const p of providers) {
    providersEl.append(el("span", {
      className: "provider " + (p.configured ? "on" : "off"),
      textContent: p.name + (p.configured ? t("ready") : t("missingPrefix") + (p.required_setting || t("missingFallback"))),
    }));
  }
  if (!providers.length) providersEl.append(el("span", { className: "empty", textContent: t("noProviders") }));

  const grid = document.getElementById("grid");
  grid.replaceChildren();
  for (const artifact of data.artifacts || []) {
    grid.append(card(artifact));
  }
  if (!(data.artifacts || []).length) grid.append(el("span", { className: "empty", textContent: t("noImages") }));
}

async function refresh() {
  const data = await tool("list", {});
  lastData = data;
  render(data);
}

async function boot() {
  try {
    const ctx = await ask("ui.context", {});
    if (ctx) applyContext(ctx);
  } catch {
    // Host does not implement ui.context — defaults apply.
  }
  shell();
  refresh().catch((error) => app.append(failure(error)));
}

boot();
