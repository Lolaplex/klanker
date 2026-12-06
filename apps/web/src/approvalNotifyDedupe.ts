const CLAIM_TTL_MS = 120_000;
const approvalClaims = new Map<string, number>();

function prune(now: number): void {
  for (const [key, ts] of approvalClaims) {
    if (now - ts > CLAIM_TTL_MS) approvalClaims.delete(key);
  }
}

/** Atomic cross-feed claim for approval OS notifications. The approval poll
 *  and unified `notif.created` events race over different channels; whichever
 *  sees the approval first owns the single OS notification. In-app rows and
 *  toasts are unaffected. */
export function claimApprovalOsNotification(keys: Array<string | undefined>): boolean {
  const clean = [...new Set(keys.map((key) => (key || "").trim()).filter(Boolean))];
  if (!clean.length) return true;
  const now = Date.now();
  prune(now);
  if (clean.some((key) => approvalClaims.has(key))) return false;
  for (const key of clean) approvalClaims.set(key, now);
  return true;
}
