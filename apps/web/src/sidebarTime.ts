export function sessionTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

/** Newest row by server activity; rows without timestamps sort last. */
export function newestSession<T extends { last_active?: string }>(rows: readonly T[] | undefined): T | null {
  if (!rows?.length) return null;
  return rows.reduce<T>((best, row) => (sessionTimeMs(row.last_active) > sessionTimeMs(best.last_active) ? row : best), rows[0]);
}
