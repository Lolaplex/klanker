// Launch deep links (PWA shortcuts, notification taps that cold-open a
// window). Consumed once at mount by App — a launch instruction, not a
// persistent route, so the params are stripped after use.
export interface LaunchDeepLink {
  ws: string;
  persona: string;
  session: string;
  view: "" | "inbox" | "workshop";
}

export function parseLaunchDeepLink(search: string): LaunchDeepLink | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const ws = params.get("workspace") || params.get("ws") || "";
  const session = params.get("session") || "";
  const persona = params.get("persona") || "default";
  const v = params.get("view");
  const view = v === "inbox" || v === "workshop" ? v : "";
  if (!ws && !view) return null;
  return { ws, persona, session, view };
}
