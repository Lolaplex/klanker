export interface WorkspaceOrderRow {
  id: string;
  label?: string;
}

export const WORKSPACE_ORDER_STORAGE_KEY = "klanker_workspace_order_v1";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function uniqueStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item && !out.includes(item)) out.push(item);
  }
  return out;
}

export function workspaceLabelKey(row: WorkspaceOrderRow): string {
  return (row.label || row.id).toLocaleLowerCase();
}

export function compareWorkspaceRows(a: WorkspaceOrderRow, b: WorkspaceOrderRow): number {
  const byLabel = workspaceLabelKey(a).localeCompare(workspaceLabelKey(b), undefined, {
    sensitivity: "base",
    numeric: true,
  });
  return byLabel || a.id.localeCompare(b.id);
}

export function sortWorkspacesByLabel<T extends WorkspaceOrderRow>(rows: readonly T[]): T[] {
  return [...rows].sort(compareWorkspaceRows);
}

/** Saved ids first in user sequence, removed ids pruned, newly discovered
 *  workspaces appended alphabetically. Without a saved order the whole list
 *  is alphabetical by display label. */
export function resolveWorkspaceOrder<T extends WorkspaceOrderRow>(rows: readonly T[], savedOrder: readonly string[] | null | undefined): T[] {
  const alphabetical = sortWorkspacesByLabel(rows);
  if (!savedOrder || savedOrder.length === 0) return alphabetical;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const seen = new Set<string>();
  const ordered: T[] = [];
  for (const id of savedOrder) {
    const row = byId.get(id);
    if (!row || seen.has(id)) continue;
    seen.add(id);
    ordered.push(row);
  }
  for (const row of alphabetical) {
    if (!seen.has(row.id)) ordered.push(row);
  }
  return ordered;
}

export function loadWorkspaceOrder(store: StorageLike | null = defaultStorage()): string[] | null {
  if (!store) return null;
  try {
    const raw = store.getItem(WORKSPACE_ORDER_STORAGE_KEY);
    if (!raw) return null;
    return uniqueStrings(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveWorkspaceOrder(order: readonly string[], store: StorageLike | null = defaultStorage()): void {
  if (!store) return;
  try {
    store.setItem(WORKSPACE_ORDER_STORAGE_KEY, JSON.stringify(uniqueStrings([...order]) || []));
  } catch {
    /* local order is a convenience, never a hard failure */
  }
}

/** Move `fromId` to the requested edge of `toId` inside the visible order. */
export function moveWorkspaceId(
  visibleIds: readonly string[],
  fromId: string,
  toId: string,
  edge: "top" | "bottom",
): string[] {
  if (fromId === toId) return [...visibleIds];
  const rest = visibleIds.filter((id) => id !== fromId);
  const at = rest.indexOf(toId);
  const insertAt = at < 0 ? rest.length : edge === "top" ? at : at + 1;
  return [...rest.slice(0, insertAt), fromId, ...rest.slice(insertAt)];
}

/** Keyboard reorder primitive: clamped relative move inside the visible order. */
export function moveWorkspaceIdByOffset(visibleIds: readonly string[], id: string, offset: number): string[] {
  const from = visibleIds.indexOf(id);
  if (from < 0 || offset === 0) return [...visibleIds];
  const to = Math.max(0, Math.min(visibleIds.length - 1, from + offset));
  if (to === from) return [...visibleIds];
  const next = [...visibleIds];
  const [row] = next.splice(from, 1);
  next.splice(to, 0, row);
  return next;
}
