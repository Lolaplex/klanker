/**
 * Harness echo cleanup for display (klanker persona jobs).
 *
 * `<untrusted_data source="…">…</untrusted_data>` is the harness's
 * model-facing tool-result fence and `---agents-loop-trailer---` marks the
 * machine trailer after a turn's reply. Neither is for the eye — but they
 * leak into visible text when a model quotes a tool result verbatim, or an
 * older stored reply kept raw loop stdout. Unwrap the envelope; when the
 * payload is a tool-result object, surface the human field
 * (reply/error/result/text/content/answer) instead of the JSON.
 */

const OPEN_RE = /<untrusted_data\b[^>]*>/gi;
const CLOSE_RE = /<\/\s*untrusted_data(?:\s+escaped)?\s*>/gi;
const TRAILER = "---agents-loop-trailer---";
const HUMAN_FIELDS = ["reply", "error", "result", "text", "content", "answer"];

/** Leading balanced `{…}` block → parsed object + remaining text. */
function leadingJson(s: string): { obj: Record<string, unknown>; rest: string } | null {
  const t = s.trimStart();
  if (!t.startsWith("{")) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (inStr) {
      if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth !== 0) continue;
      try {
        const obj = JSON.parse(t.slice(0, i + 1));
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          return { obj: obj as Record<string, unknown>, rest: t.slice(i + 1) };
        }
      } catch {
        return null;
      }
      return null;
    }
  }
  return null;
}

export function cleanAgentEcho(text: string): string {
  let out = (text ?? "").trim();
  for (let depth = 0; depth < 4; depth++) {
    const prev = out;
    // Strip envelope tags first — the trailer marker may sit inside a JSON
    // string payload, and cutting it before extraction mangles the JSON.
    if (out.includes("<untrusted_data") || out.includes("</untrusted_data")) {
      out = out.replace(OPEN_RE, "").replace(CLOSE_RE, "").trim();
    }
    const lead = leadingJson(out);
    if (lead) {
      const rest = lead.rest.trim();
      const field = HUMAN_FIELDS.map((k) => lead.obj[k]).find(
        (v): v is string => typeof v === "string" && !!v.trim()
      );
      out = field
        ? rest
          ? rest.includes(field.trim())
            ? rest
            : `${field.trim()}\n${rest}`
          : field.trim()
        : rest
          ? `${JSON.stringify(lead.obj)}\n${rest}`
          : JSON.stringify(lead.obj);
    }
    const ti = out.indexOf(TRAILER);
    if (ti !== -1) out = out.slice(0, ti).trim();
    if (out === prev) break;
  }
  return out.trim();
}
