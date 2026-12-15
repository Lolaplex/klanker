/** Unified session-history origin channel helpers (Phase 2.3).
 *  The relay stamps `origin_channel` on session rows ("web" | "telegram" |
 *  "discord" | "acp" | "cron" | "cli" | any string). These helpers are the
 *  single source for pill labels, search matching, and filter chips. */

/** Normalize a raw origin value the way the relay does (lowercase, trimmed). */
export function normalizeOriginChannel(value: string | undefined | null): string {
  return String(value || "").trim().toLowerCase();
}

/** Compact pill label: telegram→TG, discord→DC, web→WEB, acp→ACP, cron→CRON,
 *  cli→CLI, anything else → uppercased first 4 chars. */
export function originShortLabel(origin: string | undefined | null): string {
  const raw = normalizeOriginChannel(origin);
  if (!raw) return "";
  switch (raw) {
    case "telegram":
      return "TG";
    case "discord":
      return "DC";
    case "web":
      return "WEB";
    case "acp":
      return "ACP";
    case "cron":
      return "CRON";
    case "cli":
      return "CLI";
    default:
      return raw.slice(0, 4).toUpperCase();
  }
}

/** Lowercase search haystack for one origin: the raw channel plus its short
 *  label so typing `tg` matches telegram sessions and `discord` matches DC. */
export function originSearchText(origin: string | undefined | null): string {
  const raw = normalizeOriginChannel(origin);
  if (!raw) return "";
  return `${raw} ${originShortLabel(raw).toLowerCase()}`;
}

/** Effective origin for a session row: the relay-stamped `origin_channel`
 *  wins; the legacy `channel` field is the fallback for older relays. */
export function sessionOrigin(row: { origin_channel?: string; channel?: string }): string {
  return normalizeOriginChannel(row.origin_channel) || normalizeOriginChannel(row.channel);
}

/** True when the origin query matches (substring against raw + short label). */
export function originMatchesQuery(query: string, origin: string | undefined | null): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return originSearchText(origin).includes(q);
}
