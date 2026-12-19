import { AlertTriangle, CheckCircle2, CircleDot, PauseCircle } from "lucide-react";
import type { DelegationChip } from "../services/delegationChips";

function chipMeta(kind: string): { label: string; className: string; iconClassName: string; Icon: typeof CircleDot } {
  if (kind === "delegation.done") {
    return { label: "done", className: "border-accent text-accent", iconClassName: "text-accent", Icon: CheckCircle2 };
  }
  if (kind === "delegation.failed") {
    return { label: "failed", className: "border-red-500 text-red-500", iconClassName: "text-red-500", Icon: AlertTriangle };
  }
  if (kind === "delegation.blocked") {
    return { label: "blocked", className: "border-amber-500 text-amber-500", iconClassName: "text-amber-500", Icon: PauseCircle };
  }
  return { label: "started", className: "border-accent text-accent", iconClassName: "text-accent", Icon: CircleDot };
}

function clip(text: string, max = 96): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Inline delegation lifecycle rows inside the Main-Client stream. Rows are
 *  compact operator affordances, not transcript noise: one row per delegated
 *  task, latest lifecycle state, one-click escape hatch into Missions. */
export function DelegationChips({
  rows,
  onOpen,
}: {
  rows: DelegationChip[];
  onOpen?: (row: DelegationChip) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="delegation-chips" aria-label="Delegations">
      {rows.map((row) => {
        const meta = chipMeta(row.kind);
        const Icon = meta.Icon;
        return (
          <button
            key={row.key}
            type="button"
            data-delegation-chip={row.taskId}
            data-delegation-kind={row.kind}
            data-mission-id={row.missionId}
            onClick={() => onOpen?.(row)}
            className="flex min-w-0 items-center gap-2 rounded-md border border-subtle bg-surface px-2.5 py-1.5 text-left text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
          >
            <Icon className={`h-3.5 w-3.5 shrink-0 ${meta.iconClassName}`} />
            <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${meta.className}`}>
              {meta.label}
            </span>
            <span className="shrink-0 font-semibold text-ink-primary">{row.specialist}</span>
            <span className="min-w-0 flex-1 truncate" title={row.summary}>{clip(row.summary || row.missionId)}</span>
            {row.workspace ? <span className="shrink-0 text-[9px] uppercase tracking-wider text-ink-dim">{row.workspace}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
