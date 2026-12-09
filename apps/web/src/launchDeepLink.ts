// Launch deep links (PWA shortcuts, share-target opens, notification taps
// that cold-open a window). Consumed once at mount by App — a launch
// instruction, not a persistent route, so the params are stripped after use.
export interface LaunchDeepLink {
  ws: string;
  persona: string;
  session: string;
  view: "" | "inbox" | "workshop";
  /** Composer draft carried by the OS share sheet or web+klanker prompt. */
  draft?: string;
  /** True only when the link explicitly named a Klanker/persona. */
  personaExplicit?: boolean;
}

export interface KlankerProtocolLink {
  ws: string;
  persona: string;
  session: string;
  view: "" | "inbox" | "workshop";
  prompt: string;
  personaExplicit: boolean;
}

const cleanPart = (value: string | null | undefined): string =>
  (value || "").replace(/\r\n/g, "\n").trim();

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

/** Append an incoming draft without overwriting text the user already typed. */
export function appendComposerDraft(existing: string, draft: string): string {
  const incoming = cleanPart(draft);
  if (!incoming) return existing;
  if (!existing.trim()) return incoming;
  return `${existing.replace(/\s+$/u, "")}\n\n${incoming}`;
}

/** Parse `web+klanker://chat?workspace=…&klanker=…&prompt=…` and the inbox /
 *  workshop forms. Unknown actions and malformed URLs return null — protocol
 *  input is external and must degrade inertly. */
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
  if (action !== "chat" && action !== "inbox" && action !== "workshop") return null;
  const q = url.searchParams;
  const ws = cleanPart(q.get("workspace") || q.get("ws"));
  const personaValue = cleanPart(q.get("klanker") || q.get("persona"));
  const session = cleanPart(q.get("session"));
  const prompt = cleanPart(q.get("prompt") || q.get("text"));
  const view = action === "inbox" || action === "workshop" ? action : "";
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
  let view: "" | "inbox" | "workshop" = v === "inbox" || v === "workshop" ? v : "";
  let draft = formatShareDraft(params.get("share_title"), params.get("share_text"), params.get("share_url"));

  const protocol = parseKlankerProtocol(params.get("protocol"));
  if (protocol) {
    ws = protocol.ws || ws;
    session = protocol.session || session;
    persona = protocol.personaExplicit ? protocol.persona : persona;
    personaExplicit = protocol.personaExplicit || personaExplicit;
    view = protocol.view || view;
    draft = mergeDrafts(draft, protocol.prompt);
  }

  if (!ws && !view && !draft) return null;
  return {
    ws,
    persona,
    session,
    view,
    ...(draft ? { draft } : {}),
    ...(personaExplicit ? { personaExplicit } : {}),
  };
}
