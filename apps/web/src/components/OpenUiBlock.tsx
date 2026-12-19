import React from "react";

/** openui fenced-block renderer (klanker#165). Zero external deps — pure
 *  React + klanker monochrome tokens. Strict component whitelist; anything
 *  outside it fails closed to a raw-code fallback. Partial JSON (streaming)
 *  never crashes the render — it shows a subtle skeleton. */

export const OPENUI_KINDS = ["card", "metric", "table", "chart", "pills", "form", "button"] as const;
export type OpenUiKind = (typeof OPENUI_KINDS)[number];

export interface OpenUiComponent {
  kind: string;
  label?: string;
  value?: unknown;
  action?: string;
  payload?: Record<string, unknown>;
  items?: unknown[];
  columns?: string[];
  rows?: unknown[][];
  fields?: Array<{ name?: string; label?: string; type?: string; value?: unknown }>;
  children?: OpenUiComponent[];
  [key: string]: unknown;
}

export interface OpenUiAction {
  type: "openui_action";
  action: string;
  payload: Record<string, unknown>;
  session?: string;
  workspace?: string;
}

const FORBIDDEN_RE = /<\s*\/?\s*(script|iframe|object|embed|form|input|button|a|img|svg|div|span|table)\b|javascript:|on\w+\s*=/i;

export interface ParsedOpenUi {
  ok: boolean;
  components: OpenUiComponent[];
  streaming: boolean;
  error?: string;
}

/** Parse openui block text — JSON array of components. Tolerates truncated
 *  streaming input; strictly rejects unknown kinds and HTML-shaped content. */
export function parseOpenUi(text: string): ParsedOpenUi {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, components: [], streaming: true, error: "empty" };
  if (FORBIDDEN_RE.test(trimmed)) {
    return { ok: false, components: [], streaming: false, error: "html_or_handlers_forbidden" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Streaming tolerance: incomplete JSON is a skeleton, never a crash.
    return { ok: false, components: [], streaming: true, error: "incomplete_json" };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const components: OpenUiComponent[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, components: [], streaming: false, error: "component_must_be_object" };
    }
    const comp = entry as OpenUiComponent;
    if (typeof comp.kind !== "string" || !OPENUI_KINDS.includes(comp.kind as OpenUiKind)) {
      return { ok: false, components: [], streaming: false, error: `unknown_kind:${String(comp.kind)}` };
    }
    // Deep-scan string values for HTML injection attempts.
    const serialized = JSON.stringify(comp);
    if (FORBIDDEN_RE.test(serialized)) {
      return { ok: false, components: [], streaming: false, error: "html_in_value_forbidden" };
    }
    components.push(comp);
  }
  return { ok: true, components, streaming: false };
}

function Metric({ comp }: { comp: OpenUiComponent }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-strong bg-main px-3 py-2" data-openui="metric">
      <span className="text-[10px] uppercase tracking-wider text-ink-muted">{comp.label ?? ""}</span>
      <span className="font-mono text-[18px] font-medium text-ink">{String(comp.value ?? "—")}</span>
    </div>
  );
}

function Table({ comp }: { comp: OpenUiComponent }) {
  const columns = comp.columns ?? [];
  const rows = comp.rows ?? [];
  return (
    <div className="max-w-full overflow-x-auto rounded-md border border-strong" data-openui="table">
      <table className="w-full text-[12px]">
        {columns.length > 0 && (
          <thead>
            <tr>{columns.map((c, i) => <th key={i} className="border-b border-strong px-2 py-1 text-left text-ink-muted">{c}</th>)}</tr>
          </thead>
        )}
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {(Array.isArray(row) ? row : [row]).map((cell, ci) => (
                <td key={ci} className="border-b border-strong px-2 py-1 font-mono">{String(cell ?? "")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Chart({ comp }: { comp: OpenUiComponent }) {
  // Minimal inline bar chart — zero deps. Values normalized to the max.
  const items = Array.isArray(comp.items) ? comp.items : [];
  const bars = items.map((item) => {
    if (Array.isArray(item)) return { label: String(item[0] ?? ""), value: Number(item[1]) || 0 };
    if (item && typeof item === "object") {
      const row = item as { label?: unknown; value?: unknown };
      return { label: String(row.label ?? ""), value: Number(row.value) || 0 };
    }
    return { label: "", value: Number(item) || 0 };
  });
  const max = Math.max(1, ...bars.map((b) => Math.abs(b.value)));
  return (
    <div className="flex flex-col gap-1 rounded-md border border-strong bg-main px-3 py-2" data-openui="chart">
      {comp.label && <span className="text-[10px] uppercase tracking-wider text-ink-muted">{comp.label}</span>}
      {bars.map((bar, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-16 truncate text-right font-mono text-[10px] text-ink-muted">{bar.label}</span>
          <div className="h-2 rounded-sm bg-ink" style={{ width: `${Math.max(2, (Math.abs(bar.value) / max) * 100)}%` }} />
          <span className="font-mono text-[10px]">{bar.value}</span>
        </div>
      ))}
    </div>
  );
}

function Pills({ comp }: { comp: OpenUiComponent }) {
  const items = Array.isArray(comp.items) ? comp.items : [];
  return (
    <div className="flex flex-wrap gap-1" data-openui="pills">
      {comp.label && <span className="mr-1 text-[10px] uppercase tracking-wider text-ink-muted">{comp.label}</span>}
      {items.map((item, i) => (
        <span key={i} className="rounded-full border border-strong px-2 py-0.5 font-mono text-[10px]">{String(item)}</span>
      ))}
    </div>
  );
}

function ActionButton({ comp, onAction }: { comp: OpenUiComponent; onAction?: (a: OpenUiAction) => void }) {
  return (
    <button
      type="button"
      data-openui="button"
      className="rounded-md border border-strong bg-main px-3 py-1 text-[12px] text-ink hover:bg-panel"
      onClick={() => {
        onAction?.({
          type: "openui_action",
          action: comp.action ?? "click",
          payload: comp.payload ?? {},
        });
      }}
    >
      {comp.label ?? comp.action ?? "Run"}
    </button>
  );
}

function OpenUiForm({ comp, onAction }: { comp: OpenUiComponent; onAction?: (a: OpenUiAction) => void }) {
  const fields = comp.fields ?? [];
  const [values, setValues] = React.useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const f of fields) initial[String(f.name ?? f.label ?? "")] = String(f.value ?? "");
    return initial;
  });
  return (
    <form
      data-openui="form"
      className="flex flex-col gap-2 rounded-md border border-strong bg-main px-3 py-2"
      onSubmit={(e) => {
        e.preventDefault();
        onAction?.({
          type: "openui_action",
          action: comp.action ?? "submit",
          payload: { ...(comp.payload ?? {}), fields: values },
        });
      }}
    >
      {comp.label && <span className="text-[10px] uppercase tracking-wider text-ink-muted">{comp.label}</span>}
      {fields.map((f, i) => {
        const name = String(f.name ?? f.label ?? `field${i}`);
        return (
          <label key={i} className="flex items-center gap-2 text-[12px]">
            <span className="w-20 text-ink-muted">{f.label ?? name}</span>
            <input
              className="flex-1 rounded-sm border border-strong bg-panel px-2 py-0.5 font-mono text-[12px]"
              type={f.type ?? "text"}
              value={values[name] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}
            />
          </label>
        );
      })}
      <button type="submit" className="self-start rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-panel">
        Submit
      </button>
    </form>
  );
}

function Card({ comp, onAction }: { comp: OpenUiComponent; onAction?: (a: OpenUiAction) => void }) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-strong bg-panel px-3 py-2" data-openui="card">
      {comp.label && <span className="text-[11px] font-medium text-ink">{comp.label}</span>}
      {(comp.children ?? []).map((child, i) => (
        <OpenUiNode key={i} comp={child} onAction={onAction} />
      ))}
      {typeof comp.value === "string" && <span className="text-[12px] text-ink-muted">{comp.value}</span>}
    </div>
  );
}

function OpenUiNode({ comp, onAction }: { comp: OpenUiComponent; onAction?: (a: OpenUiAction) => void }) {
  switch (comp.kind) {
    case "metric": return <Metric comp={comp} />;
    case "table": return <Table comp={comp} />;
    case "chart": return <Chart comp={comp} />;
    case "pills": return <Pills comp={comp} />;
    case "form": return <OpenUiForm comp={comp} onAction={onAction} />;
    case "button": return <ActionButton comp={comp} onAction={onAction} />;
    case "card": return <Card comp={comp} onAction={onAction} />;
    default: return null;
  }
}

function RawFallback({ text, error }: { text: string; error?: string }) {
  return (
    <div className="my-1 overflow-hidden rounded-md border border-strong bg-main" data-openui="fallback">
      {error && <div className="border-b border-strong px-2 py-0.5 font-mono text-[10px] text-ink-muted">openui: {error}</div>}
      <pre className="select-text overflow-x-auto p-2 font-mono text-[11px] leading-relaxed">{text}</pre>
    </div>
  );
}

function StreamingSkeleton() {
  return (
    <div className="my-1 flex flex-col gap-1 rounded-md border border-strong bg-main p-3" data-openui="streaming">
      <div className="h-2 w-1/3 animate-pulse rounded-sm bg-panel" />
      <div className="h-2 w-2/3 animate-pulse rounded-sm bg-panel" />
    </div>
  );
}

export default function OpenUiBlock({
  text,
  onAction,
}: {
  text: string;
  onAction?: (a: OpenUiAction) => void;
}) {
  const parsed = React.useMemo(() => parseOpenUi(text), [text]);
  if (parsed.streaming) return <StreamingSkeleton />;
  if (!parsed.ok) return <RawFallback text={text} error={parsed.error} />;
  return (
    <div className="my-1 flex flex-col gap-2" data-openui="root">
      {parsed.components.map((comp, i) => (
        <OpenUiNode key={i} comp={comp} onAction={onAction} />
      ))}
    </div>
  );
}
