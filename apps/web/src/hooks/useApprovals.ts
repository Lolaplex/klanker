import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { KlankerInstance, PendingApproval, ProcessStatus } from "../types/klanker";
import { api, filterPendingApprovals, notifyWhenUnfocused, unfocusedNow } from "../services/api";
import { claimApprovalOsNotification } from "../approvalNotifyDedupe";

/**
 * Pending-approval poll (3s) for the active instance + the decide path.
 * A newly pending approval fires a desktop notification only while the
 * window is unfocused (klanker#59).
 */
export function useApprovals(args: {
  activeInstance: KlankerInstance | null;
  status: ProcessStatus | null;
  workspaceId?: string;
  /** Live `/v1/events` health: SSE invalidations are authoritative, so the
   *  polling fallback relaxes to 120s while connected. */
  sseHealthy?: boolean;
  /** Owning session + deciding device of the open chat — approvals that
   *  name a different session/device are skipped (never decide a foreign
   *  session's ask under this banner). Refs: the caller's chat/binding
   *  state is declared after this hook. */
  sessionRef?: MutableRefObject<string>;
  deviceRef?: MutableRefObject<string>;
  /** Turn sessions of jobs the open chat ordered — their asks belong in
   *  this chat's approval card even though they are not the chat session. */
  sessionsRef?: MutableRefObject<string[]>;
}): {
  pending: PendingApproval | null;
  /** Rows visible to the open chat/device after the decide-safety filter. */
  pendingRows: PendingApproval[];
  /** Every workspace row from the last poll. Avatars and the attention
   *  strip use these to decide which session is waiting. */
  allPendingRows: PendingApproval[];
  pendingCount: number;
  deciding: boolean;
  decideError: string | null;
  handleDecide: (allow: boolean, remember?: boolean) => Promise<void>;
  refresh: () => void;
  reset: () => void;
} {
  const { activeInstance, status, workspaceId = "", sseHealthy = false, sessionRef, deviceRef, sessionsRef } = args;
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [pendingRows, setPendingRows] = useState<PendingApproval[]>([]);
  const [allPendingRows, setAllPendingRows] = useState<PendingApproval[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [deciding, setDeciding] = useState(false);
  const [decideError, setDecideError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const pollSeq = useRef(0);
  const approvalFingerprintRef = useRef("");
  const lastNotifiedApprovalRef = useRef<string>("");
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeInstance?.id ?? null;
  const instId = activeInstance?.id;

  const refresh = () => {
    setRefreshTick((n) => n + 1);
  };

  const reset = () => {
    setPending(null);
    setPendingRows([]);
    setAllPendingRows([]);
    setPendingCount(0);
    setDecideError(null);
    setDeciding(false);
  };

  // Approvals poll + SSE nudge
  useEffect(() => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    let stop = false;
    const tick = async () => {
      if (document.hidden) return;
      const mine = ++pollSeq.current;
      try {
        const rows = await api.pendingApprovals(inst, workspaceId);
        const visibleRows = filterPendingApprovals(rows, {
          session: sessionRef?.current || "",
          device: deviceRef?.current || "",
          sessions: sessionsRef?.current || [],
        });
        const next = visibleRows[0] ?? null;
        if (!stop && mine === pollSeq.current) {
          if (next && next.id !== lastNotifiedApprovalRef.current) {
            lastNotifiedApprovalRef.current = next.id;
            const tool = next.summary || next.tool || "Pending tool approval";
            if (unfocusedNow() && claimApprovalOsNotification([next.id])) {
              void notifyWhenUnfocused(
                "Klanker needs approval",
                `${workspaceId ? `${workspaceId} — ` : ""}${tool}`,
                { tag: `approval:${next.id}` }
              );
            }
          }
          // Empty/stable polls are common. Structural ids decide whether
          // React state needs a new identity at all.
          const fp = `${rows.map((r) => r.id).join("|")}::${visibleRows.map((r) => r.id).join("|")}`;
          if (fp !== approvalFingerprintRef.current) {
            approvalFingerprintRef.current = fp;
            setPending(next);
            setPendingRows(visibleRows);
            setAllPendingRows(rows);
            setPendingCount(visibleRows.length);
          }
        }
      } catch {
        if (!stop && mine === pollSeq.current && approvalFingerprintRef.current !== "::") {
          approvalFingerprintRef.current = "::";
          setPending(null);
          setPendingRows([]);
          setAllPendingRows([]);
          setPendingCount(0);
        }
      }
    };
    void tick();
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(() => void tick(), sseHealthy ? 120_000 : 3_000);
    return () => {
      stop = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, workspaceId, status?.state, refreshTick, sseHealthy]);

  const handleDecide = async (allow: boolean, remember = false) => {
    const inst = activeInstance;
    if (!inst || !pending || deciding) return;
    const approvalId = pending.id;
    setDeciding(true);
    setDecideError(null);
    try {
      await api.resolveApproval(inst, approvalId, allow, remember);
      pollSeq.current += 1;
      if (activeIdRef.current === inst.id) {
        setPending(null);
        setPendingRows((rows) => rows.filter((row) => row.id !== approvalId));
        setAllPendingRows((rows) => rows.filter((row) => row.id !== approvalId));
        setPendingCount((n) => Math.max(0, n - 1));
      }
    } catch (e: unknown) {
      if (activeIdRef.current === inst.id) {
        setDecideError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setDeciding(false);
    }
  };

  return { pending, pendingRows, allPendingRows, pendingCount, deciding, decideError, handleDecide, refresh, reset };
}
