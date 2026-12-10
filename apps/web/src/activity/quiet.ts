import { QUIET_SLEEP_MS } from "./mood.ts";

/**
 * Shared idle→sleep clock, keyed by activity key. The 45s wait lives on the
 * session, not on the mounted view: a remounted sidebar row joins the
 * header's sleep instead of restarting an awake bob. Idle time resets when
 * the shown state leaves idle.
 */
const idleSince = new Map<string, number>();

export function idleQuiet(
  key: string,
  idle: boolean,
  now: number = Date.now(),
): { quiet: boolean; waitMs: number } {
  if (!idle) {
    idleSince.delete(key);
    return { quiet: false, waitMs: 0 };
  }
  let since = idleSince.get(key);
  if (since == null) {
    since = now;
    idleSince.set(key, now);
  }
  const left = QUIET_SLEEP_MS - (now - since);
  return { quiet: left <= 0, waitMs: Math.max(0, left) };
}

export function resetIdleQuietForTests(): void {
  idleSince.clear();
}
