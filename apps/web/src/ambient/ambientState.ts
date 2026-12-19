/** Ambient Mode state/protocol helpers (klanker#363, P2-B1).
 *
 *  Pure module — zero runtime deps, fully unit-testable. The pill captures
 *  context strictly on explicit hotkey press, never in the background. */

/** Selection/window context attached to one ambient turn. Captured only on
 *  the explicit hotkey press that opens the pill; dismissible by the user. */
export interface AmbientContext {
  selectionText?: string;
  windowTitle?: string;
  sourceApp?: string;
  url?: string;
}

/** Enter asks for the short answer, Shift+Enter for the detailed one —
 *  dumbo parity. */
export type AmbientTurnMode = "short" | "detailed";

export type AmbientSpeechState = "idle" | "dictating" | "speaking";

export interface AmbientShortcutSpec {
  togglePill: string;
  dictate: string;
  readAloud: string;
  stopSpeech: string;
}

export const AMBIENT_SHORTCUTS: AmbientShortcutSpec = {
  togglePill: "Alt+Space",
  dictate: "Ctrl+Shift+Space",
  readAloud: "Alt+Shift+S",
  stopSpeech: "Escape",
};

/** Hard bound so a stray full-document capture never floods the prompt. */
export const AMBIENT_CONTEXT_MAXLEN = 2000;

function clean(value: string | undefined, maxLen: number): string | undefined {
  const trimmed = (value || "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

/** Trim whitespace, drop empty fields, bound lengths. Returns null when
 *  nothing usable remains — the pill attaches no context pill then. */
export function sanitizeAmbientContext(raw: AmbientContext | null | undefined): AmbientContext | null {
  if (!raw) return null;
  const out: AmbientContext = {
    selectionText: clean(raw.selectionText, AMBIENT_CONTEXT_MAXLEN),
    windowTitle: clean(raw.windowTitle, 300),
    sourceApp: clean(raw.sourceApp, 120),
    url: clean(raw.url, 500),
  };
  if (!out.selectionText && !out.windowTitle && !out.sourceApp && !out.url) return null;
  return out;
}

/** Short, human-facing label for the dismissible context pill. */
export function ambientContextLabel(context: AmbientContext): string {
  const bits: string[] = [];
  if (context.sourceApp) bits.push(context.sourceApp);
  if (context.windowTitle) bits.push(context.windowTitle);
  if (!bits.length && context.url) bits.push(context.url);
  const head = bits.join(" — ");
  if (context.selectionText) {
    const sel = context.selectionText.length > 60 ? `${context.selectionText.slice(0, 60)}…` : context.selectionText;
    return head ? `${head}: ${sel}` : sel;
  }
  return head || "context";
}

/** Compose the exact prompt text sent to the continuum: context block first
 *  (selection verbatim, window/app/url as provenance lines), then the user
 *  input, plus the concise-answer hint in "short" mode. */
export function buildAmbientPrompt(input: string, mode: AmbientTurnMode, context?: AmbientContext | null): string {
  const parts: string[] = [];
  if (context) {
    const lines: string[] = [];
    const provenance: string[] = [];
    if (context.sourceApp) provenance.push(`app: ${context.sourceApp}`);
    if (context.windowTitle) provenance.push(`window: ${context.windowTitle}`);
    if (context.url) provenance.push(`url: ${context.url}`);
    if (provenance.length) lines.push(`[context — ${provenance.join(" · ")}]`);
    if (context.selectionText) lines.push(`"""\n${context.selectionText}\n"""`);
    if (lines.length) parts.push(lines.join("\n"));
  }
  parts.push(input.trim());
  if (mode === "short") {
    parts.push("(Answer concisely — one short paragraph, no preamble.)");
  }
  return parts.filter((p) => p.length > 0).join("\n\n");
}

/** Displayed user-facing text stays clean: the ambient context is transport,
 *  not something the user typed. */
export function ambientEchoText(input: string): string {
  return input.trim();
}
