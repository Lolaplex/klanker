"use strict";
// A thin window on the image tools. Everything goes through the app
// (postMessage); the window itself has no network and no storage.

const app = document.getElementById("app");
const waiting = new Map();
let count = 0;

addEventListener("message", (event) => {
  if (event.source !== parent) return;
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
      reject(new Error(typeof answer.error === "string" ? answer.error : answer.error.message || "error"));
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

function providerSelect(current) {
  const select = el("select", { className: "provider-select" });
  select.append(el("option", { value: "", textContent: "auto" }));
  for (const p of providers) {
    const option = el("option", {
      value: p.name,
      textContent: p.name + (p.configured ? "" : " (not configured)"),
    });
    if (!p.configured) option.disabled = true;
    select.append(option);
  }
  if (current) select.value = current;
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
      textContent: "edit of " + String(artifact.parent_artifact_id).slice(0, 8),
    }));
  }
  meta.append(badges);

  // Quick edit form, opened by the Edit button.
  const editPrompt = el("input", { type: "text", placeholder: "Edit instruction", className: "edit-prompt" });
  const editProvider = providerSelect(artifact.provider);
  const editSubmit = el("button", { type: "submit", textContent: "Apply edit" });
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

  const editButton = el("button", { type: "button", className: "edit-toggle", textContent: "Edit" });
  editButton.addEventListener("click", () => {
    editForm.hidden = !editForm.hidden;
    if (!editForm.hidden) editPrompt.focus();
  });

  meta.append(editButton, editForm);
  return el("div", { className: "card" }, img, meta);
}

function generateForm() {
  const prompt = el("input", { type: "text", placeholder: "Describe the image…", className: "gen-prompt", required: true });
  const provider = providerSelect();
  const submit = el("button", { type: "submit", textContent: "Generate" });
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
    el("h1", { textContent: "Images" }),
    generateForm(),
    el("h2", { textContent: "Providers" }),
    el("div", { className: "providers", id: "providers" }),
    el("h2", { textContent: "Artifacts" }),
    el("div", { className: "grid", id: "grid" }),
  );
}

async function refresh() {
  const data = await tool("list", {});
  providers = data.providers || [];

  const providersEl = document.getElementById("providers");
  providersEl.replaceChildren();
  for (const p of providers) {
    providersEl.append(el("span", {
      className: "provider " + (p.configured ? "on" : "off"),
      textContent: p.name + (p.configured ? " · ready" : " · missing " + (p.required_setting || "setting")),
    }));
  }
  if (!providers.length) providersEl.append(el("span", { className: "empty", textContent: "no providers" }));

  const grid = document.getElementById("grid");
  grid.replaceChildren();
  for (const artifact of data.artifacts || []) {
    grid.append(card(artifact));
  }
  if (!(data.artifacts || []).length) grid.append(el("span", { className: "empty", textContent: "no images yet" }));
}

shell();
refresh().catch((error) => app.append(failure(error)));
