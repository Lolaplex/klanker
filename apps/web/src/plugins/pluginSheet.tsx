import React from "react";

/** VisualSheet cell-grid over agents-store table projections (klanker#306).
 *  `sheet.cell.write` verb surface + `trigger:sheet.row.added` emitter.
 *  Lazy-loaded only. */

export interface SheetData {
  name: string;
  columns: string[];
  rows: string[][];
}

export function cellRef(row: number, col: number): string {
  // A1-style reference: col letters then 1-based row.
  let letters = "";
  let c = col;
  do {
    letters = String.fromCharCode(65 + (c % 26)) + letters;
    c = Math.floor(c / 26) - 1;
  } while (c >= 0);
  return `${letters}${row + 1}`;
}

export function parseCellRef(ref: string): { row: number; col: number } | null {
  const match = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!match) return null;
  let col = 0;
  for (const ch of match[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: parseInt(match[2], 10) - 1, col: col - 1 };
}

/** Pure `sheet.cell.write` application — returns a new sheet, never mutates. */
export function writeCell(sheet: SheetData, row: number, col: number, value: string): SheetData {
  const rows = sheet.rows.map((r) => r.slice());
  while (rows.length <= row) rows.push(sheet.columns.map(() => ""));
  const target = rows[row] ?? [];
  while (target.length <= col) target.push("");
  target[col] = value;
  rows[row] = target;
  return { ...sheet, rows };
}

/** Pure row append — fires `trigger:sheet.row.added` semantics. */
export function appendRow(sheet: SheetData, row?: string[]): SheetData {
  const blank = sheet.columns.map(() => "");
  return { ...sheet, rows: [...sheet.rows, row ?? blank] };
}

export default function PluginSheet({
  sheet: initialSheet,
  onCellWrite,
  onRowAdded,
  readOnly = false,
}: {
  sheet: SheetData;
  onCellWrite?: (row: number, col: number, value: string) => void;
  onRowAdded?: (rowIndex: number) => void;
  readOnly?: boolean;
}) {
  const [sheet, setSheet] = React.useState<SheetData>(initialSheet);
  const [editing, setEditing] = React.useState<{ row: number; col: number } | null>(null);
  const [draft, setDraft] = React.useState("");

  const commitEdit = () => {
    if (!editing) return;
    const next = writeCell(sheet, editing.row, editing.col, draft);
    setSheet(next);
    onCellWrite?.(editing.row, editing.col, draft);
    setEditing(null);
  };

  return (
    <div className="flex h-full flex-col gap-2 p-3" data-testid="plugin-sheet">
      <div className="flex items-center justify-between">
        <h2 className="text-[14px] font-medium text-ink">{sheet.name || "sheet"}</h2>
        {!readOnly && (
          <button
            type="button"
            className="rounded-md border border-strong px-2 py-0.5 text-[11px] hover:bg-panel"
            data-testid="sheet-add-row"
            onClick={() => {
              const next = appendRow(sheet);
              setSheet(next);
              onRowAdded?.(next.rows.length - 1);
            }}
          >
            + row
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-strong">
        <table className="w-full border-collapse text-[12px]">
          <thead>
            <tr>
              <th className="border-b border-strong bg-panel px-2 py-1 text-left font-mono text-[9px] text-ink-muted">#</th>
              {sheet.columns.map((col, ci) => (
                <th key={ci} className="border-b border-strong bg-panel px-2 py-1 text-left font-mono text-[10px] text-ink-muted">
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, ri) => (
              <tr key={ri} data-sheet-row={ri}>
                <td className="border-b border-strong px-2 py-1 font-mono text-[9px] text-ink-muted">{ri + 1}</td>
                {sheet.columns.map((_, ci) => {
                  const isEditing = editing?.row === ri && editing?.col === ci;
                  return (
                    <td
                      key={ci}
                      className="border-b border-strong px-2 py-1 font-mono"
                      data-cell={cellRef(ri, ci)}
                      onClick={() => {
                        if (readOnly) return;
                        setEditing({ row: ri, col: ci });
                        setDraft(row[ci] ?? "");
                      }}
                    >
                      {isEditing ? (
                        <input
                          autoFocus
                          className="w-full bg-panel font-mono text-[12px] outline-none"
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onBlur={commitEdit}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitEdit();
                            if (e.key === "Escape") setEditing(null);
                          }}
                          data-testid="sheet-cell-editor"
                        />
                      ) : (
                        row[ci] ?? ""
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
