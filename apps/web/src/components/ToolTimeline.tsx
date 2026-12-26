import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, CircleDashed, FileDiff, Hammer, X } from "lucide-react";
import type { SessionEvent } from "../types/klanker";
import type { TurnEvent } from "../turnStream";
import { useI18n } from "../i18n";

export type TimelineStep = {
  id: string;
  kind: "tool" | "file" | "llm" | "error";
  title: string;
  status: "running" | "ok" | "error";
  ts?: string;
  args?: string;
  result?: string;
  error?: string;
  durationMs?: number;
};

export type UsageStats = { tokensIn: number; tokensOut: number; costUsd: number; model?: string };

function str(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** LLM-level Cordis envelope tools: the real module (e.g. `mcp.memory.read`)
 *  sits inside the arguments (`{name, arguments}`), never in `e.tool`. */
const ENVELOPE_TOOLS = new Set(["call_job", "load_schema", "clarify"]);

const INNER_NAME_RE = /["'](?:module|job|name|tool)["']\s*:\s*["']([A-Za-z0-9_.\-]+)["']/;

function parseArgsObject(args: unknown): Record<string, unknown> | null {
  if (args && typeof args === "object") return args as Record<string, unknown>;
  if (typeof args !== "string" || !args.trim()) return null;
  try {
    const parsed = JSON.parse(args) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null; // truncated args_preview or python-repr dict — regex path below
  }
}

/** Resolve the display label for a tool step. The harness exposes one
 *  LLM-level envelope tool (`call_job`); the real module name is inside its
 *  arguments. Chain: parsed args (`module`/`job`/`name`/`tool` keys) →
 *  regex over a truncated args_preview string → the raw tool name.
 *  Non-envelope tools already carry a meaningful name and pass through. */
export function resolveToolLabel(tool: string, args: unknown): string {
  const raw = (tool || "").trim();
  if (raw && !ENVELOPE_TOOLS.has(raw)) return raw;
  const obj = parseArgsObject(args);
  if (obj) {
    for (const key of ["module", "job", "name", "tool"]) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  if (typeof args === "string" && args) {
    const m = INNER_NAME_RE.exec(args);
    if (m) return m[1];
  }
  return raw || "tool";
}

const HUMAN_TOOL_LABELS: Record<string, string> = {
  "mcp.terminal.list": "List folder",
  "mcp.terminal.read": "Read file",
  "mcp.terminal.stat": "Inspect file",
  "mcp.terminal.glob": "Find files",
  "mcp.terminal.grep": "Search text",
  "mcp.terminal.run": "Run command",
  "mcp.terminal.write": "Write file",
  "mcp.terminal.edit": "Edit file",
  "mcp.memory.search": "Search memory",
  "mcp.memory.read": "Read memory",
  "mcp.memory.write": "Save memory",
  "mcp.browser.search": "Web search",
  "mcp.browser.read-url": "Read webpage",
  "mcp.browser.open": "Open webpage",
  "vision.analyze": "Analyze image",
  list_catalog: "Browse tools",
  load_schema: "Load tool",
  "mcp.model.list": "List models",
};

type ToolTr = (key: string, vars?: Record<string, string | number>) => string;

function clipDetail(value: unknown): string {
  const text = str(value).replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function detailFromArgs(obj: Record<string, unknown> | null): string {
  if (!obj) return "";
  for (const key of ["path", "root", "query", "url", "image", "file_id", "pattern"]) {
    const value = obj[key];
    if ((typeof value === "string" && value.trim()) || typeof value === "number") return clipDetail(value);
  }
  const argv = obj.argv ?? obj.command ?? obj.cmd;
  if (Array.isArray(argv)) return clipDetail(argv.map((part) => str(part)).join(" "));
  return typeof argv === "string" ? clipDetail(argv) : "";
}

/** Human label plus a compact target preview for one resolved tool id. */
export function humanToolDisplay(rawTitle: string, args: unknown, tr: ToolTr): { label: string; detail: string } {
  const title = (rawTitle || "").trim();
  const obj = parseArgsObject(args);
  const labelKey = HUMAN_TOOL_LABELS[title];
  return {
    label: labelKey ? tr(labelKey) : title,
    detail: detailFromArgs(obj) || detailFromArgs(parseArgsObject(obj?.arguments)),
  };
}

/** Aggregate token/cost usage of llm_call rows in one event slice. */
export function usageFromSessionEvents(events: SessionEvent[]): UsageStats {
  const out: UsageStats = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
  for (const e of events || []) {
    if (String(e.type || "") !== "llm_call") continue;
    out.tokensIn += num(e.tokens_in) ?? 0;
    out.tokensOut += num(e.tokens_out) ?? 0;
    out.costUsd += num(e.cost_usd) ?? 0;
    const model = str(e.model);
    if (model) out.model = model;
  }
  return out;
}

export type TurnTimeline = {
  /** Assistant message event ts — joins onto ChatMessage.timestamp. */
  key: string;
  steps: TimelineStep[];
  usage: UsageStats;
  /** First turn event → assistant message ts, when both parse. */
  elapsedMs?: number;
};

/** Group session trace events per turn, keyed by the ts of the assistant
 *  message event that closes the turn — the same value eventsToMessages
 *  copies onto ChatMessage.timestamp, so a group joins onto the rendered
 *  bubble exactly. Tool/llm/file/error rows accumulate into a buffer that
 *  flushes onto the NEXT assistant message; a user message drops orphans
 *  of a turn that never produced an answer. Events after the last
 *  assistant message (in-progress foreign turn) have no anchor and are
 *  not grouped — the live panel covers those. */
export function groupEventsByTurn(events: SessionEvent[]): Map<string, TurnTimeline> {
  const sorted = [...(events || [])].sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  const out = new Map<string, TurnTimeline>();
  let buffer: SessionEvent[] = [];
  const flush = (endTs: string) => {
    if (!buffer.length || !endTs) {
      buffer = [];
      return;
    }
    const steps = stepsFromSessionEvents(buffer);
    const usage = usageFromSessionEvents(buffer);
    const starts = buffer
      .map((e) => Date.parse(String(e.ts || "")))
      .filter((t) => Number.isFinite(t));
    const end = Date.parse(endTs);
    const elapsedMs = starts.length && Number.isFinite(end) && end >= Math.min(...starts)
      ? end - Math.min(...starts)
      : undefined;
    out.set(endTs, { key: endTs, steps, usage, elapsedMs });
    buffer = [];
  };
  for (const e of sorted) {
    const type = String(e.type || "");
    if (type === "message") {
      const role = str((e.metadata as Record<string, unknown> | undefined)?.role);
      if (role === "user") {
        buffer = [];
      } else if (role === "assistant") {
        flush(str(e.ts));
      }
      continue;
    }
    if (["tool_call", "file_edit", "llm_call", "error"].includes(type)) buffer.push(e);
  }
  return out;
}

/** Historical U13 trace projection. Ordered by the trace order/timestamp and
 * keeps tool_call, file_edit, llm_call and error rows instead of discarding
 * them as plain chat history does. */
export function stepsFromSessionEvents(events: SessionEvent[]): TimelineStep[] {
  const out: TimelineStep[] = [];
  events.forEach((e, i) => {
    const type = String(e.type || "");
    if (!["tool_call", "file_edit", "llm_call", "error"].includes(type)) return;
    const status = str(e.status);
    const error = str(e.error);
    const common = {
      id: `${type}:${e.ts || i}:${i}`,
      ts: typeof e.ts === "string" ? e.ts : undefined,
      args: str(e.args),
      result: str(e.result),
      error,
      durationMs: num(e.duration_ms),
    };
    if (type === "tool_call") {
      out.push({ ...common, kind: "tool", title: resolveToolLabel(str(e.tool), e.args), status: error || status === "error" ? "error" : "ok" });
    } else if (type === "file_edit") {
      const plus = num(e.lines_added) ?? 0;
      const minus = num(e.lines_removed) ?? 0;
      out.push({ ...common, kind: "file", title: str(e.file) || "file edit", status: "ok", result: `+${plus} −${minus}${str(e.diff) ? `\n${str(e.diff)}` : ""}` });
    } else if (type === "llm_call") {
      out.push({ ...common, kind: "llm", title: str(e.model) || "model", status: "ok", result: `${num(e.tokens_in) ?? 0} in / ${num(e.tokens_out) ?? 0} out${num(e.cost_usd) ? ` · $${num(e.cost_usd)?.toFixed(6)}` : ""}` });
    } else {
      out.push({ ...common, kind: "error", title: resolveToolLabel(str(e.tool), e.args) || "error", status: "error", error: error || str(e.message) });
    }
  });
  return out.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
}

/** rAF-batch friendly live reducer for U13 SSE frames. */
export function applyLiveTurnEvent(steps: TimelineStep[], ev: TurnEvent): TimelineStep[] {
  if (ev.type === "tool_start") {
    const id = ev.id || `live:${steps.length}`;
    if (steps.some((s) => s.id === id)) return steps;
    return [...steps, { id, kind: "tool", title: resolveToolLabel(ev.tool || "", ev.args_preview || ""), status: "running", args: ev.args_preview || "" }];
  }
  if (ev.type === "tool_end") {
    const id = ev.id || "";
    const idx = steps.findIndex((s) => s.id === id);
    const nextStep: TimelineStep = {
      id: id || `live-end:${steps.length}`,
      kind: "tool",
      title: steps[idx]?.title || resolveToolLabel(ev.tool || "", undefined),
      status: ev.ok === false || ev.error ? "error" : "ok",
      args: steps[idx]?.args,
      result: ev.result_preview || steps[idx]?.result,
      error: ev.error,
      durationMs: ev.duration_ms,
    };
    if (idx < 0) return [...steps, nextStep];
    const copy = [...steps];
    copy[idx] = { ...copy[idx], ...nextStep };
    return copy;
  }
  if (ev.type === "error") {
    return [...steps, { id: `live-error:${steps.length}`, kind: "error", title: "stream error", status: "error", error: ev.text || "error" }];
  }
  return steps;
}


export type PersonaToolInfo = {
  kind: "ask" | "handoff";
  from: string;
  to: string;
  status: TimelineStep["status"];
  summary: string;
};

function jsonish(value: string): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function field(row: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

/** Compact projection shared by live tool frames and historical trace rows. */
export function personaToolInfo(step: TimelineStep): PersonaToolInfo | null {
  const title = step.title.toLowerCase();
  const kind = title.includes("persona.ask") ? "ask" : title.includes("persona.handoff") ? "handoff" : null;
  if (!kind) return null;
  const args = jsonish(step.args || "");
  const result = jsonish(step.result || "");
  const from = field(args, "from", "from_persona", "sender") || field(result, "from", "from_persona") || "current";
  const to = field(args, "to", "to_persona", "target", "persona") || field(result, "to", "to_persona") || "Klanker";
  const summary = field(result, "reply", "reply_summary", "result", "summary") || step.result || step.error || field(args, "question", "title", "note");
  return { kind, from, to, status: step.status, summary };
}

export function PersonaToolCard({ step }: { step: TimelineStep }) {
  const info = personaToolInfo(step);
  if (!info) return null;
  return (
    <details className="rounded-md border border-subtle bg-main px-2.5 py-2" data-testid={`persona-${info.kind}-card`}>
      <summary className="flex cursor-pointer list-none items-center gap-2 text-ink-secondary">
        {icon(step)}
        <span className="font-semibold text-ink-primary">{info.kind === "ask" ? "consult" : "handoff"}</span>
        <span className="min-w-0 flex-1 truncate">{info.from} → {info.to}</span>
        <span className={`rounded-full border px-1.5 py-0.5 text-[9px] uppercase ${step.status === "error" ? "border-strong text-ink-primary" : "border-subtle text-ink-muted"}`}>{step.status}</span>
      </summary>
      {info.summary ? <div className="mt-2 whitespace-pre-wrap border-t border-subtle pt-2 text-ink-secondary">{info.summary}</div> : null}
    </details>
  );
}

export function usageFromTurnEvent(cur: UsageStats, ev: TurnEvent): UsageStats {
  if (ev.type !== "usage") return cur;
  return {
    tokensIn: cur.tokensIn + (ev.tokens_in || 0),
    tokensOut: cur.tokensOut + (ev.tokens_out || 0),
    costUsd: cur.costUsd + (ev.est_cost_usd || 0),
    model: ev.model || cur.model,
  };
}

function icon(step: TimelineStep) {
  if (step.status === "running") return <CircleDashed className="h-3.5 w-3.5 animate-spin text-ink-muted" />;
  if (step.status === "error" || step.kind === "error") return <X className="h-3.5 w-3.5 text-ink-primary" />;
  if (step.kind === "file") return <FileDiff className="h-3.5 w-3.5 text-ink-secondary" />;
  return <Check className="h-3.5 w-3.5 text-ink-secondary" />;
}

export function ToolTimeline({ steps, usage, defaultOpen = false, scopeLabel = "latest turn" }: { steps: TimelineStep[]; usage?: UsageStats; defaultOpen?: boolean; scopeLabel?: string }) {
  const { t: tr } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => setOpen(defaultOpen), [defaultOpen]);
  // Render the Tool timeline only when actual tool/file/error activity ran —
  // never wrap a zero-tool conversational LLM reply in a "Tool timeline" box.
  const rows = useMemo(() => steps.filter((s) => s.kind !== "llm").slice(-80), [steps]);
  const count = rows.length;
  if (!count) return null;
  return (
    <section className="mb-3 rounded-md border border-subtle bg-surface text-[11px]" data-testid="tool-timeline">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-ink-secondary hover:bg-hover">
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Hammer className="h-3.5 w-3.5" />
        <span className="font-semibold text-ink-primary">{tr("Tool timeline")}</span>
        <span className="text-ink-muted">{tr(scopeLabel)} · {tr(count === 1 ? "{count} step" : "{count} steps", { count })}</span>
        {usage && (usage.tokensIn || usage.tokensOut) ? (
          <span className="ml-auto text-ink-muted" data-testid="usage-meter">
            {usage.tokensIn + usage.tokensOut} tok{usage.costUsd ? ` · $${usage.costUsd.toFixed(6)}` : ""}{usage.model ? ` · ${usage.model}` : ""}
          </span>
        ) : null}
      </button>
      {open ? (
        <ol className="max-h-72 overflow-y-auto border-t border-subtle px-2 py-1.5">
          {rows.map((s) => {
            const disp = humanToolDisplay(s.title, s.args, tr);
            return (
            <li key={s.id} className="border-l border-strong pl-2 py-1 ml-1.5">
              {personaToolInfo(s) ? <PersonaToolCard step={s} /> : (
              <details>
                <summary className="flex cursor-pointer list-none items-center gap-2 text-ink-secondary">
                  {icon(s)}
                  <span className="font-semibold text-ink-primary">{disp.label}</span>
                  {disp.detail ? <span className="min-w-0 flex-1 truncate text-ink-muted">{disp.detail}</span> : null}
                  <span className="text-ink-muted">{tr(s.status)}</span>
                  {typeof s.durationMs === "number" ? <span className="text-ink-muted">{Math.round(s.durationMs)}ms</span> : null}
                </summary>
                {disp.label !== s.title ? <div className="mt-1 text-ink-muted">{s.title}</div> : null}
                {s.args ? <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-main p-2 text-ink-secondary">args: {s.args}</pre> : null}
                {s.result ? <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-main p-2 text-ink-secondary">{s.result}</pre> : null}
                {s.error ? <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-main p-2 text-ink-primary">{s.error}</pre> : null}
              </details>
              )}
            </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
