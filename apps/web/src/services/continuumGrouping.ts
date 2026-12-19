import type { SessionKind } from "../types/klanker";

/** Minimal session shape needed by the continuum classifier. Wire rows may
 *  add every other field; unknown metadata is ignored. */
export interface ContinuumSessionLike {
  kind?: string | null;
  ephemeral?: boolean | null;
  mission?: boolean | null;
  side_thread?: boolean | null;
  sideThread?: boolean | null;
  parent_session?: string | null;
  parentSession?: string | null;
  continuum_session?: string | null;
  continuumSession?: string | null;
  created_at?: string;
  createdAt?: string;
}

const kindOf = (session: ContinuumSessionLike): string =>
  typeof session.kind === "string" ? session.kind.trim().toLowerCase() : "";

/** Classify one session's explicit kind. Unmarked non-ephemeral rows are
 *  continuum candidates; grouping below chooses exactly one primary candidate
 *  and refiles the rest beside explicit missions. */
export function classifySessionKind(session: ContinuumSessionLike): SessionKind {
  const kind = kindOf(session);
  if (kind === "continuum") return "continuum";
  if (kind === "mission") return "mission";
  if (
    session.ephemeral === true ||
    session.mission === true ||
    session.side_thread === true ||
    session.sideThread === true ||
    session.parent_session ||
    session.parentSession ||
    session.continuum_session ||
    session.continuumSession
  ) return "mission";
  return "continuum";
}

const createdMs = (session: ContinuumSessionLike): number => {
  const raw = session.created_at || session.createdAt || "";
  const ts = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
};

/** Split one persona lane into its primary continuous thread and scoped
 *  missions. Explicit `kind: "continuum"` wins; otherwise the oldest created
 *  non-ephemeral candidate is primary, with input order as the deterministic
 *  fallback for legacy rows without creation timestamps. Disabled mode keeps
 *  every row in the flat lane (`continuum: null`). */
export function groupPersonaSessions<T extends ContinuumSessionLike>(
  sessions: readonly T[],
  continuumEnabled: boolean,
): { continuum: T | null; missions: T[] } {
  const rows = [...sessions];
  if (!continuumEnabled) return { continuum: null, missions: rows };
  const candidates = rows
    .map((session, index) => ({ session, index, explicit: kindOf(session) === "continuum", created: createdMs(session) }))
    .filter((row) => classifySessionKind(row.session) === "continuum");
  const primary = candidates.find((row) => row.explicit) ??
    candidates.reduce<(typeof candidates)[number] | null>((best, row) => {
      if (!best) return row;
      if (row.created !== best.created) return row.created < best.created ? row : best;
      return row.index < best.index ? row : best;
    }, null);
  if (!primary) return { continuum: null, missions: rows };
  return {
    continuum: primary.session,
    missions: rows.filter((session) => session !== primary.session),
  };
}
