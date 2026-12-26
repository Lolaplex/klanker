/**
 * Chat export helpers — serialize a chat's messages to Markdown or JSON and
 * trigger a browser download. Pure string builders are kept separate from the
 * DOM download path so the formats stay unit-testable under node --test.
 */
import type { ChatMessage } from "./types/klanker";

export interface ExportDoc {
  /** Instance/agent display name, e.g. "klanker". */
  agent: string;
  /** Assistant speaker name shown on bubbles. */
  speaker: string;
  /** Session label/id the chat is bound to (may be "new"). */
  session: string;
  messages: ChatMessage[];
}

const ROLE_LABEL: Record<ChatMessage["role"], string> = {
  user: "User",
  klanker: "Assistant",
  system: "System",
  tool: "Tool",
};

function roleLabel(m: ChatMessage, speaker: string): string {
  return m.role === "klanker" ? speaker || "Assistant" : ROLE_LABEL[m.role] || m.role;
}

function stamp(m: ChatMessage): string {
  const t = new Date(m.timestamp);
  const when = Number.isNaN(t.getTime()) ? m.timestamp : t.toLocaleString();
  return m.elapsed_ms ? `${when} · ${m.elapsed_ms}ms` : when;
}

export function chatToMarkdown(doc: ExportDoc): string {
  const out = [
    `# ${doc.agent} chat`,
    "",
    `- Session: ${doc.session || "new"}`,
    `- Exported: ${new Date().toISOString()}`,
    "",
  ];
  for (const m of doc.messages) {
    out.push(`## ${roleLabel(m, doc.speaker)} — ${stamp(m)}`, "");
    if (m.attachments?.length) {
      out.push(`Attachments: ${m.attachments.join(", ")}`, "");
    }
    out.push(m.content || "_(empty)_", "");
  }
  return out.join("\n");
}

export function chatToJson(doc: ExportDoc): string {
  return JSON.stringify(
    {
      agent: doc.agent,
      speaker: doc.speaker,
      session: doc.session || null,
      exported_at: new Date().toISOString(),
      messages: doc.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
        elapsed_ms: m.elapsed_ms ?? null,
        attachments: m.attachments ?? [],
      })),
    },
    null,
    2
  );
}

/** Filesystem-safe download stem: lowercase, dashes, bounded length. */
export function exportStem(session: string): string {
  const base = (session || "chat").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${(base || "chat").slice(0, 40)}-${ts}`;
}

export function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Clipboard write with the pre-async-clipboard textarea fallback used by
 *  older mobile browsers and insecure embedded webviews. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.insetInlineStart = "-9999px";
    area.style.top = "0";
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, area.value.length);
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export type SaveTextOutcome = "saved" | "cancelled" | "downloaded";

export interface SaveTextOptions {
  filterName?: string;
  extension?: string;
}

/** Save text via the best available surface: native Tauri dialog first,
 *  then the browser File System Access picker, then a plain download. */
export async function saveTextWithDialog(
  filename: string,
  text: string,
  mime: string,
  opts?: SaveTextOptions
): Promise<SaveTextOutcome> {
  const invoke =
    typeof window !== "undefined"
      ? (window as unknown as {
          __TAURI__?: { core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
        }).__TAURI__?.core?.invoke
      : undefined;
  if (typeof invoke === "function") {
    try {
      const savedPath = await invoke("save_text_file", {
        filename,
        content: text,
        filterName: opts?.filterName ?? null,
        extension: opts?.extension ?? null,
      });
      return savedPath ? "saved" : "cancelled";
    } catch {
      // fall through to browser picker/download
    }
  }
  const picker =
    typeof window !== "undefined"
      ? (window as unknown as {
          showSaveFilePicker?: (options?: Record<string, unknown>) => Promise<{
            createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }>;
          }>;
        }).showSaveFilePicker
      : undefined;
  if (typeof picker === "function") {
    try {
      const handle = await picker({
        suggestedName: filename,
        ...(opts?.extension
          ? {
              types: [
                {
                  description: opts.filterName || opts.extension.toUpperCase(),
                  accept: { [mime]: [`.${opts.extension.replace(/^\./, "")}`] },
                },
              ],
            }
          : {}),
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return "saved";
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") return "cancelled";
      // fall through to downloadText
    }
  }
  downloadText(filename, text, mime);
  return "downloaded";
}

export interface DiagnosticBundleInput {
  doc: ExportDoc;
  workspace: string;
  host?: string | null;
  model?: string | null;
  turnMode?: string | null;
  relayChatJson?: unknown;
  backendDiagnostics?: Record<string, unknown> | null;
  appInfo?: Record<string, unknown>;
}

/** Self-contained diagnostics bundle: client context + chat payload +
 *  backend diagnostics, stable schema_version for support tooling. */
export function buildDiagnosticBundleJson(input: DiagnosticBundleInput): string {
  let chatPayload: unknown;
  if (typeof input.relayChatJson === "string") {
    try {
      chatPayload = JSON.parse(input.relayChatJson);
    } catch {
      chatPayload = input.relayChatJson;
    }
  } else {
    chatPayload = input.relayChatJson ?? JSON.parse(chatToJson(input.doc));
  }
  const clientMessages = input.doc.messages.map((m) => {
    const r = m as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of ["id", "role", "content", "timestamp", "elapsed_ms", "attachments", "toolCalls", "tool_calls", "usage", "cost", "model"]) {
      if (r[key] !== undefined) out[key] = r[key];
    }
    return out;
  });
  if (chatPayload && typeof chatPayload === "object" && !Array.isArray(chatPayload)) {
    (chatPayload as Record<string, unknown>).client_messages = clientMessages;
  } else {
    chatPayload = { relay: chatPayload, client_messages: clientMessages };
  }
  return JSON.stringify(
    {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      client: {
        workspace: input.workspace || null,
        host: input.host ?? null,
        model: input.model ?? null,
        turn_mode: input.turnMode ?? null,
        ...(input.appInfo ? { app: input.appInfo } : {}),
      },
      chat: chatPayload,
      diagnostics: input.backendDiagnostics ?? null,
    },
    null,
    2
  );
}
