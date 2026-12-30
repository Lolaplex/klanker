// Launch deep links (PWA shortcuts, share-target opens, notification taps
// that cold-open a window). Consumed once at mount by App — a launch
// instruction, not a persistent route, so the params are stripped after use.
export interface LaunchDeepLink {
  ws: string;
  persona: string;
  session: string;
  view: "" | "inbox" | "workshop" | "workbench" | "overview";
  /** Composer draft carried by the OS share sheet or web+klanker prompt. */
  draft?: string;
  /** True only when the link explicitly named a Klanker/persona. */
  personaExplicit?: boolean;
}

export interface KlankerProtocolLink {
  ws: string;
  persona: string;
  session: string;
  view: "" | "inbox" | "workshop" | "workbench" | "overview";
  prompt: string;
  personaExplicit: boolean;
}

export interface ShareTargetLink {
  draft: string;
  title?: string;
  url?: string;
}

export interface KlankerProtocolUri {
  action: "chat" | "open" | "mission" | "missions" | "specialists";
  workspace?: string;
  persona?: string;
  prompt?: string;
}

const cleanPart = (value: string | null | undefined): string =>
  (value || "").replace(/\r\n?/g, "\n").trim();

const firstParam = (params: URLSearchParams, ...names: string[]): string | null => {
  for (const name of names) {
    const value = params.get(name);
    if (value) return value;
  }
  return null;
};

/** Protocol/share input is external. React already escapes rendered text, but
 *  control characters, bidi/zero-width markers and angle brackets are never
 *  meaningful in launch metadata and are stripped before values touch state. */
const cleanExternal = (value: string | null | undefined, max = 4000): string =>
  cleanPart(value)
    .replace(/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/gu, "")
    .slice(0, max);

const cleanId = (value: string | null | undefined): string =>
  cleanExternal(value, 160).replace(/[\s/?#@:;+]+/gu, "");

/** Format the stateless GET share-target payload as one composer draft. The
 *  shared URL is appended only when it is not already present in the title or
 *  text — Android browsers commonly include it in both places. */
export function formatShareDraft(
  title: string | null | undefined,
  text: string | null | undefined,
  url: string | null | undefined,
): string {
  const t = cleanPart(title);
  const body = cleanPart(text);
  const u = cleanPart(url);
  const parts: string[] = [];
  if (t) parts.push(t);
  if (body && body !== t) parts.push(body);
  if (u && ![t, body].some((part) => part.includes(u))) parts.push(u);
  return parts.join("\n\n");
}

/** Parse the canonical `/share-target` GET payload (`title`, `text`, `url`).
 *  The legacy `share_*` names remain readable for already-installed PWAs. */
export function parseShareTarget(search: string): ShareTargetLink | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const title = cleanPart(firstParam(params, "title", "share_title"));
  const text = cleanPart(firstParam(params, "text", "share_text"));
  const url = cleanPart(firstParam(params, "url", "share_url"));
  const draft = formatShareDraft(title, text, url);
  if (!draft) return null;
  return {
    draft,
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
  };
}

export { appendComposerDraft } from "./composerDraft";

/** Strict canonical protocol parser for
 *  `web+klanker://chat?ws=…&persona=…&prompt=…` plus `open`, `mission`
 *  and the retired missions/specialists surfaces. Only the exact web+klanker
 *  scheme and those actions are
 *  meaningful; foreign schemes, malformed URLs, credentials, extra paths and
 *  unknown actions degrade inertly to null. */
export function parseKlankerProtocolUri(raw: string | null | undefined): KlankerProtocolUri | null {
  const input = (raw || "").trim();
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol.toLowerCase() !== "web+klanker:" || url.username || url.password) return null;
  const host = url.hostname.trim().toLowerCase();
  const path = url.pathname.replace(/^\/+|\/+$/gu, "").trim().toLowerCase();
  if (host && path) return null;
  const action = host || path;
  if (action !== "chat" && action !== "open" && action !== "mission" && action !== "missions" && action !== "specialists") return null;
  const q = url.searchParams;
  const workspace = cleanId(firstParam(q, "workspace", "ws"));
  const persona = cleanId(firstParam(q, "persona", "klanker"));
  const prompt = cleanExternal(firstParam(q, "prompt", "text"));
  return {
    action,
    ...(workspace ? { workspace } : {}),
    ...(persona ? { persona } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/** Parse the legacy `web+klanker://chat?workspace=…&klanker=…&prompt=…` and
 *  inbox / workshop plus retired missions/specialists forms. Unknown actions
 *  and malformed URLs return null —
 *  protocol input is external and must degrade inertly. */
export function parseKlankerProtocol(raw: string | null | undefined): KlankerProtocolLink | null {
  const input = (raw || "").trim();
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol.toLowerCase() !== "web+klanker:") return null;
  const host = url.hostname.trim().toLowerCase();
  const path = url.pathname.replace(/^\/+|\/+$/gu, "").trim().toLowerCase();
  const action = host || path || "chat";
  if (action !== "chat" && action !== "inbox" && action !== "workshop" && action !== "workbench" && action !== "mission" && action !== "missions" && action !== "specialists") return null;
  const q = url.searchParams;
  const ws = cleanId(firstParam(q, "workspace", "ws"));
  const personaValue = cleanId(firstParam(q, "klanker", "persona"));
  const session = cleanPart(q.get("session"));
  const prompt = cleanExternal(firstParam(q, "prompt", "text"));
  const view = action === "inbox" || action === "workshop" || action === "workbench" ? action : action === "mission" || action === "missions" || action === "specialists" ? "overview" : "";
  if (!ws && !session && !prompt && !view) return null;
  return {
    ws,
    persona: personaValue || "default",
    session,
    view,
    prompt,
    personaExplicit: Boolean(personaValue),
  };
}

const mergeDrafts = (first: string, second: string): string => {
  const a = cleanPart(first);
  const b = cleanPart(second);
  if (!a) return b;
  if (!b || a === b) return a;
  return `${a}\n\n${b}`;
};

export function parseLaunchDeepLink(search: string): LaunchDeepLink | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }

  let ws = cleanPart(params.get("workspace") || params.get("ws"));
  let session = cleanPart(params.get("session"));
  const outerPersona = cleanPart(params.get("persona") || params.get("klanker"));
  let persona = outerPersona || "default";
  let personaExplicit = Boolean(outerPersona);
  const v = cleanPart(params.get("view"));
  let view: "" | "inbox" | "workshop" | "workbench" | "overview" =
    v === "inbox" || v === "workshop" || v === "workbench" ? v : v === "missions" || v === "specialists" ? "overview" : "";
  let draft = parseShareTarget(search)?.draft || "";

  const canonical = parseKlankerProtocolUri(params.get("klanker_uri"));
  if (canonical) {
    ws = canonical.workspace || ws;
    if (canonical.persona) {
      persona = canonical.persona;
      personaExplicit = true;
    }
    if (canonical.action === "mission" || canonical.action === "missions" || canonical.action === "specialists") view = "overview";
    draft = mergeDrafts(draft, canonical.prompt || "");
  }

  const protocol = parseKlankerProtocol(params.get("protocol"));
  if (protocol) {
    ws = protocol.ws || ws;
    session = protocol.session || session;
    persona = protocol.personaExplicit ? protocol.persona : persona;
    personaExplicit = protocol.personaExplicit || personaExplicit;
    view = protocol.view || view;
    draft = mergeDrafts(draft, protocol.prompt);
  }

  if (!ws && !view && !draft && !canonical) return null;
  return {
    ws,
    persona,
    session,
    view,
    ...(draft ? { draft } : {}),
    ...(personaExplicit ? { personaExplicit } : {}),
  };
}
