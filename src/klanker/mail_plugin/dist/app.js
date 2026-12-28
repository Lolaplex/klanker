"use strict";
// A thin window on the mail tools. Everything goes through the app
// (postMessage); the window itself has no network and no storage.

const TEXT = {
  en: {
    connect: "Connect mailbox", cancel: "Cancel", other: "Disconnect", sure: "Really disconnect?", loading: "Loading…",
    intro: "Use an app password, not your normal one. Gmail, GMX, WEB.DE and iCloud have it in their security settings. It stays on this computer.",
    address: "Address", password: "App password", servers: "Other servers", imap: "Incoming (IMAP)", smtp: "Outgoing (SMTP)", user: "User name",
    drafts: "Waiting to be sent", inbox: "Inbox", noDrafts: "No drafts.", noMails: "No mails.", search: "Search", find: "Search mails",
    send: "Send", confirm: "Send now?", discard: "Discard", from: "From", to: "To", cc: "Cc", bcc: "Bcc", files: "Attachments", cut: "Shortened. The whole text is in your mail program.",
    login: "Login refused. Check the address and the app password.", reach: "Cannot reach the mail server. Check the servers.", sent: "Sent to", refused: "Not accepted for", none: "(no subject)", refresh: "Refresh",
  },
  de: {
    connect: "Postfach verbinden", cancel: "Abbrechen", other: "Trennen", sure: "Wirklich trennen?", loading: "Lädt…",
    intro: "Nimm ein App-Passwort, nicht dein normales. Bei Gmail, GMX, WEB.DE und iCloud steht es in den Sicherheitseinstellungen. Es bleibt auf diesem Computer.",
    address: "Adresse", password: "App-Passwort", servers: "Andere Server", imap: "Eingang (IMAP)", smtp: "Ausgang (SMTP)", user: "Benutzername",
    drafts: "Wartet aufs Senden", inbox: "Posteingang", noDrafts: "Keine Entwürfe.", noMails: "Keine Mails.", search: "Suche", find: "Mails suchen",
    send: "Senden", confirm: "Jetzt senden?", discard: "Verwerfen", from: "Von", to: "An", cc: "Cc", bcc: "Bcc", files: "Anhänge", cut: "Gekürzt. Der ganze Text steht in deinem Mailprogramm.",
    login: "Anmeldung abgelehnt. Prüfe Adresse und App-Passwort.", reach: "Der Mailserver ist nicht erreichbar. Prüfe die Server.", sent: "Gesendet an", refused: "Nicht angenommen für", none: "(kein Betreff)", refresh: "Aktualisieren",
  },
};

const app = document.getElementById("app");
const waiting = new Map();
let lang = "en";
let t = TEXT.en;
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
    const id = `m${++count}`;
    waiting.set(id, (answer) => {
      if (!answer.error) return resolve(answer.result);
      reject(new Error(typeof answer.error === "string" ? answer.error : answer.error.message || "error"));
    });
    parent.postMessage({ id, method, params }, "*");
  });
}

async function tool(name, params = {}) {
  const answer = await ask("capability.invoke", { capability_id: `mail.window.${name}`, params });
  const text = answer.output?.content?.[0]?.text ?? "";
  if (answer.output?.isError) throw new Error(text);
  const value = JSON.parse(text);
  if (value?.error) throw new Error(value.error);
  return value;
}

/** Everything a mail says ends up as text, never as markup. */
function el(name, props = {}, ...children) {
  const node = Object.assign(document.createElement(name), props);
  node.append(...children.filter((child) => child !== null));
  return node;
}

function field(label, props) {
  const input = el("input", props);
  return [el("label", {}, label, input), input];
}

function failure(error) {
  const known = error.message.includes("login refused") ? t.login : error.message.includes("cannot reach") ? t.reach : error.message;
  return el("p", { className: "error", role: "alert", textContent: known });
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

/** The app's frame does not let a window submit forms, so the button and the
 *  Enter key do it here. */
function onSave(form, button, action) {
  const save = () => { if (!button.disabled && form.reportValidity()) void act(button, form, action); };
  button.onclick = save;
  form.onkeydown = (event) => {
    if (event.key !== "Enter" || event.target.tagName !== "INPUT") return;
    event.preventDefault();
    save();
  };
}

/** A button that asks once before it acts. */
function twice(props, question, place, action) {
  const button = el("button", { type: "button", ...props });
  let sure = false;
  button.onclick = () => {
    if (sure) return void act(button, place, action);
    sure = true;
    button.textContent = question;
  };
  return button;
}

function when(date) {
  const day = new Date(date);
  if (Number.isNaN(day.getTime())) return "";
  const today = day.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(lang, today ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", ...(day.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) }).format(day);
}

/** Who gets it and what it says, exactly as it goes out. */
function content(mail) {
  const facts = el("dl", { className: "facts" });
  const row = (label, value) => { if (value) facts.append(el("dt", { textContent: label }), el("dd", { textContent: value })); };
  row(t.from, mail.from);
  row(t.to, mail.to);
  row(t.cc, mail.cc);
  row(t.bcc, mail.bcc);
  row(t.files, (mail.attachments || []).join(", "));
  return [facts, el("div", { textContent: mail.text }), mail.cut ? el("p", { textContent: t.cut }) : null];
}

function showConnect() {
  const [addressLabel, address] = field(t.address, { type: "email", required: true, autocomplete: "off", name: "address" });
  const [passLabel, password] = field(t.password, { type: "password", required: true, autocomplete: "off", name: "password" });
  const [imapLabel, imap] = field(t.imap, { placeholder: "imap.example.org", name: "imap" });
  const [smtpLabel, smtp] = field(t.smtp, { placeholder: "smtp.example.org", name: "smtp" });
  const [userLabel, user] = field(t.user, { autocomplete: "off", name: "user" });
  const save = el("button", { className: "main", type: "button", textContent: t.connect });
  const form = el("form", {}, el("h1", { textContent: t.connect }), el("p", { textContent: t.intro }), addressLabel, passLabel,
    el("details", {}, el("summary", { textContent: t.servers }), el("div", { className: "more" }, imapLabel, smtpLabel, userLabel)),
    el("div", { className: "row" }, save));
  onSave(form, save, async () => {
    await tool("connect", { address: address.value, password: password.value, imap: imap.value, smtp: smtp.value, user: user.value });
    await showMail(address.value);
  });
  app.replaceChildren(form);
  address.focus();
}

function draftRow(mail, done) {
  const more = el("div", { className: "more" }, ...content(mail));
  const send = twice({ className: "main", textContent: t.send }, t.confirm, more, async () => {
    const result = await tool("send", { draft_id: mail.id });
    done(`${t.sent} ${result.to.join(", ")}${result.refused.length ? `. ${t.refused} ${result.refused.join(", ")}` : ""}`);
  });
  const discard = el("button", { type: "button", textContent: t.discard });
  discard.onclick = () => void act(discard, more, async () => { await tool("discard", { draft_id: mail.id }); done(""); });
  more.append(el("div", { className: "row" }, send, discard));
  return el("details", {}, el("summary", {}, el("span", { className: "who" }, mail.subject || t.none, el("small", { textContent: mail.to })), el("time", { textContent: when(mail.date) })), more);
}

function mailRow(mail) {
  const more = el("div", { className: "more" });
  const sender = mail.from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "") || mail.from;
  const row = el("details", {}, el("summary", {}, el("span", { className: mail.unread ? "who unread" : "who" }, mail.subject || t.none, el("small", { textContent: sender })), el("time", { textContent: when(mail.date) })), more);
  let loaded = false;
  row.ontoggle = async () => {
    if (!row.open || loaded) return;
    loaded = true;
    more.replaceChildren(el("p", { textContent: t.loading }));
    try {
      more.replaceChildren(...content(await tool("read", { mail_id: mail.id })).filter(Boolean));
    } catch (error) {
      loaded = false;
      more.replaceChildren(failure(error));
    }
  };
  return row;
}

async function fill(place, load, row, empty) {
  const mine = {};
  place.current = mine;
  place.replaceChildren(el("p", { textContent: t.loading }));
  try {
    const rows = await load();
    if (place.current === mine) place.replaceChildren(...(rows.length ? rows.map(row) : [el("p", { textContent: empty })]));
  } catch (error) {
    if (place.current === mine) place.replaceChildren(failure(error));
  }
}

async function showMail(address) {
  const note = el("p", { role: "status" });
  const drafts = el("section");
  const mails = el("section");
  const head = el("header");
  const [label, search] = field("", { type: "search", placeholder: t.search, ariaLabel: t.find, name: "search" });
  const loadDrafts = () => fill(drafts, () => tool("drafts"), (mail) => draftRow(mail, (text) => { note.textContent = text; void loadDrafts(); }), t.noDrafts);
  const loadMails = () => fill(mails, () => tool("inbox", { search: search.value }), mailRow, t.noMails);
  search.onchange = () => void loadMails();
  head.append(el("h1", { textContent: address }),
    el("button", { type: "button", textContent: t.refresh, onclick: () => { void loadDrafts(); void loadMails(); } }),
    twice({ textContent: t.other }, t.sure, head, async () => { await tool("disconnect"); showConnect(); }));
  app.replaceChildren(head, note, el("h2", { textContent: t.drafts }), drafts, el("h2", { textContent: t.inbox }), label, mails);
  await Promise.all([loadDrafts(), loadMails()]);
}

async function start() {
  try {
    const context = await ask("ui.context", {});
    lang = context.lang || "en";
    t = TEXT[lang.slice(0, 2)] || TEXT.en;
    document.documentElement.lang = lang;
    document.documentElement.classList.toggle("light", context.theme === "light");
    for (const [name, value] of Object.entries(context.colors || {})) document.documentElement.style.setProperty(`--${name}`, value);
  } catch { /* An older app has no context. The defaults stay readable. */ }
  try {
    const { connected, address } = await tool("connected");
    if (connected) await showMail(address);
    else showConnect();
  } catch (error) {
    app.replaceChildren(failure(error));
  }
}

void start();
