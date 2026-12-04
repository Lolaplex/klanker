export const LS_SESSION_READ = "klanker.session.readTs";

const MAX_ENTRIES = 500;
const bootTs = Date.now();

type ReadMap = Record<string, number>;

export function sessionReadKey(ws: string, session: string): string {
  return `${ws}::${session}`;
}

function loadReads(storage: Storage | undefined = typeof localStorage === "undefined" ? undefined : localStorage): ReadMap {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(LS_SESSION_READ) || "{}") as ReadMap;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ReadMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function saveReads(rows: ReadMap, storage: Storage | undefined = typeof localStorage === "undefined" ? undefined : localStorage): void {
  if (!storage) return;
  try {
    const entries = Object.entries(rows)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_ENTRIES);
    storage.setItem(LS_SESSION_READ, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

/** Mark a session as seen. Passing no timestamp uses the local wall clock. */
export function markSessionRead(ws: string, session: string, ts = Date.now()): void {
  if (!ws || !session) return;
  const rows = loadReads();
  rows[sessionReadKey(ws, session)] = Math.max(ts, rows[sessionReadKey(ws, session)] || 0);
  saveReads(rows);
}

/**
 * Client unread oracle for contact rows. Ancient pre-existing sessions are
 * lazily treated as read on first boot; activity newer than this app boot is
 * live activity and can be unread even before a stored baseline exists.
 */
export function isSessionUnread(
  ws: string,
  session: string,
  lastActiveIso: string | undefined,
  openSessionKey = "",
  storage?: Storage
): boolean {
  if (!ws || !session || !lastActiveIso) return false;
  const key = sessionReadKey(ws, session);
  if (openSessionKey && key === openSessionKey) return false;
  const activeTs = Date.parse(lastActiveIso);
  if (!Number.isFinite(activeTs)) return false;
  const rows = loadReads(storage);
  const readTs = rows[key];
  if (readTs !== undefined) return activeTs > readTs;
  if (activeTs <= bootTs) {
    if (storage) {
      rows[key] = Math.max(activeTs, bootTs);
      saveReads(rows, storage);
    } else {
      markSessionRead(ws, session, Math.max(activeTs, bootTs));
    }
    return false;
  }
  return true;
}

/** Test hook: reset the stored client-side read map. */
export function clearSessionReadState(storage: Storage | undefined = typeof localStorage === "undefined" ? undefined : localStorage): void {
  try {
    storage?.removeItem(LS_SESSION_READ);
  } catch {}
}
