import { useMemo } from "react";

type RowKind = "add" | "del" | "context" | "hunk" | "meta";
type DiffRow = { kind: RowKind; text: string; oldLine?: number; newLine?: number };
type LineOp = { kind: "add" | "del" | "context"; text: string };

export type UnifiedDiffViewProps = {
  patch?: string;
  oldText?: string;
  newText?: string;
  path?: string;
  className?: string;
};

const EXACT_DIFF_LINE_LIMIT = 2000;

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parsePatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  const lines = patch.split("\n");
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  for (let index = 0; index < lines.length; index++) {
    if (index === lines.length - 1 && lines[index] === "") break;
    const raw = lines[index];
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      rows.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("@@")) {
      const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
      oldLine = match ? Number(match[1]) : 0;
      newLine = match ? Number(match[3]) : 0;
      oldLeft = match ? Number(match[2] ?? "1") : 0;
      newLeft = match ? Number(match[4] ?? "1") : 0;
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      if (line) rows.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("\\")) {
      rows.push({ kind: "meta", text: line });
      continue;
    }
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "+") {
      newLeft--;
      rows.push({ kind: "add", text, newLine: newLine++ });
    } else if (marker === "-") {
      oldLeft--;
      rows.push({ kind: "del", text, oldLine: oldLine++ });
    } else {
      oldLeft--;
      newLeft--;
      rows.push({ kind: "context", text: marker === " " ? text : line, oldLine: oldLine++, newLine: newLine++ });
    }
    if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
  }
  return rows;
}

function fallbackOps(a: string[], b: string[]): LineOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: LineOp[] = a.slice(0, start).map((text) => ({ kind: "context", text }));
  for (let i = start; i < endA; i++) ops.push({ kind: "del", text: a[i] });
  for (let i = start; i < endB; i++) ops.push({ kind: "add", text: b[i] });
  for (let i = endA; i < a.length; i++) ops.push({ kind: "context", text: a[i] });
  return ops;
}

function exactOps(a: string[], b: string[]): LineOp[] {
  const width = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j]
        ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: "context", text: a[i++] });
      j++;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      ops.push({ kind: "del", text: a[i++] });
    } else {
      ops.push({ kind: "add", text: b[j++] });
    }
  }
  while (i < a.length) ops.push({ kind: "del", text: a[i++] });
  while (j < b.length) ops.push({ kind: "add", text: b[j++] });
  return ops;
}

function rowsFromTextDiff(oldText: string, newText: string): DiffRow[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = a.length > EXACT_DIFF_LINE_LIMIT || b.length > EXACT_DIFF_LINE_LIMIT ? fallbackOps(a, b) : exactOps(a, b);
  let oldLine = 1;
  let newLine = 1;
  return ops.map((op) => {
    if (op.kind === "context") return { ...op, oldLine: oldLine++, newLine: newLine++ };
    if (op.kind === "del") return { ...op, oldLine: oldLine++ };
    return { ...op, newLine: newLine++ };
  });
}

const ROW_CLASS: Record<RowKind, string> = {
  add: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  del: "bg-red-500/10 text-red-600 dark:text-red-400",
  context: "text-ink-secondary",
  hunk: "bg-hover/70 text-ink-muted",
  meta: "text-ink-dim",
};

export function UnifiedDiffView({ patch, oldText, newText, path, className = "" }: UnifiedDiffViewProps) {
  const rows = useMemo(
    () => (patch !== undefined ? parsePatch(patch) : rowsFromTextDiff(oldText ?? "", newText ?? "")),
    [patch, oldText, newText]
  );
  return (
    <div
      data-testid="unified-diff"
      aria-label={path ? `Diff for ${path}` : "Unified diff"}
      className={`overflow-x-auto border border-subtle bg-main font-mono text-[12px] leading-5 text-ink-primary ${className}`}
    >
      <div className="w-max min-w-full">
        {rows.length === 0 ? (
          <div className="px-3 py-2 text-ink-muted">no changes</div>
        ) : (
          rows.map((row, index) => (
            <div key={index} className={`grid grid-cols-[2.75rem_2.75rem_1rem_minmax(0,1fr)] ${ROW_CLASS[row.kind]}`}>
              <span className="select-none border-r border-subtle/60 px-2 text-right text-ink-dim">{row.oldLine ?? ""}</span>
              <span className="select-none border-r border-subtle/60 px-2 text-right text-ink-dim">{row.newLine ?? ""}</span>
              <span className="select-none px-1 text-center">{row.kind === "add" ? "+" : row.kind === "del" ? "-" : row.kind === "context" ? " " : ""}</span>
              <span className="whitespace-pre pr-3">{row.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
