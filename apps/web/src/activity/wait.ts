import type { PendingApproval } from "../types/klanker.ts";

/**
 * True when this session should show "waiting for you".
 *
 * A row that names a session matches that session only.
 * A row with no session is the open chat: the approval poll is already
 * limited to that chat. Other rows stay dark, because the client cannot
 * tell which session an old relay meant.
 */
export function sessionAwaitsUser(
  rows: readonly PendingApproval[] | null | undefined,
  workspace: string,
  session: string,
  open: boolean,
): boolean {
  if (!rows || rows.length === 0) return false;
  for (const row of rows) {
    if (row.workspace && workspace && row.workspace !== workspace) continue;
    if (row.session) {
      if (session && row.session === session) return true;
      continue;
    }
    if (open && session) return true;
  }
  return false;
}
