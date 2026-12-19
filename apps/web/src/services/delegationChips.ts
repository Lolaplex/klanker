import type { RelayEvent } from "../types/klanker";

/** MAIN-3 inline delegation stream chip. The wire event contract is
 *  `{mission_id, task_id, specialist, summary}` on `delegation.*`; the UI
 *  keeps one row per delegated task and folds later lifecycle events into it. */
export interface DelegationChip {
  key: string;
  kind: string;
  missionId: string;
  taskId: string;
  specialist: string;
  summary: string;
  workspace: string;
  ts: number;
}

export function isDelegationEventKind(kind: string): boolean {
  return ["delegation.started", "delegation.blocked", "delegation.done", "delegation.failed"].includes(kind);
}

function text(value: unknown): string {
  return String(value ?? "").trim();
}

export function delegationEventKey(workspace: string, missionId: string, taskId: string): string {
  return `${workspace}\u0000${missionId}\u0000${taskId}`;
}

/** Fold one relay delegation event into the chip list. Unknown/malformed
 *  events are ignored loudly by omission rather than fabricating stream rows. */
export function upsertDelegationChip(rows: DelegationChip[], ev: RelayEvent, maxRows = 8): DelegationChip[] {
  if (!isDelegationEventKind(ev.kind)) return rows;
  const missionId = text(ev.payload.mission_id);
  const taskId = text(ev.payload.task_id);
  const specialist = text(ev.payload.specialist);
  if (!missionId || !taskId || !specialist) return rows;
  const workspace = text(ev.workspace || ev.payload.workspace);
  const key = delegationEventKey(workspace, missionId, taskId);
  const nextRow: DelegationChip = {
    key,
    kind: ev.kind,
    missionId,
    taskId,
    specialist,
    summary: typeof ev.payload.summary === "string" ? ev.payload.summary : text(ev.payload.summary),
    workspace,
    ts: Number(ev.ts || Date.now() / 1000),
  };
  const idx = rows.findIndex((row) => row.key === key);
  const next = idx >= 0
    ? rows.map((row, i) => (i === idx ? { ...row, ...nextRow } : row))
    : [...rows, nextRow];
  return next.slice(-Math.max(1, maxRows));
}
