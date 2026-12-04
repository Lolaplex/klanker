const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Compact contact-list timestamp: now, minutes, hours, days, then a short date. */
export function formatRelativeTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = nowMs - ts;
  if (diff < 45_000) return "now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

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
