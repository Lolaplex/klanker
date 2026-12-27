import { Check, CircleDashed, FileDiff, X } from "lucide-react";
import { useI18n } from "../i18n";
import { parseArgsObject, str, type TimelineStep } from "./ToolTimeline";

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
  "call_job": "Use tool",
  "clarify": "Ask you",
  "a2a.peer": "Contact other agent",
  "job.cancel": "Cancel job",
  "job.dispatch": "Start job",
  "job.list": "List jobs",
  "job.status": "Check job",
  "job.steer": "Steer job",
  "mcp.browser": "Use browser",
  "mcp.browser.read": "Read webpage",
  "mcp.browser.screenshot": "Take screenshot",
  "mcp.browser.snapshot": "Look at webpage",
  "mcp.calendar": "Use calendar",
  "mcp.calendar.add": "Add event",
  "mcp.calendar.calendars": "List calendars",
  "mcp.calendar.delete": "Delete event",
  "mcp.calendar.list": "Read calendar",
  "mcp.calendar.update": "Change event",
  "mcp.delegate": "Delegate task",
  "mcp.docs.search": "Search docs",
  "mcp.gateway.send": "Send message",
  "mcp.klanker.probe": "Check system",
  "mcp.memory": "Use memory",
  "mcp.memory.add": "Save memory",
  "mcp.memory.projects": "List projects",
  "mcp.model": "Choose model",
  "mcp.notify": "Notify you",
  "mcp.schedule.add": "Create reminder",
  "mcp.schedule.list": "List reminders",
  "mcp.schedule.remove": "Remove reminder",
  "mcp.terminal": "Use terminal",
  "mcp.traces": "Read history",
  "mcp.traces.cleanup": "Clean up history",
  "mcp.traces.inspect": "Inspect history",
  "mcp.traces.sessions": "List chats",
  "mcp.traces.stats": "Usage statistics",
  "mcp.traces.verify": "Verify history",
  "mission.assign": "Assign specialist to topic",
  "mission.create": "Create topic",
  "mission.list": "List topics",
  "persona.ask": "Ask specialist",
  "persona.handoff": "Hand over to specialist",
  "persona.inbox": "Read inbox",
  "persona.list": "List specialists",
  "persona.send": "Message specialist",
  "repo.pre_pr": "Check repository",
  "skill.catalog": "Browse skills",
  "skill.list": "List skills",
  "skill.load": "Load skill",
  "specialist.configure": "Configure specialist",
  "specialist.delegate": "Give task to specialist",
  "specialist.list": "List specialists",
  "specialist.spawn": "Create specialist",
  "todo_list": "Todo list",
};

type ToolTr = (key: string, vars?: Record<string, string | number>) => string;

function clipDetail(value: unknown): string {
  const text = str(value).replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function detailFromArgs(obj: Record<string, unknown> | null): string {
  if (!obj) return "";
  for (const key of ["path", "root", "query", "url", "image", "file_id", "pattern", "specialist", "to", "slug", "title", "task", "text"]) {
    const value = obj[key];
    if ((typeof value === "string" && value.trim()) || typeof value === "number") return clipDetail(value);
  }
  const argv = obj.argv ?? obj.command ?? obj.cmd;
  if (Array.isArray(argv)) return clipDetail(argv.map((part) => str(part)).join(" "));
  return typeof argv === "string" ? clipDetail(argv) : "";
}

/** Tools without a label of their own (plugins, new modules): "mcp.foo.bar-baz"
 *  reads "Foo: bar baz". The raw id stays inside the opened row. */
function readableToolName(title: string): string {
  if (!/^[a-z0-9]+([._-][a-z0-9]+)+$/i.test(title)) return title;
  const [area, ...rest] = title.replace(/^mcp\./, "").split(".").map((part) => part.replace(/[_-]+/g, " "));
  const head = area.charAt(0).toUpperCase() + area.slice(1);
  return rest.length ? `${head}: ${rest.join(" ")}` : head;
}

/** Human label plus a compact target preview for one resolved tool id. */
export function humanToolDisplay(rawTitle: string, args: unknown, tr: ToolTr): { label: string; detail: string } {
  const title = (rawTitle || "").trim();
  const obj = parseArgsObject(args);
  const labelKey = HUMAN_TOOL_LABELS[title];
  return {
    label: labelKey ? tr(labelKey) : readableToolName(title),
    detail: detailFromArgs(obj) || detailFromArgs(parseArgsObject(obj?.arguments)),
  };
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
  const envelope = jsonish(step.args || "");
  // call_job wraps the real arguments one level deeper.
  const inner = envelope.arguments ?? envelope.args;
  const args = (typeof inner === "string" ? jsonish(inner) : inner as Record<string, unknown> | undefined) ?? envelope;
  const result = jsonish(step.result || "");
  const from = field(args, "from", "from_persona", "sender") || field(result, "from", "from_persona");
  const to = field(args, "to", "to_persona", "target", "persona") || field(result, "to", "to_persona");
  const summary = field(result, "reply", "reply_summary", "result", "summary") || step.result || step.error || field(args, "question", "title", "note");
  return { kind, from, to, status: step.status, summary };
}

export function PersonaToolCard({ step }: { step: TimelineStep }) {
  const { t: tr } = useI18n();
  const info = personaToolInfo(step);
  if (!info) return null;
  return (
    <details className="rounded-md border border-subtle bg-main px-2.5 py-2" data-testid={`persona-${info.kind}-card`}>
      <summary className="flex cursor-pointer list-none items-center gap-2 text-ink-secondary">
        {icon(step)}
        <span className="font-semibold text-ink-primary">{tr(info.kind === "ask" ? "Ask specialist" : "Hand over to specialist")}</span>
        <span className="min-w-0 flex-1 truncate">{info.from ? `${info.from} → ${info.to}` : info.to}</span>
        <span className={`rounded-full border px-1.5 py-0.5 text-[9px] uppercase ${step.status === "error" ? "border-strong text-ink-primary" : "border-subtle text-ink-muted"}`}>{tr(step.status)}</span>
      </summary>
      {info.summary ? <div className="mt-2 whitespace-pre-wrap border-t border-subtle pt-2 text-ink-secondary">{info.summary}</div> : null}
    </details>
  );
}

function icon(step: TimelineStep) {
  if (step.status === "running") return <CircleDashed className="h-3.5 w-3.5 animate-spin text-ink-muted" />;
  if (step.status === "error" || step.kind === "error") return <X className="h-3.5 w-3.5 text-ink-primary" />;
  if (step.kind === "file") return <FileDiff className="h-3.5 w-3.5 text-ink-secondary" />;
  return <Check className="h-3.5 w-3.5 text-ink-secondary" />;
}

/** The opened list. Loaded on demand: its names are not needed at start. */
export function ToolTimelineRows({ rows }: { rows: TimelineStep[] }) {
  const { t: tr } = useI18n();
  return (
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
  );
}

export default ToolTimelineRows;
