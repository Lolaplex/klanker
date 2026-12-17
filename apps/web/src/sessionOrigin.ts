/** Unified session-history origin channel helpers (Phase 2.3).
 *  The relay stamps `origin_channel` on session rows. These helpers are the
 *  single source for human pill labels, search matching, and filter chips. */

/** Normalize a raw origin value the way the relay does (lowercase, trimmed). */
export function normalizeOriginChannel(value: string | undefined | null): string {
  return String(value || "").trim().toLowerCase();
}

export type OriginClass = "external" | "default" | "internal" | "imported" | "unknown";

const EXTERNAL_LABELS: Record<string, string> = {
  telegram: "Telegram",
  discord: "Discord",
  cli: "CLI",
  cron: "Cron",
  acp: "ACP",
};
const IMPORTED = new Set(["antigravity", "cursor", "claude"]);
const INTERNAL = new Set(["delegate"]);
const DEFAULT = new Set(["web", "local"]);

/** Classify a channel without inventing compact uppercase gibberish. */
export function originClass(origin: string | undefined | null): OriginClass {
  const raw = normalizeOriginChannel(origin);
  if (!raw) return "unknown";
  if (raw in EXTERNAL_LABELS) return "external";
  if (DEFAULT.has(raw)) return "default";
  if (INTERNAL.has(raw)) return "internal";
  if (IMPORTED.has(raw)) return "imported";
  return "unknown";
}

/** Human-readable pill/filter label. Unknown future channels keep their full
 *  lowercase wire value rather than being sliced into misleading initials. */
export function originShortLabel(origin: string | undefined | null): string {
  const raw = normalizeOriginChannel(origin);
  if (!raw) return "";
  if (raw in EXTERNAL_LABELS) return EXTERNAL_LABELS[raw];
  if (originClass(raw) === "imported") return "Imported";
  if (raw === "web") return "Web";
  if (raw === "local") return "Local";
  if (raw === "delegate") return "Delegate";
  return raw;
}

/** Only these channels are meaningful enough to grow sidebar filter chips. */
export function isFilterableOrigin(origin: string | undefined | null): boolean {
  return originClass(origin) === "external";
}

/** Internal delegate plumbing is not a user-facing session provenance. */
export function isInternalOrigin(origin: string | undefined | null): boolean {
  return originClass(origin) === "internal";
}

/** Lowercase search haystack for one origin: raw channel plus display label. */
export function originSearchText(origin: string | undefined | null): string {
  const raw = normalizeOriginChannel(origin);
  if (!raw) return "";
  const aliases: Record<string, string> = { telegram: "tg", discord: "dc" };
  return `${raw} ${originShortLabel(raw).toLowerCase()} ${aliases[raw] || ""}`;
}

/** Effective origin for a session row: the relay-stamped `origin_channel`
 *  wins; the legacy `channel` field is the fallback for older relays. */
export function sessionOrigin(row: { origin_channel?: string; channel?: string }): string {
  return normalizeOriginChannel(row.origin_channel) || normalizeOriginChannel(row.channel);
}

/** True when the origin query matches (substring against raw + label). */
export function originMatchesQuery(query: string, origin: string | undefined | null): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return originSearchText(origin).includes(q);
}
